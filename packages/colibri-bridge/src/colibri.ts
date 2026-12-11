/**
 * A typed client for the Colibri AppView.
 *
 * Two callers write here. The **bridge** is the bridge account, whose PDS mints
 * the service-auth tokens (`social.colibri.beta.bridge.*`). The **admin** is a
 * community owner or manager acting as themselves, whose tokens are minted by
 * their PDS; those calls create structure and manage the registration. Keeping
 * them apart makes it obvious which credential a method needs, because the
 * AppView checks the registration on one side and community permissions on the
 * other.
 *
 * Colibri rate-limits bridged blob uploads, so uploads are paced and every
 * request retries 429s with the server's `Retry-After`.
 */

import { AtpAgent } from "@atproto/api";
import { transport } from "@roomy-space/sdk";

import type { AdminSettings, ColibriSettings } from "./config.ts";
import type { BridgeAuth } from "./identity.ts";

const { ServiceAuthClient } = transport;

type ServiceAuthClient = InstanceType<typeof transport.ServiceAuthClient>;

import { isRecord } from "./json.ts";
import { resolvePds } from "./pds.ts";
import { sleep } from "./time.ts";

export interface ChannelView {
	readonly space: string;
	readonly type: string;
	readonly name: string;
	readonly category?: string;
	readonly private: boolean;
}

export interface CategoryView {
	readonly rkey: string;
	readonly name: string;
	readonly channels: readonly ChannelView[];
}

export interface ThreadView {
	readonly space: string;
	readonly channel: string;
	readonly name: string;
}

export interface RegistrationView {
	readonly id: string;
	/** The community the registration belongs to. */
	readonly community?: string;
	readonly bridge: string;
	readonly platform: string;
	readonly remoteSpace?: string;
	readonly channels: readonly string[];
	readonly links: readonly unknown[];
	readonly enabled: boolean;
}

export interface MessageAuthorView {
	readonly did: string;
	readonly displayName?: string;
	readonly avatar?: string;
	readonly bridge?: {
		readonly registration: string;
		readonly platform: string;
		readonly remoteId: string;
	};
}

export interface AttachmentView {
	readonly blob: unknown;
	readonly name?: string;
}

export interface MessageView {
	readonly rkey: string;
	readonly channel: string;
	readonly author: MessageAuthorView;
	readonly text: string;
	readonly createdAt: string;
	readonly parent?: { readonly rkey: string };
	readonly attachments?: readonly AttachmentView[];
	readonly reactions?: ReadonlyArray<{ readonly emoji: string }>;
}

export class ColibriError extends Error {
	constructor(
		readonly status: number,
		readonly errorName: string | undefined,
		message: string,
	) {
		super(message);
		this.name = "ColibriError";
	}
}

interface RequestInit {
	readonly params?: Record<string, string | undefined>;
	readonly body?: unknown;
	readonly raw?: { readonly bytes: Uint8Array; readonly mime: string };
}

interface ClientOptions {
	readonly colibri: ColibriSettings;
	readonly auth: BridgeAuth;
	readonly admin?: AdminSettings;
	/** Platform name stored on the registration; shown as "via …". */
	readonly platform: string;
	readonly uploadDelayMs: number;
}

const MAX_ATTEMPTS = 6;

/** The AppView's error shape, or the raw body when it is not JSON. */
function errorOf(status: number, body: string): ColibriError {
	try {
		const parsed: unknown = JSON.parse(body);
		if (isRecord(parsed)) {
			const record = parsed;
			const name = typeof record.error === "string" ? record.error : undefined;
			const message =
				typeof record.message === "string" ? record.message : body;
			return new ColibriError(status, name, message);
		}
	} catch {
		// fall through
	}
	return new ColibriError(status, undefined, body);
}

