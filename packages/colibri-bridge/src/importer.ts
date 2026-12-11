/**
 * The migration: a Roomy space's structure and history into a Colibri
 * community.
 *
 * Two credentials do two different jobs, because Colibri's authorization is
 * split. **Structure** (categories, channels, threads, opening channels to the
 * bridge, redeeming the pairing code) needs a community member with management
 * permissions. **Content** (messages, reactions, images, avatars) is written
 * by the Space account through a `bridge.registration`, signed by the bridge
 * account's PDS.
 *
 * Every step records what it did in the store, so a run interrupted half way
 * through a channel resumes and a second run posts nothing new.
 */

import { fetchBlob } from "./blobs.ts";
import { ColibriClient, ColibriError } from "./colibri.ts";
import type { TargetConfig } from "./config.ts";
import { loadBridgeAuth } from "./identity.ts";
import { isRecord } from "./json.ts";
import { logger } from "./log.ts";
import {
	buildPlan,
	channelTypeOf,
	type Plan,
	type PlannedMessage,
} from "./records.ts";
import { RoomyClient } from "./roomy.ts";
import { Store } from "./store.ts";
import { sleep } from "./time.ts";
import { chunkText, clip, messageText } from "./transform.ts";

export interface ImportOptions {
	readonly dryRun?: boolean;
	/** Create categories/channels/threads and open them to the bridge. */
	readonly structure?: boolean;
	readonly avatars?: boolean;
	readonly images?: boolean;
	readonly maxMessages?: number;
}

export interface ImportReport {
	categories: number;
	channels: number;
	threads: number;
	messages: number;
	messageSkips: number;
	reactions: number;
	reactionFailures: number;
	avatars: number;
}

const STARTER_CHANNELS = new Set(["general"]);
const STARTER_CATEGORIES = new Set(["text channels", "voice channels"]);
const MAX_AVATAR_BYTES = 1_000_000;
const MAX_ATTACHMENTS = 10;

async function blueskyAvatar(did: string): Promise<string | undefined> {
	try {
		const response = await fetch(
			`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`,
		);
		if (!response.ok) return undefined;
		const profile: unknown = await response.json();
		if (!isRecord(profile)) return undefined;
		return typeof profile.avatar === "string" ? profile.avatar : undefined;
	} catch {
		return undefined;
	}
}

export class Importer {
	#colibri!: ColibriClient;
	#bridgeDid!: string;

	private constructor(
		private readonly config: TargetConfig,
		private readonly roomy: RoomyClient,
		private readonly store: Store,
	) {}

