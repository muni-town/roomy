/**
 * The bridge's own identity: a secp256k1 key and the DID that publishes it.
 *
 * Colibri authenticates a bridge the way atproto authenticates any service
 * caller: a service-auth JWT signed by the key in the DID document, with the
 * AppView as the audience and the method NSID as `lxm`. The bridge signs those
 * locally; it never proxies through a PDS.
 */

import { formatMultikey, Secp256k1Keypair } from "@atproto/crypto";

export interface BridgeIdentity {
	readonly did: string;
	readonly keypair: Secp256k1Keypair;
}

/** A verification method document, in the shape atproto resolves. */
export interface DidDocument {
	readonly "@context": readonly string[];
	readonly id: string;
	readonly verificationMethod: ReadonlyArray<{
		readonly id: string;
		readonly type: "Multikey";
		readonly controller: string;
		readonly publicKeyMultibase: string;
	}>;
}

const DID_CONTEXT = [
	"https://www.w3.org/ns/did/v1",
	"https://w3id.org/security/multikey/v1",
] as const;

function hexToBytes(hex: string): Uint8Array {
	const clean = hex.trim().replace(/^0x/, "");
	if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0) {
		throw new Error("BRIDGE_PRIVATE_KEY must be an even-length hex string");
	}
	return Uint8Array.from(Buffer.from(clean, "hex"));
}

/** Load the bridge identity from its DID and hex private key. */
export async function loadIdentity(
	did: string,
	privateKeyHex: string,
): Promise<BridgeIdentity> {
	const keypair = await Secp256k1Keypair.import(hexToBytes(privateKeyHex));
	return { did, keypair };
}

/** The DID document that publishes the bridge's signing key. */
export function didDocument(identity: BridgeIdentity): DidDocument {
	return {
		"@context": DID_CONTEXT,
		id: identity.did,
		verificationMethod: [
			{
				id: `${identity.did}#atproto`,
				type: "Multikey",
				controller: identity.did,
				publicKeyMultibase: formatMultikey(
					identity.keypair.jwtAlg,
					identity.keypair.publicKeyBytes(),
				),
			},
		],
	};
}

function jsonToBase64Url(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/**
 * One service-auth JWT for a Colibri call.
 *
 * Colibri rejects tokens whose `exp` is more than 300 s out, so the default
 * lives well inside that. `jti` is random per token; the AppView does not
 * deduplicate on it, but a unique value keeps tokens distinguishable in logs.
 */
export async function serviceJwt(
	identity: BridgeIdentity,
	opts: { aud: string; lxm: string; ttlSeconds?: number },
): Promise<string> {
	const iat = Math.floor(Date.now() / 1000);
	const payload = {
		iat,
		iss: identity.did,
		aud: opts.aud,
		exp: iat + (opts.ttlSeconds ?? 60),
		lxm: opts.lxm,
		jti: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
			"hex",
		),
	};
	const signingInput = `${jsonToBase64Url({
		typ: "JWT",
		alg: identity.keypair.jwtAlg,
	})}.${jsonToBase64Url(payload)}`;
	const signature = await identity.keypair.sign(
		Uint8Array.from(Buffer.from(signingInput, "utf8")),
	);
	return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
}