async function request<T>(
	baseUrl: string,
	nsid: string,
	token: string,
	init: RequestInit,
	isQuery: boolean,
): Promise<T> {
	const url = new URL(`${baseUrl.replace(/\/$/, "")}/xrpc/${nsid}`);
	if (init.params !== undefined) {
		for (const [key, value] of Object.entries(init.params)) {
			if (value !== undefined) url.searchParams.set(key, value);
		}
	}

	let bytes: BodyInit | undefined;
	const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
	if (init.raw !== undefined) {
		// Copy into a fresh ArrayBuffer: the byte array may be a view over a
		// larger buffer, and BodyInit wants the bytes themselves.
		const copy = new ArrayBuffer(init.raw.bytes.byteLength);
		new Uint8Array(copy).set(init.raw.bytes);
		bytes = new Blob([copy]);
		headers["Content-Type"] = init.raw.mime;
	} else if (!isQuery) {
		bytes = JSON.stringify(init.body ?? {});
		headers["Content-Type"] = "application/json";
	}

	for (let attempt = 1; ; attempt++) {
		let response: Response;
		try {
			response = await fetch(url, {
				method: isQuery ? "GET" : "POST",
				headers,
				...(bytes === undefined ? {} : { body: bytes }),
			});
		} catch (err) {
			if (attempt >= MAX_ATTEMPTS) throw err;
			await sleep(500 * 2 ** attempt);
			continue;
		}

		if (response.ok) {
			const text = await response.text();
			// biome-ignore lint/plugin: the response type is the caller's contract
			return (text.length === 0 ? {} : JSON.parse(text)) as T;
		}

		const body = await response.text();
		const retryable = response.status === 429 || response.status >= 500;
		if (!retryable || attempt >= MAX_ATTEMPTS) {
			throw errorOf(response.status, body);
		}
		const retryAfter = Number.parseFloat(
			response.headers.get("retry-after") ?? "",
		);
		const delayMs = Number.isFinite(retryAfter)
			? retryAfter * 1000
			: 500 * 2 ** attempt;
		await sleep(delayMs);
	}
}

export class ColibriClient {
	#adminAuth?: ServiceAuthClient;
	#lastUploadAt = 0;

	constructor(private readonly options: ClientOptions) {}

