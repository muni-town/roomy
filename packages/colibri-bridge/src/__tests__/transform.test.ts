import { describe, expect, test } from "bun:test";

import {
	chunkText,
	clip,
	decodeContent,
	messageText,
	richTextToPlain,
} from "../transform.ts";

function bytes(text: string): string {
	return Buffer.from(text, "utf8").toString("base64");
}

describe("richTextToPlain", () => {
	test("renders paragraphs, lists and quotes", () => {
		const doc = {
			blocks: [
				{ $type: "space.roomy.richtext.blocks#text", text: "Hello" },
				{
					$type: "space.roomy.richtext.blocks#unorderedList",
					children: [
						{ $type: "space.roomy.richtext.blocks#text", text: "one" },
						{ $type: "space.roomy.richtext.blocks#text", text: "two" },
					],
				},
				{
					$type: "space.roomy.richtext.blocks#orderedList",
					children: [
						{ $type: "space.roomy.richtext.blocks#text", text: "first" },
						{ $type: "space.roomy.richtext.blocks#text", text: "second" },
					],
				},
				{
					$type: "space.roomy.richtext.blocks#blockquote",
					children: [
						{ $type: "space.roomy.richtext.blocks#text", text: "quoted" },
					],
				},
			],
		};
		expect(richTextToPlain(doc)).toBe(
			"Hello\n- one\n- two\n1. first\n2. second\n> quoted",
		);
	});

	test("falls back to an empty string for a non-document", () => {
		expect(richTextToPlain("nope")).toBe("");
	});
});

describe("decodeContent", () => {
	test("returns markdown verbatim", () => {
		expect(
			decodeContent({
				mimeType: "text/markdown",
				data: { $bytes: bytes("**hi**") },
			}),
		).toBe("**hi**");
	});

	test("renders a rich text document", () => {
		const doc = JSON.stringify({
			blocks: [{ $type: "space.roomy.richtext.blocks#text", text: "hi" }],
		});
		expect(
			decodeContent({
				mimeType: "application/vnd.roomy.richtext+json",
				data: { $bytes: bytes(doc) },
			}),
		).toBe("hi");
	});

	test("returns raw text for a broken document", () => {
		expect(
			decodeContent({
				mimeType: "application/vnd.roomy.richtext+json",
				data: { $bytes: bytes("{not json") },
			}),
		).toBe("{not json");
	});
});

describe("messageText", () => {
	const context = {
		roomName: (id: string) => (id === "room1" ? "general" : id),
		authorName: (did: string) => (did === "did:plc:a" ? "Ariel" : did),
	};

	test("renders a room-link system message", () => {
		expect(
			messageText(
				{
					system: {
						kind: "roomLink",
						linkToRoom: "room1",
						isCreationLink: true,
					},
					author: "did:plc:a",
				},
				context,
			),
		).toBe("Ariel created #general");
	});

	test("renders a link system message", () => {
		expect(
			messageText(
				{
					system: { kind: "roomLink", linkToRoom: "room1" },
					author: "did:plc:a",
				},
				context,
			),
		).toBe("Ariel linked to #general");
	});

	test("renders forwards and empty records", () => {
		expect(messageText({ forwardOf: ["x"] }, context)).toBe(
			"(forwarded message)",
		);
		expect(messageText({}, context)).toBe("");
	});
});

describe("chunkText", () => {
	test("keeps short text whole", () => {
		expect(chunkText("hello", 10)).toEqual(["hello"]);
	});

	test("splits on a newline and loses nothing", () => {
		const text = `${"a".repeat(8)}\n${"b".repeat(8)}\n${"c".repeat(8)}`;
		const chunks = chunkText(text, 10);
		expect(chunks.every((chunk) => chunk.length <= 10)).toBe(true);
		expect(chunks.join("\n")).toBe(text);
	});

	test("hard-splits a line longer than the limit", () => {
		const chunks = chunkText("x".repeat(25), 10);
		expect(chunks.map((chunk) => chunk.length)).toEqual([10, 10, 5]);
	});
});

test("clip cuts at the limit", () => {
	expect(clip("abcdef", 3)).toBe("abc");
	expect(clip("ab", 3)).toBe("ab");
});
