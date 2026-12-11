/**
 * The plan a migration executes: the space's channel structure, its messages
 * and its reactions, read out of the record set.
 *
 * Roomy stores rooms as records with a kind and an optional parent (a thread's
 * channel), channels as sidebar categories, and messages that name their room.
 * Everything here is a pure read of the feed; nothing touches the network.
 */

import type { RoomyRecord } from "./roomy.ts";
import type { Content } from "./transform.ts";

const INFO = "space.roomy.space.info";
const ROOM = "space.roomy.space.room";
const SIDEBAR = "space.roomy.space.sidebar";
const MESSAGE = "space.roomy.room.message";
const REACTION = "space.roomy.room.reaction";
const ATTACHMENTS = "space.roomy.extension.attachments.v0";

export interface SourceRoom {
	readonly id: string;
	readonly name: string;
	readonly kind: string;
	readonly parent?: string;
	readonly description?: string;
	readonly deleted: boolean;
}

export interface ImageRef {
	readonly uri: string;
	readonly mimeType?: string;
}

export interface PlannedMessage {
	readonly rkey: string;
	readonly room: string;
	readonly author: string;
	readonly createdAt: string;
	readonly content?: Content;
	readonly system?: {
		readonly kind: string;
		readonly linkToRoom?: string;
		readonly isCreationLink?: boolean;
	};
	readonly forwardOf?: readonly string[];
	/** The message this one replies to, when it carries a reply reference. */
	readonly replyTo?: string;
	readonly images: readonly ImageRef[];
}

export interface PlannedReaction {
	/** Stable identity of the source row, for idempotency. */
	readonly sourceKey: string;
	readonly target: string;
	readonly user: string;
	readonly emoji: string;
}

export interface Plan {
	readonly info?: {
		readonly name?: string;
		readonly description?: string;
		readonly avatar?: string;
	};
	readonly rooms: ReadonlyMap<string, SourceRoom>;
	readonly categories: ReadonlyArray<{
		readonly id: string;
		readonly name: string;
		readonly roomIds: readonly string[];
	}>;
	readonly orphanRoomIds: readonly string[];
	readonly threadRoomIds: readonly string[];
	readonly skippedRoomIds: readonly string[];
	readonly messages: readonly PlannedMessage[];
	readonly reactions: readonly PlannedReaction[];
	readonly authorDids: readonly string[];
}

