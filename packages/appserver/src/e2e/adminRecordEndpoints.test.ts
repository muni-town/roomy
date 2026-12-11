/**
 * Admin record reads end to end: a space's events through the real write path,
 * then `getSpaceRecords` / `getSpaceRecordCounts` serving the folded set.
 *
 * The assertions are the fold's, not the event log's. The corpus below writes
 * six events that fold to three records: an edited message keeps one record
 * holding the edit, a deleted message leaves none, and `spaceInfo` — a kind the
 * feed only ever updates — appears once. Reading `record_changes` or
 * `stream_events` directly reports six changes and the pre-edit body, so
 * replacing the fold with a row scan fails these tests.
 *
 * The pagination test is the plan's acceptance (§4 P3): the cursor carries the
 * snapshot it was minted under, so a page continuation after a concurrent
 * append is exactly the records that append did not touch.
 *
 * Run: bun test --cwd packages/appserver src/e2e/adminRecordEndpoints.test.ts
 */

import { describe, expect, test } from "bun:test";
import { newUlid } from "@roomy-space/sdk";

import { _setAdminDids } from "../admin.ts";
import type { DbLike } from "../db/types.ts";
import {
  seedJoinedSpace,
  seedRoom,
  seedSpace,
  spaceDb,
  startAppserver,
  type E2eContext,
} from "./helpers.ts";

const USER = "did:plc:e2e-records-user";
const OTHER = "did:plc:e2e-records-other";
const ADMIN = "did:plc:e2e-records-admin";
const SPACE = "did:web:space-records.example";

_setAdminDids([ADMIN]);

/** Text content in the event's blob shape. */
function content(text: string): Record<string, unknown> {
  return {
    mimeType: "text/plain",
    data: { $bytes: Buffer.from(text, "utf8").toString("base64") },
  };
}

/**
 * Seed the space's membership directly (`createSpace` needs a PLC directory CI
 * does not have), then write every event through `sendEvents` so the feed and
 * the projection are produced by the real write path.
 */
async function seedSpaceWithRecords(ctx: E2eContext): Promise<{
  roomId: string;
  editedId: string;
  deletedId: string;
}> {
  seedSpace(ctx.db, SPACE, USER, { allowPublicJoin: 1 });
  seedJoinedSpace(ctx.db, USER, SPACE);
  await spaceDb(ctx.db, SPACE).run(
    "insert or ignore into edges (head, tail, label) values (?, ?, 'admin')",
    [SPACE, USER],
  );

  const roomId = newUlid();
  const editedId = newUlid();
  const deletedId = newUlid();

  // The write path validates each event against the projection as it stands,
  // so the room has to land before anything names it.
  const room = await ctx.authedFetch(USER)(
    `${ctx.baseUrl}/xrpc/space.roomy.space.sendEvents`,
    {
      method: "POST",
      body: JSON.stringify({
        spaceId: SPACE,
        events: [
          {
            id: roomId,
            $type: "space.roomy.room.createRoom.v0",
            kind: "space.roomy.channel",
            name: "general",
          },
        ],
      }),
    },
  );
  if (room.status !== 200) {
    throw new Error(
      `seedSpaceWithRecords: createRoom ${room.status}: ${await room.text()}`,
    );
  }

  const res = await ctx.authedFetch(USER)(
    `${ctx.baseUrl}/xrpc/space.roomy.space.sendEvents`,
    {
      method: "POST",
      body: JSON.stringify({
        spaceId: SPACE,
        events: [
          {
            id: editedId,
            $type: "space.roomy.message.createMessage.v0",
            room: roomId,
            body: content("before edit"),
            extensions: {},
          },
          {
            id: deletedId,
            $type: "space.roomy.message.createMessage.v0",
            room: roomId,
            body: content("deleted"),
            extensions: {},
          },
          {
            id: newUlid(),
            $type: "space.roomy.message.editMessage.v0",
            room: roomId,
            messageId: editedId,
            body: content("after edit"),
          },
          {
            id: newUlid(),
            $type: "space.roomy.message.deleteMessage.v0",
            room: roomId,
            messageId: deletedId,
          },
          // The adapter never emits `create` for this kind, so the fold's
          // upsert is what makes the record exist at all.
          {
            id: newUlid(),
            $type: "space.roomy.space.updateSpaceInfo.v0",
            name: "Records Space",
          },
        ],
      }),
    },
  );
  if (res.status !== 200) {
    throw new Error(
      `seedSpaceWithRecords: sendEvents ${res.status}: ${await res.text()}`,
    );
  }

  return { roomId, editedId, deletedId };
}

