/**
 * Migrations the service runs: one Roomy space into one Colibri community.
 *
 * The browser owns approval and structure. It redeems a pairing code as the
 * community's admin, creates the categories, channels and threads, and opens
 * the channels to this bridge; then it posts the resulting mapping here with a
 * short-lived Roomy token that proves its caller administers the space. This
 * module checks both halves of that approval before any content is written:
 *
 *   - the token is accepted by the appserver's space-admin record endpoint, so
 *     the caller may export this space;
 *   - the registration exists on Colibri, belongs to this bridge and community,
 *     and names this space as its remote space, so the community's admin asked
 *     for exactly this import.
 *
 * Every migration gets its own store, so a rerun resumes rather than duplicating
 * and two spaces cannot collide on record keys.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { ColibriClient } from "./colibri.ts";
import type { Config, TargetConfig } from "./config.ts";
import { loadBridgeAuth } from "./identity.ts";
import type { ImportReport } from "./importer.ts";
import { Importer } from "./importer.ts";
import { isRecord } from "./json.ts";
import { logger } from "./log.ts";

export interface ChannelMapping {
	/** The source room's id in Roomy. */
	readonly room: string;
	/** The Colibri space the room became. */
	readonly space: string;
	/** The Colibri channel space type. */
	readonly type?: string;
}

export interface ThreadMapping {
	readonly room: string;
	readonly space: string;
}

export interface MigrationRequest {
	readonly roomySpace: string;
	readonly colibriCommunity: string;
	readonly registration: string;
	readonly channels: readonly ChannelMapping[];
	readonly threads: readonly ThreadMapping[];
}

export type MigrationState = "running" | "done" | "error";

export interface MigrationStatus {
	readonly id: string;
	readonly roomySpace: string;
	readonly colibriCommunity: string;
	readonly registration: string;
	readonly state: MigrationState;
	readonly startedAt: string;
	readonly finishedAt?: string;
	readonly report?: ImportReport;
	readonly error?: string;
}

export interface MigrationDeps {
	/** Verify a Roomy service-auth token grants access to the space. */
	readonly authorize: (token: string, space: string) => Promise<boolean>;
	/** Verify the registration on Colibri is this bridge's, for this pair. */
	readonly registrationExists: (
		registration: string,
		community: string,
		space: string,
	) => Promise<boolean>;
	/**
	 * Run the content import. The default builds an `Importer` on the
	 * migration's own store and target config; tests replace it.
	 */
	readonly run: (
		request: MigrationRequest,
		config: TargetConfig,
	) => Promise<ImportReport>;
}

export class MigrationError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "MigrationError";
	}
}

/** A DID, as the appserver and AppView both require for these parameters. */
export function isDid(value: unknown): value is string {
	return typeof value === "string" && /^did:[a-z0-9]+:[^\s]+$/i.test(value);
}

function isRecordKey(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 64;
}

function readChannels(value: unknown): ChannelMapping[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		if (!isRecord(entry)) return [];
		const mapping = entry;
		if (typeof mapping.room !== "string") return [];
		if (typeof mapping.space !== "string") return [];
		return [
			{
				room: mapping.room,
				space: mapping.space,
				...(typeof mapping.type === "string" ? { type: mapping.type } : {}),
			},
		];
	});
}

function readThreads(value: unknown): ThreadMapping[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		if (!isRecord(entry)) return [];
		const mapping = entry;
		if (typeof mapping.room !== "string") return [];
		if (typeof mapping.space !== "string") return [];
		return [{ room: mapping.room, space: mapping.space }];
	});
}

/** Validate a posted migration body; throws with what is wrong. */
export function parseMigrationRequest(value: unknown): MigrationRequest {
	if (!isRecord(value)) {
		throw new MigrationError(400, "body must be a JSON object");
	}
	const body = value;
	if (!isDid(body.roomySpace)) {
		throw new MigrationError(400, "roomySpace must be a DID");
	}
	if (!isDid(body.colibriCommunity)) {
		throw new MigrationError(400, "colibriCommunity must be a DID");
	}
	if (!isRecordKey(body.registration)) {
		throw new MigrationError(400, "registration must be a record key");
	}
	const channels = readChannels(body.channels);
	const threads = readThreads(body.threads);
	if (channels.length === 0) {
		throw new MigrationError(400, "channels must map at least one room");
	}
	return {
		roomySpace: body.roomySpace,
		colibriCommunity: body.colibriCommunity,
		registration: body.registration,
		channels,
		threads,
	};
}

