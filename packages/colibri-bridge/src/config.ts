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

export interface BridgeIdentitySettings {
	/**
	 * Local-key identity: a DID whose document publishes the bridge's key.
	 * The production shape — the bridge signs its own service-auth JWTs.
	 */
	readonly did?: string;
	/** Hex-encoded secp256k1 private key. */
	readonly privateKey?: string;
	/**
	 * Account identity: a normal atproto account whose PDS mints the bridge's
	 * tokens. Useful where no publicly resolvable DID can be served; the
	 * account's DID becomes the registration's bridge.
	 */
	readonly identifier?: string;
	readonly appPassword?: string;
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
	/**
	 * The account that reads the space's records. The export endpoint admits an
	 * appserver operator (any space) or an admin of the space being read.
	 */
	readonly identifier: string;
	readonly appPassword: string;
	readonly pds?: string;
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
	readonly bridge: BridgeIdentitySettings;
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

/**
 * Read exactly one bridge credential mode. A bridge either signs its own
 * service-auth JWTs with a published key, or logs in to a PDS that signs them.
 * Both at once is ambiguous; neither is a bridge that cannot call Colibri.
 */
function readBridge(env: Env): Partial<BridgeIdentitySettings> {
	const did = optional(env, "BRIDGE_DID");
	const privateKey = optional(env, "BRIDGE_PRIVATE_KEY");
	const identifier = optional(env, "BRIDGE_IDENTIFIER");
	const appPassword = optional(env, "BRIDGE_APP_PASSWORD");
	const hasKey = did !== undefined || privateKey !== undefined;
	const hasAccount = identifier !== undefined || appPassword !== undefined;
	if (hasKey === hasAccount) {
		throw new Error(
			"set exactly one bridge identity: BRIDGE_DID and BRIDGE_PRIVATE_KEY, or BRIDGE_IDENTIFIER and BRIDGE_APP_PASSWORD",
		);
	}
	if (hasKey) {
		if (did === undefined || privateKey === undefined) {
			throw new Error("BRIDGE_DID and BRIDGE_PRIVATE_KEY must be set together");
		}
		return { did, privateKey };
	}
	if (identifier === undefined || appPassword === undefined) {
		throw new Error(
			"BRIDGE_IDENTIFIER and BRIDGE_APP_PASSWORD must be set together",
		);
	}
	return {
		identifier,
		appPassword,
		pds: optional(env, "BRIDGE_PDS"),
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
		bridge: {
			...readBridge(env),
			platform: optional(env, "BRIDGE_PLATFORM") ?? "roomy",
			uploadDelayMs: intOr(env, "BRIDGE_UPLOAD_DELAY_MS", 2000),
		},
		roomy: {
			appviewUrl:
				optional(env, "ROOMY_APPVIEW_URL") ?? "https://api.roomy.space",
			appviewDid:
				optional(env, "ROOMY_APPVIEW_DID") ?? "did:web:api.roomy.space",
			space: target("ROOMY_SPACE"),
			identifier: required(env, "ROOMY_IDENTIFIER"),
			appPassword: required(env, "ROOMY_APP_PASSWORD"),
			pds: optional(env, "ROOMY_PDS"),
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
