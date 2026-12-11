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
	/** The community (Colibri Space) this bridge imports into. */
	readonly community: string;
}

export interface BridgeIdentitySettings {
	readonly did: string;
	/** Hex-encoded secp256k1 private key. */
	readonly privateKey: string;
	/** Platform name shown in Colibri's "via …" badge. */
	readonly platform: string;
	/** Pause between blob uploads; Colibri rate-limits them. */
	readonly uploadDelayMs: number;
}

export interface RoomySettings {
	readonly appviewUrl: string;
	readonly appviewDid: string;
	readonly space: string;
	/** Account on the appserver allowlist; mints the export tokens. */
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

export function loadConfig(env: Env = process.env): Config {
	return {
		colibri: {
			appviewUrl:
				optional(env, "COLIBRI_APPVIEW_URL") ?? "https://api.colibri.social",
			appviewDid:
				optional(env, "COLIBRI_APPVIEW_DID") ?? "did:web:api.colibri.social",
			community: required(env, "COLIBRI_COMMUNITY"),
		},
		bridge: {
			did: required(env, "BRIDGE_DID"),
			privateKey: required(env, "BRIDGE_PRIVATE_KEY"),
			platform: optional(env, "BRIDGE_PLATFORM") ?? "roomy",
			uploadDelayMs: intOr(env, "BRIDGE_UPLOAD_DELAY_MS", 2000),
		},
		roomy: {
			appviewUrl:
				optional(env, "ROOMY_APPVIEW_URL") ?? "https://api.roomy.space",
			appviewDid:
				optional(env, "ROOMY_APPVIEW_DID") ?? "did:web:api.roomy.space",
			space: required(env, "ROOMY_SPACE"),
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
