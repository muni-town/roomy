import { describe, expect, test } from "bun:test";
import { Secp256k1Keypair, verifySignature } from "@atproto/crypto";

import { didDocument, loadIdentity, serviceJwt } from "../jwt.ts";

const DID = "did:web:bridge.example.com";

async function identityOf(): Promise<{
	did: string;
	privateKeyHex: string;
	keypair: Secp256k1Keypair;
}> {
	const keypair = await Secp256k1Keypair.create({ exportable: true });
	const privateKey = await keypair.export();
	return {
		did: DID,
		privateKeyHex: Buffer.from(privateKey).toString("hex"),
		keypair,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decode(segment: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(
		Buffer.from(segment, "base64url").toString("utf8"),
	);
	if (!isRecord(parsed)) throw new Error("JWT segment is not an object");
	return parsed;
}

describe("serviceJwt", () => {
	test("carries the atproto service-auth claims and verifies", async () => {
		const { did, privateKeyHex, keypair } = await identityOf();
		const identity = await loadIdentity(did, privateKeyHex);
		const jwt = await serviceJwt(identity, {
			aud: "did:web:api.colibri.social",
			lxm: "social.colibri.beta.bridge.postMessage",
		});
		const parts = jwt.split(".");
		expect(parts).toHaveLength(3);

		const header = decode(parts[0] ?? "");
		expect(header).toEqual({ typ: "JWT", alg: "ES256K" });

		const payload = decode(parts[1] ?? "");
		expect(payload.iss).toBe(DID);
		expect(payload.aud).toBe("did:web:api.colibri.social");
		expect(payload.lxm).toBe("social.colibri.beta.bridge.postMessage");
		expect(typeof payload.jti).toBe("string");
		expect(typeof payload.iat).toBe("number");
		expect(typeof payload.exp).toBe("number");
		const iat = Number(payload.iat);
		const exp = Number(payload.exp);
		expect(exp - iat).toBe(60);

		const valid = await verifySignature(
			keypair.did(),
			Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
			Buffer.from(parts[2] ?? "", "base64url"),
		);
		expect(valid).toBe(true);
	});

	test("does not outlive Colibri's 300 s ceiling", async () => {
		const { did, privateKeyHex, keypair } = await identityOf();
		void keypair;
		const identity = await loadIdentity(did, privateKeyHex);
		const jwt = await serviceJwt(identity, {
			aud: "x",
			lxm: "x",
			ttlSeconds: 200,
		});
		const payload = decode(jwt.split(".")[1] ?? "");
		expect(Number(payload.exp) - Number(payload.iat)).toBe(200);
	});
});

test("didDocument publishes the signing key as a Multikey", async () => {
	const { did, privateKeyHex } = await identityOf();
	const identity = await loadIdentity(did, privateKeyHex);
	const document = didDocument(identity);
	expect(document.id).toBe(DID);
	expect(document.verificationMethod[0]?.id).toBe(`${DID}#atproto`);
	expect(document.verificationMethod[0]?.type).toBe("Multikey");
	expect(
		document.verificationMethod[0]?.publicKeyMultibase.startsWith("z"),
	).toBe(true);
});

test("rejects a malformed private key", async () => {
	await expect(loadIdentity(DID, "not-hex")).rejects.toThrow(
		"even-length hex string",
	);
});