interface ServedRecord {
  repo: string;
  collection: string;
  rkey: string;
  record: Record<string, unknown>;
  op: string;
}

interface RecordsPage {
  records: ServedRecord[];
  cursor?: string;
}

async function getRecords(
  ctx: E2eContext,
  query: Record<string, string | number> = {},
): Promise<RecordsPage> {
  const params = new URLSearchParams({
    space: SPACE,
    ...Object.fromEntries(
      Object.entries(query).map(([key, value]) => [key, String(value)]),
    ),
  });
  const res = await ctx.authedFetch(ADMIN)(
    `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?${params}`,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as RecordsPage;
}

/** The message text a served record carries. */
function messageText(record: ServedRecord): string {
  const body = record.record.content as {
    data: { $bytes: string };
  };
  return Buffer.from(body.data.$bytes, "base64").toString("utf8");
}

describe("space.roomy.admin.getSpaceRecords", () => {
  test("serves the folded record set, not the change log", async () => {
    const ctx = await startAppserver();
    const { editedId, deletedId } = await seedSpaceWithRecords(ctx);

    const { records, cursor } = await getRecords(ctx);

    // Six events, six changes, three records: createRoom, two creates, an
    // edit, a delete and an update-on-absent.
    expect(records).toHaveLength(3);
    expect(cursor).toBeUndefined();

    const edited = records.find((r) => r.rkey === editedId);
    expect(edited).toBeDefined();
    expect(edited!.repo).toBe(USER);
    expect(edited!.collection).toBe("space.roomy.room.message");
    expect(edited!.record.$type).toBe("space.roomy.room.message");
    // The fold applied two changes to the key; the record holds the last one.
    expect(edited!.op).toBe("update");
    expect(messageText(edited!)).toBe("after edit");
    expect(typeof edited!.record.createdAt).toBe("string");

    // The delete removed the record rather than emitting one.
    expect(records.some((r) => r.rkey === deletedId)).toBe(false);

    const info = records.find((r) => r.collection === "space.roomy.space.info");
    expect(info).toBeDefined();
    expect(info!.repo).toBe(SPACE);
    expect(info!.rkey).toBe("self");
    expect(info!.record.name).toBe("Records Space");

    const room = records.find((r) => r.collection === "space.roomy.space.room");
    expect(room).toBeDefined();
    expect(room!.repo).toBe(SPACE);

    // Ordering is the fold's: repo, then collection, then rkey.
    const keys = records.map((r) => `${r.repo}|${r.collection}|${r.rkey}`);
    expect(keys).toEqual([...keys].sort());
  });

  test("filters by repo and by collection without narrowing the fold", async () => {
    const ctx = await startAppserver();
    const { editedId } = await seedSpaceWithRecords(ctx);

    const byRepo = await getRecords(ctx, { repo: USER });
    expect(byRepo.records).toHaveLength(1);
    expect(byRepo.records[0]!.rkey).toBe(editedId);

    const byCollection = await getRecords(ctx, {
      collection: "space.roomy.room.message",
    });
    expect(byCollection.records).toHaveLength(1);
    expect(byCollection.records[0]!.rkey).toBe(editedId);
  });

  test("pagination is stable across a concurrent append", async () => {
    const ctx = await startAppserver();
    const { roomId } = await seedSpaceWithRecords(ctx);

    const first = await getRecords(ctx, { limit: 2 });
    expect(first.records).toHaveLength(2);
    expect(first.cursor).toBeDefined();

    // Append while the caller is between pages. The cursor's snapshot is older
    // than this write, so the continuation must not see it — and must not skip
    // or duplicate a record that was in the first page's snapshot.
    const laterId = newUlid();
    const appended = await ctx.authedFetch(USER)(
      `${ctx.baseUrl}/xrpc/space.roomy.space.sendEvents`,
      {
        method: "POST",
        body: JSON.stringify({
          spaceId: SPACE,
          events: [
            {
              id: laterId,
              $type: "space.roomy.message.createMessage.v0",
              room: roomId,
              body: content("written while paging"),
              extensions: {},
            },
          ],
        }),
      },
    );
    expect(appended.status).toBe(200);

    const second = await getRecords(ctx, {
      limit: 2,
      cursor: first.cursor!,
    });
    expect(second.records).toHaveLength(1);
    expect(second.cursor).toBeUndefined();

    const paged = [...first.records, ...second.records].map((r) => r.rkey);
    expect(new Set(paged).size).toBe(3);
    expect(paged).not.toContain(laterId);

    // A fresh read sees the append.
    const fresh = await getRecords(ctx);
    expect(fresh.records).toHaveLength(4);
    expect(fresh.records.some((r) => r.rkey === laterId)).toBe(true);
  });

  test("a malformed cursor is a 400, not a silent restart", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);

    const res = await ctx.authedFetch(ADMIN)(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?space=${encodeURIComponent(SPACE)}&cursor=not-a-cursor`,
    );
    expect(res.status).toBe(400);
  });

  test("a space admin who is not an operator reads the space's records", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);

    // USER holds this space's admin edge; the allowlist names only ADMIN.
    const res = await ctx.authedFetch(USER)(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?space=${encodeURIComponent(SPACE)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as RecordsPage;
    expect(body.records).toHaveLength(3);
  });

  test("a member who is not a space admin is refused", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);
    seedSpace(ctx.db, SPACE, OTHER);

    const res = await ctx.authedFetch(OTHER)(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?space=${encodeURIComponent(SPACE)}`,
    );
    expect(res.status).toBe(403);
  });

  test("anonymous callers are refused", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);

    const res = await ctx.anonFetch(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?space=${encodeURIComponent(SPACE)}`,
    );
    expect(res.status).toBe(401);
  });

  test("a space the appserver does not know is a 404, not a new DB", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);

    const res = await ctx.authedFetch(USER)(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?space=${encodeURIComponent("did:web:no-such-space.example")}`,
    );
    expect(res.status).toBe(404);
  });
});