/**
 * Ask the appserver whether this token can read the space's records. The
 * endpoint admits a space admin or an appserver operator, and the token is the
 * browser's own service auth — the bridge never sees a password.
 */
export async function verifySpaceAdmin(
	appserverUrl: string,
	space: string,
	token: string,
): Promise<boolean> {
	const url = new URL(
		`${appserverUrl.replace(/\/+$/, "")}/xrpc/space.roomy.admin.getSpaceRecordCounts`,
	);
	url.searchParams.set("space", space);
	try {
		const response = await fetch(url, {
			headers: { authorization: `Bearer ${token}` },
		});
		return response.ok;
	} catch {
		return false;
	}
}

export interface MigrationServiceOptions {
	readonly config: Config;
	readonly deps?: Partial<MigrationDeps>;
}

/** The in-process record of migrations the service has started. */
export class MigrationService {
	readonly #config: Config;
	readonly #deps: MigrationDeps;
	readonly #migrations = new Map<string, MigrationStatus>();

	constructor(options: MigrationServiceOptions) {
		this.#config = options.config;
		this.#deps = {
			authorize: (token, space) =>
				verifySpaceAdmin(this.#config.roomy.appviewUrl, space, token),
			registrationExists: async (registration, community, space) => {
				const registrationView = await this.#registration(registration);
				return (
					registrationView !== undefined &&
					registrationView.community === community &&
					registrationView.remoteSpace === space
				);
			},
			run: (request, config) => defaultRun(request, config),
			...options.deps,
		};
	}

	/**
	 * Start a migration. Returns once the migration is accepted; the import
	 * runs in the background and its progress is read from {@link get}.
	 *
	 * The admin token is deliberately not retained: it authorizes this one
	 * request and expires within minutes.
	 */
	async start(
		request: MigrationRequest,
		spaceAdminToken: string,
	): Promise<MigrationStatus> {
		if (typeof spaceAdminToken !== "string" || spaceAdminToken.length === 0) {
			throw new MigrationError(401, "a Roomy space-admin token is required");
		}
		if (!(await this.#deps.authorize(spaceAdminToken, request.roomySpace))) {
			throw new MigrationError(403, "the token does not administer this space");
		}
		if (
			!(await this.#deps.registrationExists(
				request.registration,
				request.colibriCommunity,
				request.roomySpace,
			))
		) {
			throw new MigrationError(
				403,
				"this bridge has no registration for that community and space",
			);
		}

		const existing = [...this.#migrations.values()].find(
			(migration) =>
				migration.roomySpace === request.roomySpace &&
				migration.colibriCommunity === request.colibriCommunity &&
				migration.state === "running",
		);
		if (existing !== undefined) return existing;

		const id = `${Date.now().toString(36)}-${randomId()}`;
		const status: MigrationStatus = {
			id,
			roomySpace: request.roomySpace,
			colibriCommunity: request.colibriCommunity,
			registration: request.registration,
			state: "running",
			startedAt: new Date().toISOString(),
		};
		this.#migrations.set(id, status);
		this.#persist(status);

		const config = this.#targetConfig(request, id);
		void this.#deps
			.run(request, config)
			.then((report) => {
				this.#settle(status, { state: "done", report });
			})
			.catch((error: unknown) => {
				logger.error("migration failed", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
				this.#settle(status, {
					state: "error",
					error: error instanceof Error ? error.message : String(error),
				});
			});