function stringField(
	record: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function roomOf(rkey: string, record: Record<string, unknown>): SourceRoom {
	const description = stringField(record, "description");
	const parent = stringField(record, "parent");
	return {
		id: rkey,
		name: stringField(record, "name") ?? rkey,
		kind: stringField(record, "kind") ?? "space.roomy.channel",
		...(parent === undefined ? {} : { parent }),
		...(description === undefined ? {} : { description }),
		deleted: record.deleted === true,
	};
}

function isThread(room: SourceRoom): boolean {
	return room.kind.includes("thread");
}

/** The Colibri channel space type for a Roomy room kind. */
export function channelTypeOf(room: SourceRoom): string {
	return room.kind.includes("voice")
		? "social.colibri.beta.channel.voice"
		: "social.colibri.beta.channel.text";
}

interface Attachments {
	readonly $type?: unknown;
	readonly target?: unknown;
	readonly uri?: unknown;
	readonly mimeType?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readContent(value: unknown): Content | undefined {
	if (!isRecord(value) || typeof value.mimeType !== "string") return undefined;
	const data = value.data;
	const bytes =
		isRecord(data) && typeof data.$bytes === "string"
			? { $bytes: data.$bytes }
			: undefined;
	return {
		mimeType: value.mimeType,
		...(bytes === undefined ? {} : { data: bytes }),
	};
}

function readSystem(
	value: unknown,
): NonNullable<PlannedMessage["system"]> | undefined {
	if (!isRecord(value) || typeof value.kind !== "string") return undefined;
	return {
		kind: value.kind,
		...(typeof value.linkToRoom === "string"
			? { linkToRoom: value.linkToRoom }
			: {}),
		...(typeof value.isCreationLink === "boolean"
			? { isCreationLink: value.isCreationLink }
			: {}),
	};
}

function readAttachments(record: Record<string, unknown>): Attachments[] {
	const extensions = record.extensions;
	if (!isRecord(extensions)) return [];
	const listed = extensions[ATTACHMENTS];
	if (!isRecord(listed) || !Array.isArray(listed.attachments)) return [];
	return listed.attachments.filter(isRecord);
}

function messageOf(
	rkey: string,
	record: Record<string, unknown>,
): PlannedMessage {
	let replyTo: string | undefined;
	const images: ImageRef[] = [];
	for (const attachment of readAttachments(record)) {
		const type = typeof attachment.$type === "string" ? attachment.$type : "";
		if (type.includes("reply") && typeof attachment.target === "string") {
			replyTo = attachment.target;
		}
		if (type.includes("image") && typeof attachment.uri === "string") {
			images.push({
				uri: attachment.uri,
				...(typeof attachment.mimeType === "string"
					? { mimeType: attachment.mimeType }
					: {}),
			});
		}
	}

	const content = readContent(record.content);
	const system = readSystem(record.system);
	const forwardOf = Array.isArray(record.forwardOf)
		? record.forwardOf.filter(
				(entry): entry is string => typeof entry === "string",
			)
		: undefined;
	return {
		rkey,
		room: stringField(record, "room") ?? "",
		author: stringField(record, "author") ?? "",
		createdAt: stringField(record, "createdAt") ?? "",
		...(content === undefined ? {} : { content }),
		...(system === undefined ? {} : { system }),
		...(forwardOf === undefined ? {} : { forwardOf }),
		...(replyTo === undefined ? {} : { replyTo }),
		images,
	};
}

/** Read a record set into the plan a migration executes. */
export function buildPlan(records: readonly RoomyRecord[]): Plan {
	const rooms = new Map<string, SourceRoom>();
	let info: Plan["info"];
	let categories: Plan["categories"] = [];

	for (const entry of records) {
		if (entry.collection === ROOM) {
			rooms.set(entry.rkey, roomOf(entry.rkey, entry.record));
		} else if (entry.collection === INFO) {
			info = {
				...(stringField(entry.record, "name") === undefined
					? {}
					: { name: stringField(entry.record, "name") }),
				...(stringField(entry.record, "description") === undefined
					? {}
					: { description: stringField(entry.record, "description") }),
				...(stringField(entry.record, "avatar") === undefined
					? {}
					: { avatar: stringField(entry.record, "avatar") }),
			};
		} else if (entry.collection === SIDEBAR) {
			const listed = entry.record.categories;
			if (!Array.isArray(listed)) continue;
			categories = listed.filter(isRecord).flatMap((category) => {
				const name =
					typeof category.name === "string" ? category.name : undefined;
				const id = typeof category.id === "string" ? category.id : undefined;
				if (name === undefined || id === undefined) return [];
				const roomIds = (
					Array.isArray(category.children) ? category.children : []
				).filter((child): child is string => typeof child === "string");
				return [{ id, name, roomIds }];
			});
		}
	}

	const live = (id: string): boolean => {
		const room = rooms.get(id);
		return room !== undefined && !room.deleted;
	};

	const categoriesOut = categories.map((category) => ({
		id: category.id,
		name: category.name,
		roomIds: category.roomIds.filter((id) => {
			const room = rooms.get(id);
			return room !== undefined && !room.deleted && !isThread(room);
		}),
	}));

	const placed = new Set(categoriesOut.flatMap((category) => category.roomIds));
	const orphanRoomIds = [...rooms.values()]
		.filter((room) => !room.deleted && !isThread(room) && !placed.has(room.id))
		.map((room) => room.id);
	const threadRoomIds = [...rooms.values()]
		.filter(
			(room) =>
				!room.deleted &&
				isThread(room) &&
				room.parent !== undefined &&
				live(room.parent) &&
				rooms.get(room.parent)?.kind.includes("voice") !== true,
		)
		.map((room) => room.id);
	const skippedRoomIds = [...rooms.values()]
		.filter(
			(room) =>
				room.deleted || (isThread(room) && !threadRoomIds.includes(room.id)),
		)
		.map((room) => room.id);

	const messages: PlannedMessage[] = [];
	const reactions: PlannedReaction[] = [];
	for (const entry of records) {
		if (entry.collection === MESSAGE) {
			const message = messageOf(entry.rkey, entry.record);
			if (live(message.room)) messages.push(message);
		} else if (entry.collection === REACTION) {
			const target = stringField(entry.record, "target");
			const user = stringField(entry.record, "user");
			const emoji = stringField(entry.record, "reaction");
			if (target !== undefined && user !== undefined && emoji !== undefined) {
				reactions.push({
					sourceKey: `${entry.repo}:${entry.rkey}`,
					target,
					user,
					emoji,
				});
			}
		}
	}

	messages.sort(
		(a, b) =>
			a.createdAt.localeCompare(b.createdAt) || a.rkey.localeCompare(b.rkey),
	);

	const authorDids = [
		...new Set([
			...messages.map((message) => message.author),
			...reactions.map((reaction) => reaction.user),
		]),
	]
		.filter((did) => did !== "")
		.sort();

	return {
		...(info === undefined ? {} : { info }),
		rooms,
		categories: categoriesOut,
		orphanRoomIds,
		threadRoomIds,
		skippedRoomIds,
		messages,
		reactions,
		authorDids,
	};
}