	/**
	 * The community this client writes to. Absent only on the service-wide
	 * client the pairing endpoint builds, which never calls a method that
	 * needs one.
	 */
	#community(): string {
		const community = this.options.colibri.community;
		if (community === undefined) {
			throw new Error("this Colibri client has no community configured");
		}
		return community;
	}

	/** A call signed by the bridge identity. */
	async bridge<T>(
		nsid: string,
		init: RequestInit & { readonly query?: boolean } = {},
	): Promise<T> {
		const token = await this.options.auth.token(
			nsid,
			this.options.colibri.appviewDid,
		);
		return request<T>(
			this.options.colibri.appviewUrl,
			nsid,
			token,
			init,
			init.query === true,
		);
	}

	/** A call made as the community admin, whose PDS mints the token. */
	async admin<T>(
		nsid: string,
		init: RequestInit & { readonly query?: boolean } = {},
	): Promise<T> {
		const token = await this.#adminToken(nsid);
		return request<T>(
			this.options.colibri.appviewUrl,
			nsid,
			token,
			init,
			init.query === true,
		);
	}

	async #adminToken(nsid: string): Promise<string> {
		const admin = this.options.admin;
		if (admin === undefined) {
			throw new Error(
				`${nsid} needs COLIBRI_ADMIN_IDENTIFIER and COLIBRI_ADMIN_APP_PASSWORD`,
			);
		}
		if (this.#adminAuth === undefined) {
			const pds = await resolvePds(admin.identifier, admin.pds);
			const agent = new AtpAgent({ service: pds });
			await agent.login({
				identifier: admin.identifier,
				password: admin.appPassword,
			});
			this.#adminAuth = new ServiceAuthClient(agent);
		}
		return this.#adminAuth.getToken(this.options.colibri.appviewDid, nsid);
	}

	/** Upload bytes to the community's repo, paced to respect the rate limit. */
	async uploadBlob(bytes: Uint8Array, mime: string): Promise<unknown> {
		const wait = this.options.uploadDelayMs - (Date.now() - this.#lastUploadAt);
		if (wait > 0) await sleep(wait);
		try {
			const result = await this.bridge<{ blob: unknown }>(
				"social.colibri.beta.bridge.uploadBlob",
				{
					params: {
						community: this.#community(),
						registration: this.registration(),
					},
					raw: { bytes, mime },
				},
			);
			return result.blob;
		} finally {
			this.#lastUploadAt = Date.now();
		}
	}

	/** The registration id, from the store-backed meta value. */
	registration(): string {
		const id = this.registrationId;
		if (id === undefined) {
			throw new Error(
				"no bridge registration recorded; run `pair` (and redeem the code) first",
			);
		}
		return id;
	}

	registrationId?: string;

	async pair(
		remoteSpace: string,
		remoteSpaceName: string,
	): Promise<{ code: string; expiresAt?: string }> {
		return this.bridge<{ code: string; expiresAt?: string }>(
			"social.colibri.beta.bridge.createPairing",
			{
				body: {
					platform: this.options.platform,
					remoteSpace,
					remoteSpaceName,
				},
			},
		);
	}

	async redeem(code: string): Promise<RegistrationView> {
		const result = await this.admin<{ registration: RegistrationView }>(
			"social.colibri.beta.bridge.redeemPairing",
			{ body: { community: this.#community(), code } },
		);
		return result.registration;
	}

	async getConfiguration(): Promise<{
		registrations: readonly RegistrationView[];
	}> {
		return this.bridge<{ registrations: readonly RegistrationView[] }>(
			"social.colibri.beta.bridge.getConfiguration",
			{ query: true },
		);
	}

	async updateBridge(
		registration: string,
		update: { channels?: readonly string[]; enabled?: boolean },
	): Promise<unknown> {
		return this.admin("social.colibri.beta.bridge.update", {
			body: {
				community: this.#community(),
				registration,
				...update,
			},
		});
	}

	async listChannels(): Promise<readonly ChannelView[]> {
		const result = await this.admin<{ channels: readonly ChannelView[] }>(
			"social.colibri.beta.community.listChannels",
			{ query: true, params: { community: this.#community() } },
		);
		return result.channels;
	}

	async listCategories(): Promise<readonly CategoryView[]> {
		const result = await this.admin<{ categories: readonly CategoryView[] }>(
			"social.colibri.beta.community.listCategories",
			{ query: true, params: { community: this.#community() } },
		);
		return result.categories;
	}

	async createCategory(name: string): Promise<string> {
		const result = await this.admin<{
			category: { rkey: string };
		}>("social.colibri.beta.category.create", {
			body: { community: this.#community(), name },
		});
		return result.category.rkey;
	}

	async createChannel(args: {
		name: string;
		description?: string;
		categoryRkey?: string;
	}): Promise<ChannelView> {
		const result = await this.admin<{ channel: ChannelView }>(
			"social.colibri.beta.channel.create",
			{
				body: {
					community: this.#community(),
					type: "social.colibri.beta.channel.text",
					name: args.name,
					...(args.description === undefined
						? {}
						: { description: args.description }),
					...(args.categoryRkey === undefined
						? {}
						: { category: args.categoryRkey }),
				},
			},
		);
		return result.channel;
	}

	async createThread(args: {
		channel: string;
		name: string;
	}): Promise<ThreadView> {
		const result = await this.admin<{ thread: ThreadView }>(
			"social.colibri.beta.thread.create",
			{
				body: {
					community: this.#community(),
					channel: args.channel,
					name: args.name,
				},
			},
		);
		return result.thread;
	}

	async deleteChannel(space: string): Promise<void> {
		await this.admin("social.colibri.beta.channel.delete", {
			body: { community: this.#community(), channel: space },
		});
	}

	async deleteCategory(rkey: string): Promise<void> {
		await this.admin("social.colibri.beta.category.delete", {
			body: { community: this.#community(), category: rkey },
		});
	}

	async listMessages(space: string): Promise<readonly MessageView[]> {
		const messages: MessageView[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.admin<{
				messages: readonly MessageView[];
				cursor?: string;
			}>("social.colibri.beta.channel.listMessages", {
				query: true,
				params: { channel: space, limit: "100", cursor },
			});
			messages.push(...page.messages);
			cursor = page.cursor;
		} while (cursor !== undefined);
		return messages;
	}

	async postMessage(body: Record<string, unknown>): Promise<string> {
		const result = await this.bridge<{ rkey: string }>(
			"social.colibri.beta.bridge.postMessage",
			{ body: { community: this.#community(), ...body } },
		);
		return result.rkey;
	}

	async addReaction(body: Record<string, unknown>): Promise<void> {
		await this.bridge("social.colibri.beta.bridge.addReaction", {
			body: { community: this.#community(), ...body },
		});
	}

	async deleteMessage(space: string, rkey: string): Promise<void> {
		await this.bridge("social.colibri.beta.bridge.deleteMessage", {
			body: {
				community: this.#community(),
				registration: this.registration(),
				channel: space,
				rkey,
			},
		});
	}

	async replaceAvatar(remoteId: string, avatar: unknown): Promise<number> {
		const result = await this.bridge<{ updated: number }>(
			"social.colibri.beta.bridge.replaceAvatar",
			{
				body: {
					community: this.#community(),
					registration: this.registration(),
					remoteId,
					avatar,
				},
			},
		);
		return result.updated;
	}
}