		return status;
	}

	get(id: string): MigrationStatus | undefined {
		return this.#migrations.get(id) ?? this.#readPersisted(id);
	}

	list(): MigrationStatus[] {
		return [...this.#migrations.values()].sort((a, b) =>
			b.startedAt.localeCompare(a.startedAt),
		);
	}

	#targetConfig(request: MigrationRequest, id: string): TargetConfig {
		const config = this.#config;
		return {
			...config,
			colibri: { ...config.colibri, community: request.colibriCommunity },
			roomy: { ...config.roomy, space: request.roomySpace },
			dataDir: `${config.dataDir}/migrations/${id}`,
		};
	}

	#settle(
		status: MigrationStatus,
		outcome: Pick<MigrationStatus, "state" | "report" | "error">,
	): void {
		const settled: MigrationStatus = {
			...status,
			...outcome,
			finishedAt: new Date().toISOString(),
		};
		this.#migrations.set(status.id, settled);
		this.#persist(settled);
	}

	#persist(status: MigrationStatus): void {
		try {
			const dir = `${this.#config.dataDir}/migrations/${status.id}`;
			mkdirSync(dir, { recursive: true });
			writeFileSync(`${dir}/migration.json`, JSON.stringify(status, null, 2));
		} catch (error) {
			logger.warn("could not persist migration status", {
				id: status.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * A migration started before a restart survives as its status file. It is
	 * not running any more — the import either finished and was recorded or
	 * died with the process — so a settled record is all there is to serve.
	 */
	#readPersisted(id: string): MigrationStatus | undefined {
		try {
			const path = `${this.#config.dataDir}/migrations/${id}/migration.json`;
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			return readPersistedStatus(parsed);
		} catch {
			return undefined;
		}
	}

	async #registration(
		registration: string,
	): Promise<{ community?: string; remoteSpace?: string } | undefined> {
		try {
			const client = await this.#bridgeClient();
			const configuration = await client.getConfiguration();
			return configuration.registrations.find(
				(candidate) => candidate.id === registration,
			);
		} catch (error) {
			logger.warn("could not read bridge configuration", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	async #bridgeClient(): Promise<ColibriClient> {
		const auth = await loadBridgeAuth(this.#config.bridge);
		return new ColibriClient({
			colibri: this.#config.colibri,
			auth,
			platform: this.#config.bridge.platform,
			uploadDelayMs: this.#config.bridge.uploadDelayMs,
		});
	}
}

/** The production run: adopt the browser's structure, import the content. */
async function defaultRun(
	request: MigrationRequest,
	config: TargetConfig,
): Promise<ImportReport> {
	const importer = await Importer.create(config);
	try {
		importer.seed({
			registration: request.registration,
			channels: request.channels,
			threads: request.threads,
		});
		return await importer.run({ structure: false });
	} finally {
		importer.close();
	}
}

/**
 * A status file written before a restart. A run recorded as `running` did not
 * survive the process, so it is reported as an error rather than left
 * apparently in flight.
 */
function readPersistedStatus(value: unknown): MigrationStatus | undefined {
	if (!isRecord(value)) return undefined;
	const {
		id,
		roomySpace,
		colibriCommunity,
		registration,
		state,
		startedAt,
		finishedAt,
		report,
		error,
	} = value;
	const parsedReport = readReport(report);
	if (
		typeof id !== "string" ||
		typeof roomySpace !== "string" ||
		typeof colibriCommunity !== "string" ||
		typeof registration !== "string" ||
		typeof startedAt !== "string"
	) {
		return undefined;
	}
	return {
		id,
		roomySpace,
		colibriCommunity,
		registration,
		state: state === "done" || state === "error" ? state : "error",
		startedAt,
		...(typeof finishedAt === "string" ? { finishedAt } : {}),
		...(parsedReport === undefined ? {} : { report: parsedReport }),
		...(typeof error === "string" ? { error } : {}),
	};
}

/** The import report, when every counter a reader shows is present. */
function readReport(value: unknown): ImportReport | undefined {
	if (!isRecord(value)) return undefined;
	const counter = (key: keyof ImportReport): number | undefined => {
		const entry = value[key];
		return typeof entry === "number" ? entry : undefined;
	};
	const categories = counter("categories");
	const channels = counter("channels");
	const threads = counter("threads");
	const messages = counter("messages");
	const messageSkips = counter("messageSkips");
	const reactions = counter("reactions");
	const reactionFailures = counter("reactionFailures");
	const avatars = counter("avatars");
	if (
		categories === undefined ||
		channels === undefined ||
		threads === undefined ||
		messages === undefined ||
		messageSkips === undefined ||
		reactions === undefined ||
		reactionFailures === undefined ||
		avatars === undefined
	) {
		return undefined;
	}
	return {
		categories,
		channels,
		threads,
		messages,
		messageSkips,
		reactions,
		reactionFailures,
		avatars,
	};
}

function randomId(): string {
	const bytes = new Uint8Array(6);
	crypto.getRandomValues(bytes);
	return Buffer.from(bytes).toString("hex");
}
