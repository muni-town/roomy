/**
 * Turning a Roomy message record into Colibri message text.
 *
 * Roomy stores a mime type and bytes: markdown for most messages, a TipTap
 * document for rich text ones. Colibri takes plain text (2,048 characters)
 * with optional facets, so the job is to render the document to text and split
 * anything too long. Mentions and links stay in the text as typed; facets are
 * not reconstructed.
 */

export interface Content {
	readonly mimeType: string;
	readonly data?: { readonly $bytes?: string };
}

export interface MessageLike {
	readonly content?: Content;
	readonly system?: {
		readonly kind: string;
		readonly linkToRoom?: string;
		readonly isCreationLink?: boolean;
	};
	readonly forwardOf?: readonly string[];
	readonly author?: string;
}

const RICH_TEXT = "application/vnd.roomy.richtext+json";

/** The text a message's content carries, decoded from its bytes. */
export function decodeContent(content: Content): string {
	const encoded = content.data?.$bytes;
	if (encoded === undefined) return "";
	const raw = Buffer.from(encoded, "base64").toString("utf8");
	if (content.mimeType !== RICH_TEXT) return raw;
	try {
		return richTextToPlain(JSON.parse(raw));
	} catch {
		// A malformed document is still better shown as its stored text.
		return raw;
	}
}

interface Block {
	readonly $type?: string;
	readonly text?: unknown;
	readonly children?: readonly Block[];
	readonly content?: readonly Block[];
}

/** Render one TipTap block and its children. */
export function renderBlock(block: Block): string {
	if (typeof block.text === "string") return block.text;
	const children = block.children ?? block.content ?? [];
	const inner = children.map(renderBlock).join("\n");
	const type = block.$type ?? "";
	if (type.includes("unorderedList")) {
		return inner
			.split("\n")
			.map((line) => `- ${line}`)
			.join("\n");
	}
	if (type.includes("orderedList")) {
		return inner
			.split("\n")
			.map((line, index) => `${index + 1}. ${line}`)
			.join("\n");
	}
	if (type.includes("blockquote")) {
		return inner
			.split("\n")
			.map((line) => `> ${line}`)
			.join("\n");
	}
	return inner;
}

/** Render a rich-text document to plain text. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The blocks a document carries, ignoring anything that is not one. */
function blocksOf(value: unknown): Block[] {
	if (!isRecord(value)) return [];
	const blocks = Array.isArray(value.blocks)
		? value.blocks
		: Array.isArray(value.content)
			? value.content
			: [];
	return blocks.filter(isRecord);
}

export function richTextToPlain(doc: unknown): string {
	return blocksOf(doc).map(renderBlock).join("\n");
}

/** The text Colibri should show for one Roomy message record. */
export function messageText(
	message: MessageLike,
	context: {
		readonly roomName: (roomId: string) => string;
		readonly authorName: (did: string) => string;
	},
): string {
	if (message.content !== undefined) return decodeContent(message.content);
	if (message.system !== undefined) {
		const room = context.roomName(message.system.linkToRoom ?? "");
		const verb =
			message.system.isCreationLink === true ? "created" : "linked to";
		const author = context.authorName(message.author ?? "");
		return `${author} ${verb} #${room}`;
	}
	if (message.forwardOf !== undefined) return "(forwarded message)";
	return "";
}

/**
 * Split text into Colibri-sized posts.
 *
 * Splits prefer a newline near the limit so a split message does not cut a
 * line in half, and fall back to the hard limit when there is none.
 */
export function chunkText(text: string, max = 2048): string[] {
	if (text.length <= max) return [text];
	const chunks: string[] = [];
	let rest = text;
	while (rest.length > max) {
		let cut = rest.lastIndexOf("\n", max);
		if (cut < max / 2) cut = max;
		chunks.push(rest.slice(0, cut));
		rest = rest.slice(cut).replace(/^\n/, "");
	}
	if (rest.length > 0) chunks.push(rest);
	return chunks;
}

/** Clip a value to a lexicon's maximum length. */
export function clip(value: string, max: number): string {
	return value.length <= max ? value : value.slice(0, max);
}
