import { describe, expect, test } from "bun:test";
import type { Config } from "../config.ts";
import type { ImportReport } from "../importer.ts";
import {
	isDid,
	type MigrationDeps,
	MigrationError,
	type MigrationRequest,
	MigrationService,
	parseMigrationRequest,
} from "../migrations.ts";

const SPACE = "did:plc:roomyspace";
const COMMUNITY = "did:plc:colibricommunity";
const REGISTRATION = "3n4efs52tsl2f";

function request(overrides: Partial<MigrationRequest> = {}): MigrationRequest {
	return {
		roomySpace: SPACE,
		colibriCommunity: COMMUNITY,
		registration: REGISTRATION,
		channels: [
			{ room: "chan1", space: "at:space/x/channel/1" },
			{ room: "chan2", space: "at:space/x/channel/2" },
		],
		threads: [{ room: "thread1", space: "at:space/x/thread/1" }],
		...overrides,
	};
}

const REPORT: ImportReport = {
	categories: 0,
	channels: 0,
	threads: 0,
	messages: 2,
	messageSkips: 0,
	reactions: 1,
	reactionFailures: 0,
	avatars: 0,
};

function config(dataDir = "/tmp/colibri-bridge-test"): Config {
	return {
		colibri: {
			appviewUrl: "https://api.colibri.social",
			appviewDid: "did:web:api.colibri.social",
		},
		bridge: {
			did: "did:web:bridge.test",
			privateKey: "00",
			platform: "roomy",
			uploadDelayMs: 0,
		},
		roomy: {
			appviewUrl: "https://appserver.test",
			appviewDid: "did:web:appserver.test",
			identifier: "operator.test",
			appPassword: "secret",
		},
		dataDir,
		server: { host: "127.0.0.1", port: 0 },
	};
}

function deps(overrides: Partial<MigrationDeps> = {}): Partial<MigrationDeps> {
	return {
		authorize: async () => true,
		registrationExists: async () => true,
		run: async () => REPORT,
		...overrides,
	};
}

describe("isDid", () => {
	test("accepts did:plc and did:web, rejects anything else", () => {
		expect(isDid("did:plc:abc123")).toBe(true);
		expect(isDid("did:web:api.colibri.social")).toBe(true);
		expect(isDid("alice.test")).toBe(false);
		expect(isDid("")).toBe(false);
		expect(isDid(undefined)).toBe(false);
	});
});

describe("parseMigrationRequest", () => {
	test("keeps the mapping and drops malformed entries", () => {
		const parsed = parseMigrationRequest({
			roomySpace: SPACE,
			colibriCommunity: COMMUNITY,
			registration: REGISTRATION,
			channels: [
				{ room: "chan1", space: "at:space/x/1", type: "channel.text" },
				{ room: 1, space: "at:space/x/2" },
			],
			threads: [{ room: "thread1", space: "at:space/x/t1" }, null],
		});
		expect(parsed.channels).toEqual([
			{ room: "chan1", space: "at:space/x/1", type: "channel.text" },
		]);
		expect(parsed.threads).toEqual([
			{ room: "thread1", space: "at:space/x/t1" },
		]);
	});

	test("rejects a body that names no channels or no DIDs", () => {
		expect(() => parseMigrationRequest({ ...request(), channels: [] })).toThrow(
			MigrationError,
		);
		expect(() =>
			parseMigrationRequest({ ...request(), roomySpace: "not-a-did" }),
		).toThrow("roomySpace must be a DID");
		expect(() => parseMigrationRequest(null)).toThrow(
			"body must be a JSON object",
		);
	});
});

describe("MigrationService", () => {
	test("requires a space-admin token before anything else", async () => {
		let authorized = 0;
		const service = new MigrationService({
			config: config(),
			deps: deps({
				authorize: async () => {
					authorized++;
					return true;
				},
			}),
		});
		await expect(service.start(request(), "")).rejects.toThrow(
			"a Roomy space-admin token is required",
		);
		expect(authorized).toBe(0);
	});

	test("refuses a caller the appserver says does not administer the space", async () => {
		const runs: unknown[] = [];
		const service = new MigrationService({
			config: config(),
			deps: deps({
				authorize: async () => false,
				run: async () => {
					runs.push(1);
					return REPORT;
				},
			}),
		});
		await expect(service.start(request(), "token")).rejects.toThrow(
			"the token does not administer this space",
		);
		expect(runs).toHaveLength(0);
	});

	test("refuses when the bridge has no registration for the pair", async () => {
		const service = new MigrationService({
			config: config(),
			deps: deps({ registrationExists: async () => false }),
		});
		await expect(service.start(request(), "token")).rejects.toThrow(
			"no registration for that community and space",
		);
	});

	test("reports running immediately, then the settled report", async () => {
		const gate = Promise.withResolvers<ImportReport>();
		const service = new MigrationService({
			config: config(),
			deps: deps({ run: () => gate.promise }),
		});

		const started = await service.start(request(), "token");
		expect(started.state).toBe("running");
		expect(service.get(started.id)?.state).toBe("running");

		gate.resolve(REPORT);
		// The service's settlement handler is registered before this await, so
		// awaiting the same promise guarantees the handler has run.
		await gate.promise;

		const settled = service.get(started.id);
		expect(settled?.state).toBe("done");
		expect(settled?.report).toEqual(REPORT);
		expect(settled?.finishedAt).toBeString();
	});

	test("records a failing import as an error rather than hanging", async () => {
		const gate = Promise.withResolvers<ImportReport>();
		const service = new MigrationService({
			config: config(),
			deps: deps({ run: () => gate.promise }),
		});
		const started = await service.start(request(), "token");
		gate.reject(new Error("Colibri said no"));
		await gate.promise.catch(() => {});

		const settled = service.get(started.id);
		expect(settled?.state).toBe("error");
		expect(settled?.error).toBe("Colibri said no");
	});

	test("reuses the running migration for the same pair", async () => {
		const gate = Promise.withResolvers<ImportReport>();
		const service = new MigrationService({
			config: config(),
			deps: deps({ run: () => gate.promise }),
		});
		const first = await service.start(request(), "token");
		const second = await service.start(request(), "token");
		expect(second.id).toBe(first.id);
	});
});