	static async create(config: TargetConfig): Promise<Importer> {
		const auth = await loadBridgeAuth(config.bridge);
		const roomy = await RoomyClient.connect(config.roomy, auth.serviceAuth);
		const store = new Store(`${config.dataDir}/bridge.sqlite`);
		const importer = new Importer(config, roomy, store);
		importer.#bridgeDid = auth.did;
		importer.#colibri = new ColibriClient({
			colibri: config.colibri,
			auth,
			admin: config.admin,
			platform: config.bridge.platform,
			uploadDelayMs: config.bridge.uploadDelayMs,
		});
		const registration = store.meta("registration");
		if (registration !== undefined)
			importer.#colibri.registrationId = registration;
		return importer;
	}

	/**
	 * Record the structure a client already created in Colibri — categories,
	 * channels and threads — so the content import maps onto it instead of
	 * creating a second layout. The mapping is the source room id to the
	 * Colibri space it became.
	 */
	seed(structure: {
		readonly registration: string;
		readonly channels: ReadonlyArray<{
			readonly room: string;
			readonly space: string;
			readonly type?: string;
		}>;
		readonly threads: ReadonlyArray<{
			readonly room: string;
			readonly space: string;
		}>;
	}): void {
		this.store.setMeta("registration", structure.registration);
		this.#colibri.registrationId = structure.registration;
		for (const channel of structure.channels) {
			this.store.setChannel(
				channel.room,
				channel.space,
				channel.type ?? "social.colibri.beta.channel.text",
			);
		}
		for (const thread of structure.threads) {
			this.store.setThread(thread.room, thread.space);
		}
	}

	/** The plan a run would execute, without writing anything. */
	async plan(): Promise<Plan> {
		return buildPlan(await this.roomy.records(this.config.roomy.space));
	}

	async #ensureRegistration(plan: Plan): Promise<void> {
		if (this.#colibri.registrationId !== undefined) return;
		// A registration may already exist — paired by hand in the Colibri app,
		// or the store was lost — in which case adopt it instead of pairing again.
		try {
			const configuration = await this.#colibri.getConfiguration();
			const existing = configuration.registrations.find(
				(candidate) =>
					candidate.bridge === this.#bridgeDid &&
					candidate.remoteSpace === this.config.roomy.space,
			);
			if (existing !== undefined) {
				this.store.setMeta("registration", existing.id);
				this.#colibri.registrationId = existing.id;
				logger.info("adopted registration", { registration: existing.id });
				return;
			}
		} catch {
			// No configuration readable yet; fall through to pairing.
		}
		const pairing = await this.#colibri.pair(
			this.config.roomy.space,
			plan.info?.name ?? "Roomy",
		);
		logger.info("pairing code created", {
			code: pairing.code,
			expiresAt: pairing.expiresAt,
		});
		if (this.config.admin === undefined) {
			throw new Error(
				`redeem code ${pairing.code} in Colibri (Manage Space → Bridges), then set COLIBRI_ADMIN_IDENTIFIER/COLIBRI_ADMIN_APP_PASSWORD so the import can record the registration`,
			);
		}
		let registrationId: string | undefined;
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				const registration = await this.#colibri.redeem(pairing.code);
				registrationId = registration.id;
				break;
			} catch (error) {
				// The AppView indexes a fresh community's owner asynchronously, so
				// an immediate redeem can race membership. A registration may also
				// already exist from an earlier run whose store was lost.
				const configuration = await this.#colibri.getConfiguration();
				const existing = configuration.registrations.find(
					(candidate) =>
						candidate.bridge === this.#bridgeDid &&
						candidate.remoteSpace === this.config.roomy.space,
				);
				if (existing !== undefined) {
					registrationId = existing.id;
					break;
				}
				if (attempt === 3) throw error;
				logger.warn("redeem failed; retrying", {
					attempt,
					error: error instanceof Error ? error.message : String(error),
				});
				await sleep(3000);
			}
		}
		if (registrationId === undefined) {
			throw new Error("pairing did not produce a registration");
		}
		this.store.setMeta("registration", registrationId);
		this.#colibri.registrationId = registrationId;
		logger.info("bridge paired", { registration: registrationId });
	}

	async #ensureStructure(plan: Plan): Promise<void> {
		const existingCategories = await this.#colibri.listCategories();
		const categoryByName = new Map(
			existingCategories.map((category) => [category.name, category.rkey]),
		);
		// Adopt channels that already exist by name, so a rerun with a lost
		// store does not create a second copy of the whole layout.
		const existingChannels = await this.#colibri.listChannels();
		const channelByName = new Map(
			existingChannels.map((channel) => [channel.name, channel]),
		);
		const adopted = new Set<string>();

		for (const category of plan.categories) {
			if (this.store.category(category.id) !== undefined) continue;
			const existing = categoryByName.get(clip(category.name, 32));
			const rkey =
				existing ??
				(await this.#colibri.createCategory(clip(category.name, 32)));
			this.store.setCategory(category.id, rkey);
			logger.info("category", {
				source: category.id,
				name: category.name,
				rkey,
			});
		}

		const createChannel = async (roomId: string, categoryRkey?: string) => {
			if (this.store.channel(roomId) !== undefined) return;
			const room = plan.rooms.get(roomId);
			if (room === undefined) return;
			const existing = channelByName.get(clip(room.name, 32));
			if (existing !== undefined && !adopted.has(existing.space)) {
				adopted.add(existing.space);
				this.store.setChannel(roomId, existing.space, channelTypeOf(room));
				logger.info("adopted channel", { source: roomId, name: room.name });
				return;
			}
			const channel = await this.#colibri.createChannel({
				name: clip(room.name, 32),
				description:
					room.description === undefined || room.description === ""
						? undefined
						: clip(room.description, 256),
				categoryRkey,
			});
			this.store.setChannel(roomId, channel.space, channelTypeOf(room));
			logger.info("channel", {
				source: roomId,
				name: room.name,
				space: channel.space,
			});
		};

		for (const category of plan.categories) {
			const categoryRkey = this.store.category(category.id);
			for (const roomId of category.roomIds)
				await createChannel(roomId, categoryRkey);
		}
		for (const roomId of plan.orphanRoomIds) await createChannel(roomId);

		for (const roomId of plan.threadRoomIds) {
			if (this.store.thread(roomId) !== undefined) continue;
			const room = plan.rooms.get(roomId);
			const parent = room?.parent;
			if (room === undefined || parent === undefined) continue;
			const parentSpace = this.store.channel(parent)?.space;
			if (parentSpace === undefined) continue;
			const thread = await this.#colibri.createThread({
				channel: parentSpace,
				name: clip(room.name, 128),
			});
			this.store.setThread(roomId, thread.space);
			logger.info("thread", {
				source: roomId,
				name: room.name,
				space: thread.space,
			});
		}

		await this.#pruneStarterLayout();
	}

	/**
	 * Remove the community's starter layout (`general`, `General`, and the two
	 * starter categories) once the imported channels exist.
	 *
	 * Only empty channels are removed, and only the well-known starter names,
	 * so a community that already had traffic is never touched.
	 */
	async #pruneStarterLayout(): Promise<void> {
		if (this.store.meta("pruned") !== undefined) return;
		const channels = await this.#colibri.listChannels();
		const mapped = new Set<string>();
		for (const space of this.store.channelSpaces()) mapped.add(space);
		for (const channel of channels) {
			if (mapped.has(channel.space)) continue;
			if (!STARTER_CHANNELS.has(channel.name.toLowerCase())) continue;
			const messages = await this.#colibri.listMessages(channel.space);
			if (messages.length > 0) continue;
			await this.#colibri.deleteChannel(channel.space);
			logger.info("removed starter channel", { name: channel.name });
		}
		const categories = await this.#colibri.listCategories();
		for (const category of categories) {
			if (!STARTER_CATEGORIES.has(category.name.toLowerCase())) continue;
			if (category.channels.length > 0) continue;
			await this.#colibri.deleteCategory(category.rkey);
			logger.info("removed starter category", { name: category.name });
		}
		this.store.setMeta("pruned", new Date().toISOString());
	}

	async #openChannels(): Promise<void> {
		const registration = this.#colibri.registrationId;
		if (registration === undefined) return;
		if (this.config.admin === undefined) {
			logger.warn(
				"no admin credentials; assuming channels are already open to the bridge",
			);
			return;
		}
		const channels = [...this.store.channelSpaces()];
		await this.#colibri.updateBridge(registration, {
			channels,
			enabled: true,
		});
		logger.info("bridge opened on channels", { count: channels.length });
	}

	async #authorNames(plan: Plan): Promise<Map<string, string>> {
		const names = new Map<string, string>();
		names.set(this.config.roomy.space, plan.info?.name ?? "Roomy");
		for (const did of plan.authorDids) {
			const stored = this.store.author(did);
			if (stored !== undefined) {
				names.set(did, stored);
				continue;
			}
			const profile = await this.roomy.profile(did);
			let name = profile?.displayName ?? profile?.handle;
			if (name === undefined) {
				try {
					const response = await fetch(
						`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`,
					);
					if (response.ok) {
						const body: unknown = await response.json();
						if (isRecord(body)) {
							if (typeof body.displayName === "string") {
								name = body.displayName;
							} else if (typeof body.handle === "string") {
								name = body.handle;
							}
						}
					}
				} catch {
					// fall through to the DID
				}
			}
			const resolved = clip(name ?? did, 128);
			this.store.setAuthor(did, resolved);
			names.set(did, resolved);
		}
		return names;
	}

	async #importAvatars(plan: Plan): Promise<number> {
		let imported = 0;
		const subjects = new Set(plan.authorDids);
		if (plan.info?.avatar !== undefined) subjects.add(this.config.roomy.space);
		for (const did of subjects) {
			if (this.store.avatarDone(did)) continue;
			const uri =
				did === this.config.roomy.space
					? plan.info?.avatar
					: ((await this.roomy.profile(did))?.avatar ??
						(await blueskyAvatar(did)));
			if (uri === undefined) continue;
			const blob = await fetchBlob(uri);
			if (blob === undefined) {
				logger.warn("avatar unavailable", { did, uri });
				continue;
			}
			if (blob.bytes.length > MAX_AVATAR_BYTES) {
				logger.warn("avatar exceeds Colibri's 1 MB cap; skipped", {
					did,
					bytes: blob.bytes.length,
				});
				continue;
			}
			const uploaded = await this.#colibri.uploadBlob(blob.bytes, blob.mime);
			const updated = await this.#colibri.replaceAvatar(did, uploaded);
			this.store.setAvatarDone(did);
			imported++;
			logger.info("avatar", { did, updated });
		}
		return imported;
	}

	async #uploadImages(
		message: PlannedMessage,
		enabled: boolean,
	): Promise<Array<{ blob: unknown; name?: string }>> {
		if (!enabled || message.images.length === 0) return [];
		const attachments: Array<{ blob: unknown; name?: string }> = [];
		for (const image of message.images.slice(0, MAX_ATTACHMENTS)) {
			let blob = this.store.blob(image.uri);
			if (blob === undefined) {
				const bytes = await fetchBlob(image.uri);
				if (bytes === undefined) {
					logger.warn("image unavailable", { uri: image.uri });
					continue;
				}
				blob = await this.#colibri.uploadBlob(
					bytes.bytes,
					image.mimeType ?? bytes.mime,
				);
				this.store.setBlob(image.uri, blob);
			}
			attachments.push({
				blob,
				name: image.uri.split("/").pop(),
			});
		}
		return attachments;
	}

	async #importMessages(
		plan: Plan,
		options: ImportOptions,
		names: ReadonlyMap<string, string>,
	): Promise<{ posted: number; skipped: number }> {
		const roomName = (id: string): string => plan.rooms.get(id)?.name ?? id;
		const authorName = (did: string): string => names.get(did) ?? did;
		let posted = 0;
		let skipped = 0;
		let processed = 0;

		for (const message of plan.messages) {
			if (options.maxMessages !== undefined && posted >= options.maxMessages) {
				break;
			}
			const space =
				this.store.channel(message.room)?.space ??
				this.store.thread(message.room);
			if (space === undefined) {
				skipped++;
				continue;
			}
			if (this.store.message(message.rkey) !== undefined) {
				skipped++;
				continue;
			}

			const attachments = await this.#uploadImages(
				message,
				options.images !== false,
			);
			const text = messageText(message, { roomName, authorName });
			const body =
				text.trim().length === 0
					? attachments.length > 0
						? "[image attachment]"
						: "(attachment)"
					: text;

			const reply =
				message.replyTo === undefined
					? undefined
					: this.store.message(message.replyTo);
			const parent =
				reply === undefined
					? undefined
					: { did: this.config.colibri.community, rkey: reply.colibriRkey };

			const chunks = chunkText(body);
			const [first, ...rest] = chunks;
			const rkey = await this.#colibri.postMessage({
				registration: this.#colibri.registration(),
				channel: space,
				author: { id: message.author, name: authorName(message.author) },
				text: first ?? "",
				createdAt: message.createdAt,
				remoteMessage: message.rkey,
				...(attachments.length > 0 ? { attachments } : {}),
				...(parent === undefined ? {} : { parent }),
			});
			this.store.setMessage(message.rkey, rkey, space);
			for (const [index, extra] of rest.entries()) {
				await this.#colibri.postMessage({
					registration: this.#colibri.registration(),
					channel: space,
					author: { id: message.author, name: authorName(message.author) },
					text: extra,
					createdAt: message.createdAt,
					remoteMessage: `${message.rkey}#${index + 1}`,
				});
			}
			posted++;
			processed++;
			if (processed % 50 === 0) {
				logger.info("messages", { posted, skipped });
			}
		}
		return { posted, skipped };
	}

	async #importReactions(
		plan: Plan,
		names: ReadonlyMap<string, string>,
	): Promise<{
		imported: number;
		failures: number;
	}> {
		let imported = 0;
		let failures = 0;
		for (const reaction of plan.reactions) {
			const mapped = this.store.message(reaction.target);
			if (mapped === undefined) continue;
			if (this.store.reactionDone(reaction.sourceKey)) continue;
			try {
				await this.#colibri.addReaction({
					registration: this.#colibri.registration(),
					channel: mapped.channelSpace,
					author: {
						id: reaction.user,
						name: names.get(reaction.user) ?? reaction.user,
					},
					target: {
						did: this.config.colibri.community,
						rkey: mapped.colibriRkey,
					},
					emoji: reaction.emoji,
				});
				imported++;
			} catch (error) {
				// Colibri keeps one reaction per emoji per message, so a second
				// person reacting with the same emoji is expected and not a failure.
				const duplicate =
					error instanceof ColibriError &&
					error.message.includes("already reacted");
				if (!duplicate) {
					failures++;
					logger.warn("reaction failed", {
						target: reaction.target,
						emoji: reaction.emoji,
						error: error instanceof Error ? error.message : String(error),
					});
					continue;
				}
			}
			this.store.setReaction(reaction.sourceKey);
		}
		return { imported, failures };
	}

	async run(options: ImportOptions = {}): Promise<ImportReport> {
		const plan = await this.plan();
		logger.info("plan", {
			space: this.config.roomy.space,
			community: this.config.colibri.community,
			categories: plan.categories.length,
			orphanChannels: plan.orphanRoomIds.length,
			threads: plan.threadRoomIds.length,
			skippedRooms: plan.skippedRoomIds.length,
			messages: plan.messages.length,
			reactions: plan.reactions.length,
			authors: plan.authorDids.length,
		});

		const report: ImportReport = {
			categories: 0,
			channels: 0,
			threads: 0,
			messages: 0,
			messageSkips: 0,
			reactions: 0,
			reactionFailures: 0,
			avatars: 0,
		};
		if (options.dryRun === true) {
			logger.info("dry run: nothing written");
			return report;
		}

		await this.#ensureRegistration(plan);
		if (options.structure !== false) {
			await this.#ensureStructure(plan);
			await this.#openChannels();
			const counts = this.store.counts();
			report.categories = counts.categories;
			report.channels = counts.channels;
			report.threads = counts.threads;
		}

		report.avatars =
			options.avatars === false ? 0 : await this.#importAvatars(plan);
		const names = await this.#authorNames(plan);
		const messages = await this.#importMessages(plan, options, names);
		report.messages = messages.posted;
		report.messageSkips = messages.skipped;
		const reactions = await this.#importReactions(plan, names);
		report.reactions = reactions.imported;
		report.reactionFailures = reactions.failures;

		logger.info("import complete", { ...report });
		return report;
	}

	close(): void {
		this.store.close();
	}
}
