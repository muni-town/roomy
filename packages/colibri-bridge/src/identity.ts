/**
 * How the bridge proves it is the bridge.
 *
 * The bridge is one atproto account. Its PDS signs a service-auth JWT per call,
 * addressed to whichever AppView the call targets: `aud` = the Colibri AppView
 * for content writes, `aud` = the Roomy appserver for the space export. Nothing
 * else is needed — no local key, no second reading credential.
 *
 * The same account is also used by the Discord bridge, so one deployment
 * credential covers both services.
 */

import { AtpAgent } from "@atproto/api";
import { transport } from "@roomy-space/sdk";
import type { BridgeSettings } from "./config.ts";
import { resolvePds } from "./pds.ts";

const { ServiceAuthClient } = transport;

export interface BridgeAuth {
	readonly did: string;
	/** One logged-in session; both AppViews are addressed through it. */
	readonly serviceAuth: InstanceType<typeof ServiceAuthClient>;
	/** One service-auth JWT for a call to `aud` with method `nsid`. */
	token(nsid: string, aud: string): Promise<string>;
}

export async function loadBridgeAuth(
	settings: BridgeSettings,
): Promise<BridgeAuth> {
	const agent = new AtpAgent({
		service: await resolvePds(settings.did, settings.pds),
	});
	await agent.login({
		identifier: settings.did,
		password: settings.appPassword,
	});
	if (agent.did === undefined) {
		throw new Error("the bridge account did not log in");
	}
	if (settings.did.startsWith("did:") && agent.did !== settings.did) {
		throw new Error(
			`the app password belongs to ${agent.did}, not ${settings.did}`,
		);
	}
	const serviceAuth = new ServiceAuthClient(agent);
	return {
		did: agent.did,
		serviceAuth,
		token: (nsid, aud) => serviceAuth.getToken(aud, nsid),
	};
}
