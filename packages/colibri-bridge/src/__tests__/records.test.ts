import { describe, expect, test } from "bun:test";
import { buildPlan, channelTypeOf } from "../records.ts";
import type { RoomyRecord } from "../roomy.ts";

function record(
	collection: string,
	rkey: string,
	body: Record<string, unknown>,
): RoomyRecord {
	return { repo: "did:plc:space", collection, rkey, record: body };
}

const SPACE = "did:plc:space";

function fixture(): RoomyRecord[] {
	return [
		record("space.roomy.space.info", "self", {
			name: "ATScience",
			description: "science",
		}),
		record("space.roomy.space.room", "chan1", {
			kind: "space.roomy.channel",
			name: "lobby",
			deleted: false,
		}),
		record("space.roomy.space.room", "chan2", {
			kind: "space.roomy.channel",
			name: "general",
			deleted: false,
		}),
		record("space.roomy.space.room", "thread1", {
			kind: "space.roomy.thread",
			name: "A thread",
			parent: "chan2",
			deleted: false,
		}),
		record("space.roomy.space.room", "threadOrphan", {
			kind: "space.roomy.thread",
			name: "No parent",
			deleted: false,
		}),
		record("space.roomy.space.room", "gone", {
			kind: "space.roomy.channel",
			name: "deleted",
			deleted: true,
		}),
		record("space.roomy.space.sidebar", "self", {
			categories: [
				{ id: "cat1", name: "general", children: ["chan1"] },
				{ id: "cat2", name: "work", children: ["chan2", "gone", "thread1"] },
			],
		}),
		record("space.roomy.room.message", "m1", {
			room: "chan1",
			author: "did:plc:author1",
			createdAt: "2026-01-01T00:00:00.000Z",
			content: { mimeType: "text/markdown", data: { $bytes: "aGk=" } },
		}),
		record("space.roomy.room.message", "m2", {
			room: "chan2",
			author: "did:plc:author2",
			createdAt: "2026-01-02T00:00:00.000Z",
			content: { mimeType: "text/markdown", data: { $bytes: "aGk=" } },
			extensions: {
				"space.roomy.extension.attachments.v0": {
					attachments: [
						{ $type: "space.roomy.attachment.reply.v0", target: "m1" },
						{
							$type: "space.roomy.attachment.image.v0",
							uri: "atblob://did:plc:a/bafk",
						},
					],
				},
			},
		}),
		record("space.roomy.room.message", "m3", {
			room: "gone",
			author: "did:plc:author1",
			createdAt: "2026-01-03T00:00:00.000Z",
			content: { mimeType: "text/markdown", data: { $bytes: "aGk=" } },
		}),
		record("space.roomy.room.reaction", "r1", {
			target: "m1",
			user: "did:plc:author2",
			reaction: "👍",
		}),
	];
}

describe("buildPlan", () => {
	test("reads the space's identity and structure", () => {
		const plan = buildPlan(fixture());
		expect(plan.info?.name).toBe("ATScience");
		expect(plan.categories.map((category) => category.name)).toEqual([
			"general",
			"work",
		]);
		// Threads are not channels in a category, and deleted rooms drop out.
		expect(plan.categories[1]?.roomIds).toEqual(["chan2"]);
		expect(plan.threadRoomIds).toEqual(["thread1"]);
		expect([...plan.skippedRoomIds].sort()).toEqual(["gone", "threadOrphan"]);
	});

	test("keeps live messages in order and skips messages in deleted rooms", () => {
		const plan = buildPlan(fixture());
		expect(plan.messages.map((message) => message.rkey)).toEqual(["m1", "m2"]);
	});

	test("reads reply and image attachments", () => {
		const plan = buildPlan(fixture());
		const second = plan.messages.find((message) => message.rkey === "m2");
		expect(second?.replyTo).toBe("m1");
		expect(second?.images).toEqual([{ uri: "atblob://did:plc:a/bafk" }]);
	});

	test("lists authors and reactions", () => {
		const plan = buildPlan(fixture());
		expect(plan.authorDids).toEqual(["did:plc:author1", "did:plc:author2"]);
		expect(plan.reactions).toEqual([
			{
				sourceKey: `${SPACE}:r1`,
				target: "m1",
				user: "did:plc:author2",
				emoji: "👍",
			},
		]);
	});

	test("keeps a voice room's kind for channel creation", () => {
		const plan = buildPlan([
			record("space.roomy.space.room", "voice1", {
				kind: "space.roomy.voice",
				name: "General",
				deleted: false,
			}),
		]);
		const room = plan.rooms.get("voice1");
		if (room === undefined) throw new Error("voice room missing from plan");
		expect(channelTypeOf(room)).toBe("social.colibri.beta.channel.voice");
		expect(channelTypeOf({ ...room, kind: "space.roomy.channel" })).toBe(
			"social.colibri.beta.channel.text",
		);
	});
});
