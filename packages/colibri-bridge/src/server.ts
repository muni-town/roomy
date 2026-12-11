/**
 * The bridge's small HTTP surface.
 *
 * A `did:web` bridge needs one public endpoint: its DID document. The same
 * server exposes a health probe and, when a token is configured, a pairing
 * endpoint an operator can call after deploying.
 */

import { ColibriClient } from "./colibri.ts";
import type { Config } from "./config.ts";
import { type BridgeIdentity, didDocument, loadIdentity } from "./jwt.ts";
import { logger } from "./log.ts";

export interface BridgeServer {
	readonly url: string;
	stop(): void;
}

export async function serve(config: Config): Promise<BridgeServer> {
	const identity: BridgeIdentity = await loadIdentity(
		config.bridge.did,
		config.bridge.privateKey,
	);

	const didHost = config.bridge.did.startsWith("did:web:")
		? config.bridge.did.slice("did:web:".length).replace(/:/g, "/")
		: undefined;
	if (didHost === undefined) {
		logger.warn(
			"BRIDGE_DID is not did:web; the served document is informational",
			{
				did: config.bridge.did,
			},
		);
	}

	const server = Bun.serve({
		hostname: config.server.host,
		port: config.server.port,
		async fetch(request) {
			const url = new URL(request.url);

			if (
				request.method === "GET" &&
				url.pathname === "/.well-known/did.json"
			) {
				if (
					didHost !== undefined &&
					url.host !== didHost &&
					url.host.split(":")[0] !== didHost
				) {
					logger.warn("DID document requested from a host it does not name", {
						did: config.bridge.did,
						host: url.host,
					});
				}
				return Response.json(didDocument(identity));
			}

			if (request.method === "GET" && url.pathname === "/health") {
				return Response.json({ ok: true, did: config.bridge.did });
			}

			if (request.method === "POST" && url.pathname === "/pair") {
				const token = config.server.pairToken;
				if (token === undefined) {
					return Response.json(
						{ error: "pairing endpoint disabled" },
						{ status: 404 },
					);
				}
				if (request.headers.get("x-pair-token") !== token) {
					return Response.json({ error: "forbidden" }, { status: 403 });
				}
				const client = new ColibriClient({
					colibri: config.colibri,
					identity,
					admin: config.admin,
					platform: config.bridge.platform,
					uploadDelayMs: config.bridge.uploadDelayMs,
				});
				try {
					const pairing = await client.pair(config.roomy.space, "Roomy");
					return Response.json(pairing);
				} catch (error) {
					return Response.json(
						{
							error: error instanceof Error ? error.message : String(error),
						},
						{ status: 502 },
					);
				}
			}

			return new Response("not found", { status: 404 });
		},
	});

	const url = `http://${config.server.host}:${server.port}`;
	logger.info("serving", { url, did: config.bridge.did });
	return {
		url,
		stop: () => server.stop(true),
	};
}
