import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildStructurePlan,
  channelTypeOf,
  clipText,
  type SourceRecord,
  type SourceRoom,
} from "./plan.ts";

function record(
  collection: string,
  rkey: string,
  body: Record<string, unknown>,
): SourceRecord {
  return { collection, rkey, record: body };
}

function fixture(): SourceRecord[] {
  return [
    record("space.roomy.space.info", "self", {
      name: "ATScience",
      description: "science",
    }),
    record("space.roomy.space.room", "chan1", {
      kind: "space.roomy.channel",
      name: "lobby",
    }),
    record("space.roomy.space.room", "chan2", {
      kind: "space.roomy.channel",
      name: "general",
      description: "the main room",
    }),
    record("space.roomy.space.room", "voice1", {
      kind: "space.roomy.voice",
      name: "stage",
    }),
    record("space.roomy.space.room", "thread1", {
      kind: "space.roomy.thread",
      name: "A thread",
      parent: "chan2",
    }),
    record("space.roomy.space.room", "threadOrphan", {
      kind: "space.roomy.thread",
      name: "No parent",
    }),
    record("space.roomy.space.room", "gone", {
      kind: "space.roomy.channel",
      name: "deleted",
      deleted: true,
    }),
    record("space.roomy.space.sidebar", "self", {
      categories: [
        { id: "cat1", name: "general", children: ["chan1", "gone", "thread1"] },
        { id: "cat2", name: "work", children: ["chan2"] },
      ],
    }),
  ];
}

describe("buildStructurePlan", () => {
  test("maps categories and channels, dropping threads and deleted rooms", () => {
    const plan = buildStructurePlan(fixture());
    assert.deepEqual(plan.info, { name: "ATScience", description: "science" });
    assert.deepEqual(plan.categories, [
      { id: "cat1", name: "general", roomIds: ["chan1"] },
      { id: "cat2", name: "work", roomIds: ["chan2"] },
    ]);
    assert.deepEqual([...plan.orphanRoomIds].sort(), ["voice1"]);
    assert.deepEqual(plan.threadRoomIds, ["thread1"]);
    assert.deepEqual([...plan.skippedRoomIds].sort(), ["gone", "threadOrphan"]);
    assert.equal(plan.rooms.get("chan2")?.description, "the main room");
  });

  test("skips thread rooms whose parent channel is deleted", () => {
    const records = [
      record("space.roomy.space.room", "chan", {
        kind: "space.roomy.channel",
        name: "chan",
        deleted: true,
      }),
      record("space.roomy.space.room", "thread", {
        kind: "space.roomy.thread",
        name: "thread",
        parent: "chan",
      }),
    ];
    const plan = buildStructurePlan(records);
    assert.deepEqual(plan.threadRoomIds, []);
    assert.deepEqual([...plan.skippedRoomIds].sort(), ["chan", "thread"]);
  });

  test("treats a voice room parent as unthreadable", () => {
    const records = [
      record("space.roomy.space.room", "voice", {
        kind: "space.roomy.voice",
        name: "voice",
      }),
      record("space.roomy.space.room", "thread", {
        kind: "space.roomy.thread",
        name: "thread",
        parent: "voice",
      }),
    ];
    assert.deepEqual(buildStructurePlan(records).threadRoomIds, []);
  });

  test("an empty record set plans nothing", () => {
    const plan = buildStructurePlan([]);
    assert.equal(plan.categories.length, 0);
    assert.equal(plan.orphanRoomIds.length, 0);
    assert.equal(plan.threadRoomIds.length, 0);
    assert.equal(plan.info, undefined);
  });
});

describe("channelTypeOf", () => {
  test("voice rooms become voice channels, everything else text", () => {
    const voice: SourceRoom = {
      id: "v",
      name: "v",
      kind: "space.roomy.voice",
      deleted: false,
    };
    const text: SourceRoom = {
      id: "c",
      name: "c",
      kind: "space.roomy.channel",
      deleted: false,
    };
    assert.equal(channelTypeOf(voice), "social.colibri.beta.channel.voice");
    assert.equal(channelTypeOf(text), "social.colibri.beta.channel.text");
  });
});

describe("clipText", () => {
  test("leaves short values and truncates long ones", () => {
    assert.equal(clipText("short", 10), "short");
    assert.equal(clipText("0123456789abc", 10), "0123456789");
  });
});
