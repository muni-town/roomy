/**
 * Configuration for the Colibri bridge.
 *
 * Every value comes from the environment so the service can be deployed
 * without a config file. Required values are read eagerly: a missing one
 * throws with its variable name, which is the error an operator can act on.
 */

export interface ColibriSettings {
	readonly appviewUrl: string;
	readonly appviewDid: string;
	/**
	 * The community (Colibri Space) to import into. Present on a migration's
	 * config; absent on the service config, where each migration supplies its
	 * own.
	 */
	readonly community?: string;
}

/**
 * The bridge's identity: one atproto account whose PDS signs every service-auth
 * JWT the bridge presents — to the Colibri AppView for content writes, and to
 * the Roomy appserver for the space export. The account is the bridge; there is
 * no second identity.
 */
export interface BridgeSettings {
	/** The account's DID, also the `bridge` in every Colibri registration. */
	readonly did: string;
	readonly appPassword: string;
	/** Override when DID resolution cannot find the PDS. */
	readonly pds?: string;
	/** Platform name shown in Colibri's "via …" badge. */
	readonly platform: string;
	/** Pause between blob uploads; Colibri rate-limits them. */
	readonly uploadDelayMs: number;
}

export interface RoomySettings {
	readonly appviewUrl: string;
	readonly appviewDid: string;
	/**
	 * The space to import. Present on a migration's config; absent on the
	 * service config, where each migration supplies its own.
	 */
	readonly space?: string;
}

export interface AdminSettings {
	readonly identifier: string;
	readonly appPassword: string;
	readonly pds?: string;
}

export interface ServerSettings {
	readonly host: string;
	readonly port: number;
	readonly pairToken?: string;
}

export interface Config {
	readonly colibri: ColibriSettings;
	readonly bridge: BridgeSettings;
	readonly roomy: RoomySettings;
	/** Community admin credentials; absent when structure is done by hand. */
	readonly admin?: AdminSettings;
	readonly dataDir: string;
	readonly server: ServerSettings;
}

/**
 * A config that names both ends of a migration — what the importer, verifier
 * and relay operate on. The service runs many migrations, so the target lives
 * here rather than in the environment.
 */
export type TargetConfig = Config & {
	readonly colibri: ColibriSettings & { readonly community: string };
	readonly roomy: RoomySettings & { readonly space: string };
};

/** Narrow a service config for one migration, or explain what is missing. */
export function asTargetConfig(config: Config): TargetConfig {
	const { colibri, roomy } = config;
	if (colibri.community === undefined) {
		throw new Error("missing COLIBRI_COMMUNITY");
	}
	if (roomy.space === undefined) {
		throw new Error("missing ROOMY_SPACE");
	}
	return {
		...config,
		colibri: { ...colibri, community: colibri.community },
		roomy: { ...roomy, space: roomy.space },
	};
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
	const value = env[name]?.trim();
	if (!value) throw new Error(`missing required environment variable ${name}`);
	return value;
}

function optional(env: Env, name: string): string | undefined {
	const value = env[name]?.trim();
	return value === "" ? undefined : value;
}

function intOr(env: Env, name: string, fallback: number): number {
	const raw = optional(env, name);
	if (raw === undefined) return fallback;
	const value = Number.parseInt(raw, 10);
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`${name} must be a non-negative integer, got ${raw}`);
	}
	return value;
}

/** Read both admin variables together, or neither. */
function readAdmin(env: Env): AdminSettings | undefined {
	const identifier = optional(env, "COLIBRI_ADMIN_IDENTIFIER");
	const appPassword = optional(env, "COLIBRI_ADMIN_APP_PASSWORD");
	if (identifier === undefined && appPassword === undefined) return undefined;
	if (identifier === undefined || appPassword === undefined) {
		throw new Error(
			"COLIBRI_ADMIN_IDENTIFIER and COLIBRI_ADMIN_APP_PASSWORD must be set together",
		);
	}
	return {
		identifier,
		appPassword,
		pds: optional(env, "COLIBRI_ADMIN_PDS"),
	};
}

/** The bridge's account. Its PDS signs every service-auth JWT the bridge sends. */
function readBridge(env: Env): BridgeSettings {
	return {
		did: required(env, "ATPROTO_BRIDGE_DID"),
		appPassword: required(env, "ATPROTO_BRIDGE_APP_PASSWORD"),
		pds: optional(env, "ATPROTO_BRIDGE_PDS"),
		platform: optional(env, "BRIDGE_PLATFORM") ?? "roomy",
		uploadDelayMs: intOr(env, "BRIDGE_UPLOAD_DELAY_MS", 2000),
	};
}

export interface LoadOptions {
	/**
	 * Require `ROOMY_SPACE` and `COLIBRI_COMMUNITY`. The CLI runs one migration
	 * and needs them; the server runs many and reads each target from its
	 * request instead.
	 */
	readonly requireTarget?: boolean;
}

export function loadConfig(
	env: Env = process.env,
	options: LoadOptions = {},
): Config {
	const requireTarget = options.requireTarget ?? true;
	const target = (name: string): string | undefined =>
		requireTarget ? required(env, name) : optional(env, name);
	return {
		colibri: {
			appviewUrl:
				optional(env, "COLIBRI_APPVIEW_URL") ?? "https://api.colibri.social",
			appviewDid:
				optional(env, "COLIBRI_APPVIEW_DID") ?? "did:web:api.colibri.social",
			community: target("COLIBRI_COMMUNITY"),
		},
		bridge: readBridge(env),
		roomy: {
			appviewUrl:
				optional(env, "ROOMY_APPVIEW_URL") ?? "https://api.roomy.space",
			appviewDid:
				optional(env, "ROOMY_APPVIEW_DID") ?? "did:web:api.roomy.space",
			space: target("ROOMY_SPACE"),
		},
		admin: readAdmin(env),
		dataDir: optional(env, "DATA_DIR") ?? "./data",
		server: {
			host: optional(env, "BRIDGE_SERVER_HOST") ?? "127.0.0.1",
			port: intOr(env, "BRIDGE_SERVER_PORT", 8787),
			pairToken: optional(env, "BRIDGE_PAIR_TOKEN"),
		},
	};
}
