import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "../store.ts";

function storeAtTemp(): Store {
	return new Store(
		join(mkdtempSync(join(tmpdir(), "bridge-store-")), "bridge.sqlite"),
	);
}

describe("Store", () => {
	test("remembers the registration and channel mappings", () => {
		const store = storeAtTemp();
		try {
			store.setMeta("registration", "abc");
			store.setChannel("room1", "at:space/x", "text");
			store.setCategory("cat1", "rkey1");
			store.setThread("thread1", "at:space/t");
			store.setMessage("m1", "c1", "at:space/x");
			store.setReaction("repo:r1");
			store.setAvatarDone("did:plc:a");
			store.setAuthor("did:plc:a", "Ariel");
			store.setBlob("atblob://a/b", { $type: "blob" });

			expect(store.meta("registration")).toBe("abc");
			expect(store.channel("room1")).toEqual({
				space: "at:space/x",
				type: "text",
			});
			expect(store.category("cat1")).toBe("rkey1");
			expect(store.thread("thread1")).toBe("at:space/t");
			expect(store.message("m1")).toEqual({
				colibriRkey: "c1",
				channelSpace: "at:space/x",
			});
			expect(store.reactionDone("repo:r1")).toBe(true);
			expect(store.avatarDone("did:plc:a")).toBe(true);
			expect(store.author("did:plc:a")).toBe("Ariel");
			expect(store.blob("atblob://a/b")).toEqual({ $type: "blob" });
		} finally {
			store.close();
		}
	});

	test("is idempotent: re-setting a mapping replaces it", () => {
		const store = storeAtTemp();
		try {
			store.setMessage("m1", "c1", "space1");
			store.setMessage("m1", "c2", "space2");
			expect(store.message("m1")).toEqual({
				colibriRkey: "c2",
				channelSpace: "space2",
			});
			expect(store.counts().messages).toBe(1);
		} finally {
			store.close();
		}
	});

	test("counts created structure", () => {
		const store = storeAtTemp();
		try {
			store.setCategory("c", "r");
			store.setChannel("a", "s1", "text");
			store.setChannel("b", "s2", "text");
			store.setThread("t", "s3");
			store.setMessage("m", "r1", "s1");
			const counts = store.counts();
			expect(counts).toEqual({
				categories: 1,
				channels: 2,
				threads: 1,
				messages: 1,
				reactions: 0,
				avatars: 0,
			});
			expect(store.channelSpaces().sort()).toEqual(["s1", "s2"]);
			expect(store.threadSpaces()).toEqual(["s3"]);
		} finally {
			store.close();
		}
	});

	test("returns undefined for records it has not seen", () => {
		const store = storeAtTemp();
		try {
			expect(store.meta("x")).toBeUndefined();
			expect(store.channel("x")).toBeUndefined();
			expect(store.message("x")).toBeUndefined();
			expect(store.reactionDone("x")).toBe(false);
			expect(store.avatarDone("x")).toBe(false);
			expect(store.blob("x")).toBeUndefined();
		} finally {
			store.close();
		}
	});
});
