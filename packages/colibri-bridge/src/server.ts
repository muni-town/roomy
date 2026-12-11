/**
 * The bridge's HTTP surface.
 *
 * A `did:web` bridge needs one public endpoint — its DID document. The same
 * server exposes:
 *
 *   - `GET  /health`
 *   - `POST /pairings`  mint a pairing code for a Roomy space (no auth: the
 *                       code is useless until a Colibri community admin
 *                       redeems it, which is the approval)
 *   - `POST /migrations` start importing an approved migration (the caller
 *                       presents a Roomy space-admin token; the registration
 *                       the admin redeemed must already exist)
 *   - `GET  /migrations`, `GET /migrations/:id`
 *   - `POST /pair`      the single-migration operator path, guarded by a shared
 *                       token when this deployment is configured for one space
 *
 * The browser calls the pairing and migration endpoints, so they send CORS
 * headers. Nothing here holds a user's credentials: the space-admin token is
 * forwarded once to the appserver to check, then dropped.
 */

import { ColibriClient } from "./colibri.ts";
import type { Config } from "./config.ts";
import { loadBridgeAuth } from "./identity.ts";
import { isRecord } from "./json.ts";
import { didDocument } from "./jwt.ts";
import { logger } from "./log.ts";
import {
	isDid,
	MigrationError,
	MigrationService,
	parseMigrationRequest,
} from "./migrations.ts";

export interface BridgeServer {
	readonly url: string;
	stop(): void;
}

const CORS_HEADERS: Record<string, string> = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, OPTIONS",
	"access-control-allow-headers": "authorization, content-type",
	"access-control-max-age": "86400",
};

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: CORS_HEADERS });
}

/**
 * A per-IP ceiling on pairing requests. A code is single-use, expires in ten
 * minutes and needs a community admin to redeem it, so the endpoint only needs
 * protecting from someone using it as a free code generator.
 */
class PairingLimiter {
	readonly #hits = new Map<string, number[]>();
	readonly #limit: number;
	readonly #windowMs: number;

	constructor(limit: number, windowMs: number) {
		this.#limit = limit;
		this.#windowMs = windowMs;
	}

	allow(key: string): boolean {
		const now = Date.now();
		const recent = (this.#hits.get(key) ?? []).filter(
			(at) => now - at < this.#windowMs,
		);
		if (recent.length >= this.#limit) {
			this.#hits.set(key, recent);
			return false;
		}
		recent.push(now);
		this.#hits.set(key, recent);
		return true;
	}
}

export async function serve(
	config: Config,
	options: { readonly migrations?: MigrationService } = {},
): Promise<BridgeServer> {
	const auth = await loadBridgeAuth(config.bridge);
	const migrations = options.migrations ?? new MigrationService({ config });
	const limiter = new PairingLimiter(20, 10 * 60 * 1000);

	const didHost =
		auth.identity === undefined
			? undefined
			: auth.did.startsWith("did:web:")
				? auth.did.slice("did:web:".length).replace(/:/g, "/")
				: undefined;
	if (auth.identity !== undefined && didHost === undefined) {
		logger.warn(
			"BRIDGE_DID is not did:web; the served document is informational",
			{ did: auth.did },
		);
	}

	const colibri = new ColibriClient({
		colibri: config.colibri,
		auth,
		admin: config.admin,
		platform: config.bridge.platform,
		uploadDelayMs: config.bridge.uploadDelayMs,
	});

	const server = Bun.serve({
		hostname: config.server.host,
		port: config.server.port,
		async fetch(request) {
			const url = new URL(request.url);

			if (request.method === "OPTIONS") {
				return new Response(null, { status: 204, headers: CORS_HEADERS });
			}

			if (
				request.method === "GET" &&
				url.pathname === "/.well-known/did.json"
			) {
				if (auth.identity === undefined) {
					return new Response("this bridge is an account, not a DID document", {
						status: 404,
						headers: CORS_HEADERS,
					});
				}
				if (
					didHost !== undefined &&
					url.host !== didHost &&
					url.host.split(":")[0] !== didHost
				) {
					logger.warn("DID document requested from a host it does not name", {
						did: auth.did,
						host: url.host,
					});
				}
				return Response.json(didDocument(auth.identity));
			}

			if (request.method === "GET" && url.pathname === "/health") {
				return Response.json({ ok: true, did: auth.did });
			}

			if (request.method === "POST" && url.pathname === "/pairings") {
				const ip =
					request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
					"unknown";
				if (!limiter.allow(ip)) {
					return json({ error: "too many pairing requests" }, 429);
				}
				let body: unknown;
				try {
					body = await request.json();
				} catch {
					return json({ error: "body must be JSON" }, 400);
				}
				if (!isRecord(body)) {
					return json({ error: "body must be a JSON object" }, 400);
				}
				const input = body;
				if (!isDid(input.remoteSpace)) {
					return json({ error: "remoteSpace must be a DID" }, 400);
				}
				const remoteSpaceName =
					typeof input.remoteSpaceName === "string" &&
					input.remoteSpaceName.trim().length > 0
						? input.remoteSpaceName.trim().slice(0, 128)
						: "Roomy";
				try {
					const pairing = await colibri.pair(
						input.remoteSpace,
						remoteSpaceName,
					);
					return json(pairing);
				} catch (error) {
					return json(
						{
							error: error instanceof Error ? error.message : String(error),
						},
						502,
					);
				}
			}

			if (request.method === "POST" && url.pathname === "/migrations") {
				const token = request.headers
					.get("authorization")
					?.replace(/^Bearer\s+/i, "")
					.trim();
				if (!token) {
					return json({ error: "a Roomy space-admin token is required" }, 401);
				}
				let body: unknown;
				try {
					body = await request.json();
				} catch {
					return json({ error: "body must be JSON" }, 400);
				}
				try {
					const migration = parseMigrationRequest(body);
					const status = await migrations.start(migration, token);
					return json(status, 202);
				} catch (error) {
					if (error instanceof MigrationError) {
						return json({ error: error.message }, error.status);
					}
					logger.error("could not start migration", {
						error: error instanceof Error ? error.message : String(error),
					});
					return json({ error: "could not start the migration" }, 500);
				}
			}

			if (request.method === "GET" && url.pathname === "/migrations") {
				return json({ migrations: migrations.list() });
			}

			const match = /^\/migrations\/([^/]+)$/.exec(url.pathname);
			if (request.method === "GET" && match !== null) {
				const id = decodeURIComponent(match[1] ?? "");
				const status = migrations.get(id);
				return status === undefined
					? json({ error: "no such migration" }, 404)
					: json(status);
			}

			if (request.method === "POST" && url.pathname === "/pair") {
				const token = config.server.pairToken;
				if (token === undefined) {
					return json({ error: "pairing endpoint disabled" }, 404);
				}
				if (request.headers.get("x-pair-token") !== token) {
					return json({ error: "forbidden" }, 403);
				}
				const space = config.roomy.space;
				if (space === undefined) {
					return json(
						{
							error: "ROOMY_SPACE is not configured; post to /pairings instead",
						},
						400,
					);
				}
				try {
					const pairing = await colibri.pair(space, "Roomy");
					return json(pairing);
				} catch (error) {
					return json(
						{
							error: error instanceof Error ? error.message : String(error),
						},
						502,
					);
				}
			}

			return new Response("not found", { status: 404, headers: CORS_HEADERS });
		},
	});

	const url = `http://${config.server.host}:${server.port}`;
	logger.info("serving", { url, did: auth.did });
	return {
		url,
		stop: () => server.stop(true),
	};
}
