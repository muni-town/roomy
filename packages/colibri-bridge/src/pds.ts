/**
 * Resolve an AT Protocol account's PDS endpoint.
 *
 * Accounts the bridge talks to may live anywhere — a Roomy host for the space
 * export, any PDS for the admin — so the endpoint is read from the account's
 * DID document rather than assumed.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function resolvePds(
	identifier: string,
	override?: string,
): Promise<string> {
	if (override !== undefined) return override;
	try {
		let did = identifier;
		if (!did.startsWith("did:")) {
			const resolved = await fetch(
				`https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(identifier)}`,
			);
			if (resolved.ok) {
				const body: unknown = await resolved.json();
				if (isRecord(body) && typeof body.did === "string") did = body.did;
			}
		}
		const doc = await fetch(`https://plc.directory/${encodeURIComponent(did)}`);
		if (doc.ok) {
			const parsed: unknown = await doc.json();
			if (isRecord(parsed) && Array.isArray(parsed.service)) {
				for (const entry of parsed.service) {
					if (!isRecord(entry)) continue;
					if (
						entry.type === "AtprotoPersonalDataServer" &&
						typeof entry.serviceEndpoint === "string"
					) {
						return entry.serviceEndpoint;
					}
				}
			}
		}
	} catch {
		// fall through to the default host
	}
	return "https://bsky.social";
}
