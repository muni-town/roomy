import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { ColibriChannelView, ColibriClient } from "./client.ts";
import { buildStructurePlan, type SourceRecord } from "./plan.ts";
import { applyStructure, type StructureMapping } from "./structure.ts";

const COMMUNITY = "did:plc:community";

function record(
  collection: string,
  rkey: string,
  body: Record<string, unknown>,
): SourceRecord {
  return { collection, rkey, record: body };
}

function fixture(): SourceRecord[] {
  return [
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
    record("space.roomy.space.sidebar", "self", {
      categories: [
        { id: "cat1", name: "general", children: ["chan1"] },
        { id: "cat2", name: "work", children: ["chan2"] },
      ],
    }),
  ];
}

class FakeColibri {
  readonly categories: { rkey: string; name: string; channels: ColibriChannelView[] }[] = [];
  readonly channels: ColibriChannelView[] = [];
  readonly threads: { channel: string; name: string; space: string }[] = [];
  #next = 0;

  listCategories = async () =>
    this.categories.map((category) => ({
      rkey: category.rkey,
      name: category.name,
      channels: category.channels,
    }));

  listChannels = async () => [...this.channels];

  createCategory = async (_community: string, name: string) => {
    const rkey = `cat${++this.#next}`;
    this.categories.push({ rkey, name, channels: [] });
    return rkey;
  };

  createChannel = async (input: {
    category?: string;
    name: string;
    type: string;
    description?: string;
  }) => {
    const channel: ColibriChannelView = {
      space: `at:space/${COMMUNITY}/channel/${++this.#next}`,
      type: input.type,
      name: input.name,
      ...(input.category === undefined ? {} : { category: input.category }),
      ...(input.description === undefined ? {} : { description: input.description }),
    };
    this.channels.push(channel);
    return channel;
  };

  createThread = async (input: { channel: string; name: string }) => {
    const space = `at:space/${COMMUNITY}/thread/${++this.#next}`;
    this.threads.push({ channel: input.channel, name: input.name, space });
    return { space, channel: input.channel, name: input.name };
  };

  asClient(): ColibriClient {
    return this as unknown as ColibriClient;
  }
}

const EMPTY: StructureMapping = { categories: {}, channels: {}, threads: {} };

describe("applyStructure", () => {
  test("creates categories, channels, orphan channels and threads", async () => {
    const colibri = new FakeColibri();
    const plan = buildStructurePlan(fixture());
    const result = await applyStructure(colibri.asClient(), COMMUNITY, plan, EMPTY);

    assert.deepEqual(
      colibri.categories.map((category) => category.name).sort(),
      ["general", "work"],
    );
    assert.deepEqual(
      colibri.channels.map((channel) => channel.name).sort(),
      ["general", "lobby", "stage"],
    );
    // The voice room is an orphan: no category.
    assert.equal(
      colibri.channels.find((channel) => channel.name === "stage")?.category,
      undefined,
    );
    assert.equal(
      colibri.channels.find((channel) => channel.name === "general")?.description,
      "the main room",
    );
    assert.equal(colibri.threads.length, 1);
    assert.equal(colibri.threads[0]?.name, "A thread");
    assert.equal(
      colibri.threads[0]?.channel,
      result.mapping.channels.chan2?.space,
    );
    assert.deepEqual(result.created, { categories: 2, channels: 3, threads: 1 });
    assert.deepEqual(result.adopted, { categories: 0, channels: 0, threads: 0 });
  });

  test("a second run with the saved mapping writes nothing", async () => {
    const colibri = new FakeColibri();
    const plan = buildStructurePlan(fixture());
    const first = await applyStructure(colibri.asClient(), COMMUNITY, plan, EMPTY);

    const before = {
      categories: colibri.categories.length,
      channels: colibri.channels.length,
      threads: colibri.threads.length,
    };
    const second = await applyStructure(
      colibri.asClient(),
      COMMUNITY,
      plan,
      first.mapping,
    );

    assert.deepEqual(second.created, { categories: 0, channels: 0, threads: 0 });
    assert.deepEqual(second.mapping, first.mapping);
    assert.deepEqual(
      {
        categories: colibri.categories.length,
        channels: colibri.channels.length,
        threads: colibri.threads.length,
      },
      before,
    );
  });

  test("adopts an existing layout by name instead of duplicating it", async () => {
    const colibri = new FakeColibri();
    await colibri.createCategory(COMMUNITY, "general");
    await colibri.createCategory(COMMUNITY, "work");
    colibri.channels.push(
      {
        space: "at:space/existing/lobby",
        type: "social.colibri.beta.channel.text",
        name: "lobby",
      },
      {
        space: "at:space/existing/general",
        type: "social.colibri.beta.channel.text",
        name: "general",
      },
    );

    const result = await applyStructure(
      colibri.asClient(),
      COMMUNITY,
      buildStructurePlan(fixture()),
      EMPTY,
    );

    assert.deepEqual(result.created, { categories: 0, channels: 1, threads: 1 });
    assert.equal(result.adopted.categories, 2);
    assert.equal(result.adopted.channels, 2);
    assert.equal(result.mapping.channels.chan1?.space, "at:space/existing/lobby");
    // Only the voice room needed a new channel.
    assert.deepEqual(
      colibri.channels.map((channel) => channel.name).sort(),
      ["general", "lobby", "stage"],
    );
  });

  test("forgets a stored channel Colibri no longer has", async () => {
    const colibri = new FakeColibri();
    const plan = buildStructurePlan(fixture());
    const previous: StructureMapping = {
      categories: { cat1: "gone" },
      channels: {
        chan1: { space: "at:space/deleted/channel", type: "text" },
      },
      threads: {},
    };

    const result = await applyStructure(colibri.asClient(), COMMUNITY, plan, previous);

    assert.notEqual(result.mapping.channels.chan1?.space, "at:space/deleted/channel");
    assert.equal(colibri.channels.filter((c) => c.name === "lobby").length, 1);
  });
});
