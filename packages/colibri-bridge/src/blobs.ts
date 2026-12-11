/**
 * Fetching the bytes behind a Roomy blob reference.
 *
 * Attachments and avatars are `atblob://{did}/{cid}` references; the bytes
 * live on the repo host of the DID that owns them, which is resolved from its
 * DID document. Plain https URLs (Bluesky profile avatars) are fetched
 * directly.
 */

import { resolvePds } from "./pds.ts";

export interface BlobBytes {
	readonly bytes: Uint8Array;
	readonly mime: string;
}

const ATBLOB = /^atblob:\/\/([^/]+)\/([^/]+)$/;

export async function fetchBlob(uri: string): Promise<BlobBytes | undefined> {
	const match = ATBLOB.exec(uri);
	if (match !== null) {
		const did = match[1];
		const cid = match[2];
		if (did === undefined || cid === undefined) return undefined;
		const pds = await resolvePds(did);
		const response = await fetch(
			`${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`,
		);
		if (!response.ok) return undefined;
		return {
			bytes: new Uint8Array(await response.arrayBuffer()),
			mime: response.headers.get("content-type") ?? "application/octet-stream",
		};
	}
	if (uri.startsWith("https://") || uri.startsWith("http://")) {
		const response = await fetch(uri);
		if (!response.ok) return undefined;
		return {
			bytes: new Uint8Array(await response.arrayBuffer()),
			mime: response.headers.get("content-type") ?? "application/octet-stream",
		};
	}
	return undefined;
}
