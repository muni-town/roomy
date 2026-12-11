/**
 * How the bridge proves it is the bridge.
 *
 * Two deployments are supported. A **local key** is the production shape: the
 * bridge's DID document publishes a secp256k1 key, and it signs one service-auth
 * JWT per call. An **account** lets a normal atproto account act as the bridge,
 * with its PDS minting the tokens — useful when no publicly resolvable DID can
 * be served, because the account's own DID is already resolvable.
 *
 * Either way the token is verified by Colibri against the bridge DID's key; the
 * only difference is who holds the signing key.
 */

import { AtpAgent } from "@atproto/api";
import { transport } from "@roomy-space/sdk";
import type { BridgeIdentitySettings } from "./config.ts";
import { type BridgeIdentity, loadIdentity, serviceJwt } from "./jwt.ts";
import { resolvePds } from "./pds.ts";

const { ServiceAuthClient } = transport;

export interface BridgeAuth {
	readonly did: string;
	/** Present only for a local-key bridge; the account's DID document is its PDS's. */
	readonly identity?: BridgeIdentity;
	/** One service-auth JWT for a Colibri call. */
	token(nsid: string, aud: string): Promise<string>;
}

export async function loadBridgeAuth(
	settings: BridgeIdentitySettings,
): Promise<BridgeAuth> {
	if (settings.did !== undefined && settings.privateKey !== undefined) {
		const identity = await loadIdentity(settings.did, settings.privateKey);
		return {
			did: identity.did,
			identity,
			token: (nsid, aud) => serviceJwt(identity, { aud, lxm: nsid }),
		};
	}
	const { identifier, appPassword, pds } = settings;
	if (identifier === undefined || appPassword === undefined) {
		throw new Error("the bridge has neither a local key nor an account");
	}
	const agent = new AtpAgent({ service: await resolvePds(identifier, pds) });
	await agent.login({ identifier, password: appPassword });
	if (agent.did === undefined) {
		throw new Error("the bridge account did not log in");
	}
	const auth = new ServiceAuthClient(agent);
	return {
		did: agent.did,
		token: (nsid, aud) => auth.getToken(aud, nsid),
	};
}