describe("space.roomy.admin.getSpaceRecordCounts", () => {
  test("counts the folded set per kind and per repo", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);

    const res = await ctx.authedFetch(ADMIN)(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecordCounts?space=${encodeURIComponent(SPACE)}`,
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.total).toBe(3);
    expect(body.snapshot).toBeGreaterThanOrEqual(0);
    expect(body.byKind).toEqual(
      expect.arrayContaining([
        { kind: "message", collection: "space.roomy.room.message", count: 1 },
        { kind: "room", collection: "space.roomy.space.room", count: 1 },
        { kind: "spaceInfo", collection: "space.roomy.space.info", count: 1 },
      ]),
    );
    expect(body.byRepo).toEqual(
      expect.arrayContaining([
        { repo: USER, count: 1 },
        { repo: SPACE, count: 2 },
      ]),
    );
    // Everything in this corpus has a lexicon. The tally is what a later
    // migration reads to find out what it would lose.
    expect(body.unexpressible).toEqual({ total: 0, entries: [] });
  });

  test("a space admin who is not an operator counts the space's records", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);

    const res = await ctx.authedFetch(USER)(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecordCounts?space=${encodeURIComponent(SPACE)}`,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.space).toBe(SPACE);
    expect(body.total).toBe(3);
  });

  test("anonymous callers are refused", async () => {
    const ctx = await startAppserver();
    await seedSpaceWithRecords(ctx);

    const res = await ctx.anonFetch(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecordCounts?space=${encodeURIComponent(SPACE)}`,
    );
    expect(res.status).toBe(401);
  });
});

/**
 * A federated pair: A originates, B receives. Seeded through the real write
 * path because a receiver grant is only accepted once A has exposed the
 * channel — the same order the federation flow writes them in.
 */
const FED_A = "did:web:space-records-fed-a.example";
const FED_B = "did:web:space-records-fed-b.example";
const FED_ADMIN_A = "did:plc:e2e-records-fed-admin-a";
const FED_ADMIN_B = "did:plc:e2e-records-fed-admin-b";

async function seedFederatedPair(ctx: E2eContext): Promise<string> {
  const channel = newUlid();
  seedSpace(ctx.db, FED_A, FED_ADMIN_A);
  seedSpace(ctx.db, FED_A, FED_ADMIN_B);
  seedSpace(ctx.db, FED_B, FED_ADMIN_B);
  seedJoinedSpace(ctx.db, FED_ADMIN_B, FED_B);
  await spaceDb(ctx.db, FED_A).run(
    "insert or ignore into edges (head, tail, label) values (?, ?, 'admin')",
    [FED_A, FED_ADMIN_A],
  );
  await spaceDb(ctx.db, FED_B).run(
    "insert or ignore into edges (head, tail, label) values (?, ?, 'admin')",
    [FED_B, FED_ADMIN_B],
  );
  seedRoom(ctx.db, channel, FED_A);

  const send = async (
    did: string,
    spaceId: string,
    event: Record<string, unknown>,
  ) => {
    const res = await ctx.authedFetch(did)(
      `${ctx.baseUrl}/xrpc/space.roomy.space.sendEvents`,
      { method: "POST", body: JSON.stringify({ spaceId, events: [event] }) },
    );
    if (res.status !== 200) {
      throw new Error(
        `seedFederatedPair: ${String(event.$type)} ${res.status}: ${await res.text()}`,
      );
    }
  };

  await send(FED_ADMIN_B, FED_A, {
    id: newUlid(),
    $type: "space.roomy.federation.request.v0",
    federatingSpaceDid: FED_B,
    message: "please federate",
  });
  await send(FED_ADMIN_A, FED_A, {
    id: newUlid(),
    $type: "space.roomy.federation.respond.v0",
    federatingSpaceDid: FED_B,
    approve: true,
  });
  // The origin grant: A's repo, keyed by B.
  await send(FED_ADMIN_A, FED_A, {
    id: newUlid(),
    $type: "space.roomy.federation.setRoomPermission.v0",
    federatingSpaceDid: FED_B,
    roomId: channel,
    permission: "read",
  });
  // The receiver grant: B's repo, keyed by the origin space.
  await send(FED_ADMIN_B, FED_B, {
    id: newUlid(),
    $type: "space.roomy.federation.setReceiverPermission.v0",
    originSpaceId: FED_A,
    roomId: channel,
    grantee: FED_B,
    kind: "members",
    permission: "read",
  });

  return channel;
}

describe("federation grants are ordinary records", () => {
  test("both grant kinds fold, in their own repo, unexpressible zero", async () => {
    const ctx = await startAppserver();
    const channel = await seedFederatedPair(ctx);

    const countsUrl = (space: string) =>
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecordCounts?space=${encodeURIComponent(space)}`;

    // A's repo holds the origin grant, keyed by B.
    let res = await ctx.authedFetch(ADMIN)(countsUrl(FED_A));
    expect(res.status).toBe(200);
    let counts = await res.json();
    expect(counts.byKind).toEqual(
      expect.arrayContaining([
        {
          kind: "federationGrant",
          collection: "space.roomy.federation.grant",
          count: 1,
        },
      ]),
    );
    expect(counts.unexpressible).toEqual({ total: 0, entries: [] });

    // B's repo holds the receiver grant, keyed by the origin space.
    res = await ctx.authedFetch(ADMIN)(countsUrl(FED_B));
    expect(res.status).toBe(200);
    counts = await res.json();
    expect(counts.byKind).toEqual(
      expect.arrayContaining([
        {
          kind: "federationReceiverGrant",
          collection: "space.roomy.federation.receiverGrant",
          count: 1,
        },
      ]),
    );
    expect(counts.unexpressible).toEqual({ total: 0, entries: [] });

    const recordsUrl = (space: string) =>
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?space=${encodeURIComponent(space)}`;

    res = await ctx.authedFetch(ADMIN)(recordsUrl(FED_A));
    expect(res.status).toBe(200);
    const originGrant = ((await res.json()) as RecordsPage).records.find(
      (r) => r.collection === "space.roomy.federation.grant",
    );
    expect(originGrant).toBeDefined();
    expect(originGrant!.repo).toBe(FED_A);
    expect(originGrant!.rkey).toBe(FED_B);
    expect(originGrant!.record.$type).toBe("space.roomy.federation.grant");
    expect(originGrant!.record.origin).toEqual([
      { room: channel, permission: "read" },
    ]);

    res = await ctx.authedFetch(ADMIN)(recordsUrl(FED_B));
    expect(res.status).toBe(200);
    const receiverGrant = ((await res.json()) as RecordsPage).records.find(
      (r) => r.collection === "space.roomy.federation.receiverGrant",
    );
    expect(receiverGrant).toBeDefined();
    expect(receiverGrant!.repo).toBe(FED_B);
    expect(receiverGrant!.rkey).toBe(FED_A);
    expect(receiverGrant!.record.$type).toBe(
      "space.roomy.federation.receiverGrant",
    );
    expect(receiverGrant!.record.receiver).toEqual([
      {
        room: channel,
        permission: "read",
        grantee: FED_B,
        granteeKind: "members",
      },
    ]);
  });
});

/**
 * A feed larger than one read batch, written straight into the events DB.
 *
 * The loader walks a partition in `(idx, ord)` batches, so the risk this
 * guards is a boundary bug — a row skipped or applied twice where one batch
 * ends and the next begins — and a fold whose later changes land in a batch
 * after their creates. The write path's own coverage is above; what these rows
 * need to be is many.
 */
const BATCH_SPACE = "did:web:space-records-batches.example";
/** Creates, past the loader's 2,000-row read batch. */
const BATCH_CREATES = 4_500;
const BATCH_ROOM = newUlid();

/** One `record_changes` insert, in the feed's own column order. */
function batchRow(
  idx: number,
  rkey: string,
  op: "create" | "update" | "delete",
  body: unknown,
  repo: string = USER,
): {
  type: "run";
  sql: string;
  params: unknown[];
} {
  return {
    type: "run",
    sql: `insert into record_changes (
            stream_id, idx, ord, kind, repo, collection, rkey, op,
            order_stamp, actor, event_id, body
          ) values (?, ?, 0, 'message', ?, 'space.roomy.room.message', ?, ?, ?, ?, ?, ?)`,
    params: [
      BATCH_SPACE,
      idx,
      repo,
      rkey,
      op,
      String(idx).padStart(26, "0"),
      USER,
      `event-${idx}`,
      op === "delete" ? null : JSON.stringify(body),
    ],
  };
}

function batchMessage(text: string): Record<string, unknown> {
  return {
    room: BATCH_ROOM,
    author: USER,
    content: content(text),
    extensions: null,
  };
}

async function seedLargeFeed(ctx: E2eContext): Promise<void> {
  const steps = [];
  for (let i = 0; i < BATCH_CREATES; i++) {
    steps.push(
      batchRow(
        i,
        `m${String(i).padStart(5, "0")}`,
        "create",
        batchMessage(`message ${i}`),
      ),
    );
  }
  // An edit and a delete past every create: their batches see keys created in
  // earlier batches, and both rows name the space as their repo — repo
  // resolution is what puts them back on the author's record.
  steps.push(
    batchRow(BATCH_CREATES, "m00000", "update", {
      content: content("edited after every batch"),
    }, BATCH_SPACE),
    batchRow(BATCH_CREATES + 1, "m00001", "delete", null, BATCH_SPACE),
  );
  const events = ctx.db as unknown as DbLike;
  await events.transaction(steps);
  await ctx.db.run(
    "insert into stream_state (stream_id, latest_event) values (?, ?)",
    [BATCH_SPACE, BATCH_CREATES + 1],
  );
}

/** One page of an arbitrary space's records, as the admin. */
async function getRecordsFor(
  space: string,
  ctx: E2eContext,
  query: Record<string, string | number> = {},
): Promise<RecordsPage> {
  const params = new URLSearchParams({
    space,
    ...Object.fromEntries(
      Object.entries(query).map(([key, value]) => [key, String(value)]),
    ),
  });
  const res = await ctx.authedFetch(ADMIN)(
    `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecords?${params}`,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as RecordsPage;
}

describe("the fold reads a large partition in batches", () => {
  test("counts every record once, across batch boundaries", async () => {
    const ctx = await startAppserver();
    await seedLargeFeed(ctx);

    const res = await ctx.authedFetch(ADMIN)(
      `${ctx.baseUrl}/xrpc/space.roomy.admin.getSpaceRecordCounts?space=${encodeURIComponent(BATCH_SPACE)}`,
    );
    expect(res.status).toBe(200);
    const counts = await res.json();

    // Every create survived except the deleted one; the edit rewrote a create
    // rather than adding a record.
    expect(counts.total).toBe(BATCH_CREATES - 1);
    expect(counts.byKind).toEqual([
      {
        kind: "message",
        collection: "space.roomy.room.message",
        count: BATCH_CREATES - 1,
      },
    ]);
    expect(counts.byRepo).toEqual([{ repo: USER, count: BATCH_CREATES - 1 }]);
    expect(counts.unexpressible).toEqual({ total: 0, entries: [] });
    expect(counts.snapshot).toBe(BATCH_CREATES + 1);
  });

  test("pages the whole set without a duplicate or a skip", async () => {
    const ctx = await startAppserver();
    await seedLargeFeed(ctx);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const query: Record<string, string | number> = { limit: 1000 };
      if (cursor !== undefined) query["cursor"] = cursor;
      const page = await getRecordsFor(BATCH_SPACE, ctx, query);
      seen.push(...page.records.map((record) => record.rkey));
      cursor = page.cursor;
      if (cursor === undefined) break;
    }

    expect(seen).toHaveLength(BATCH_CREATES - 1);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual([...seen].sort());
    expect(seen).not.toContain("m00001");

    // The edit crossed the batch boundary and landed on its record.
    const first = await getRecordsFor(BATCH_SPACE, ctx, {
      repo: USER,
      limit: 1,
    });
    expect(first.records[0]!.rkey).toBe("m00000");
    expect(first.records[0]!.op).toBe("update");
    expect(messageText(first.records[0]!)).toBe("edited after every batch");
  });
});
