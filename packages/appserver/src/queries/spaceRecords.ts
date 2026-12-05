/**
 * A space's change feed as current records, folded once per snapshot.
 *
 * `docs/plans/record-migration.md` §4 P3. The admin read endpoints
 * (`space.roomy.admin.getSpaceRecords`, `space.roomy.admin.getSpaceRecordCounts`)
 * both need the same thing: every record the space's `record_changes`
 * partition currently describes, in lexicon shape.
 *
 * The fold reads its input in `(idx, ord)` batches, applying each batch to an
 * incremental folder and dropping it. A busy space's partition is larger than
 * the process can hold — Meri's Forest is well past that point — and only the
 * records the fold currently describes need to be resident, never the log that
 * produced them. What survives a batch is the folder: one body per live
 * `(repo, collection, rkey)`.
 *
 * The result is kept in an in-process cache keyed by `(space, latest_event)`,
 * so paging a space costs one scan rather than one per page. The cache holds
 * one snapshot per space — a busy space re-folds after every write, and keeping
 * eight whole-space snapshots of it is eight times the memory for no gain — and
 * its resident bytes are budgeted by {@link MAX_CACHED_FOLD_BYTES}, evicting
 * least-recently-used folds rather than growing without bound. Evicting costs a
 * re-fold, which is correct because the snapshot bounds the input: a cursor
 * carries the snapshot it was minted under, and replaying it folds the same
 * rows even after an append has moved `latest_event` on.
 *
 * Nothing here opens a per-space DB. The feed is partitioned by `stream_id` in
 * the event-log DB, so the events worker answers both the fold's input and the
 * snapshot lookup.
 */

import { openEventsDb } from "../db/db.ts";
import {
  createRecordFolder,
  type FoldedRecord,
  type RecordFolder,
} from "../materialization/records/foldChanges.ts";
import {
  KIND_BY_COLLECTION,
  RECORD_KINDS,
  type RecordKind,
} from "../materialization/records/recordKinds.ts";
import { refusalOf, toRecordJson } from "../materialization/records/toRecordJson.ts";
import type { RecordChangeRow } from "../streams/recordChanges.ts";
import { XrpcError } from "../xrpc/errors.ts";

/** One record the space's feed currently describes, ready to serve. */
export interface SpaceRecord {
  readonly repo: string;
  readonly collection: string;
  readonly rkey: string;
  /** The record as its lexicon declares it, `$type` and `createdAt` included. */
  readonly record: Readonly<Record<string, unknown>>;
  /**
   * Whether the record exists as one change wrote it (`create`) or has been
   * rewritten since (`update`).
   *
   * A fold has no op of its own — an edit of an absent record is an upsert
   * create and a create followed by an edit is two changes. This is the fold's
   * own answer: one applied change means the record is what that change wrote,
   * more than one means it has been rewritten.
   */
  readonly op: "create" | "update";
}

/** How many folded records one kind holds. */
export interface KindCount {
  readonly kind: string;
  readonly collection: string;
  readonly count: number;
}

/** How many folded records one repo holds. */
export interface RepoCount {
  readonly repo: string;
  readonly count: number;
}

/**
 * Folded records a lexicon cannot state, grouped by why.
 *
 * `toRecordJson` reports these rather than bending them into a shape that
 * validates (plan §3 D5): a `federationGrant` patch that is not the record's
 * grant set, and a profile whose fields have no place in
 * `space.roomy.user.profile`. They are counted, not served as records, so the
 * answer to "what would migration lose" is a number rather than a silent drop.
 */
export interface UnexpressibleCount {
  readonly collection: string;
  readonly reason: string;
  readonly count: number;
}

/** Every record a space's feed describes at one snapshot, with its tallies. */
export interface SpaceRecordSet {
  readonly space: string;
  /** The `latest_event` the fold is pinned to. */
  readonly snapshot: number;
  /** Expressible records, ordered by repo, collection, then rkey. */
  readonly records: readonly FoldedRecord[];
  /** Expressible records: the sum of `byKind` and of `byRepo`. */
  readonly total: number;
  readonly byKind: readonly KindCount[];
  readonly byRepo: readonly RepoCount[];
  readonly unexpressible: {
    readonly total: number;
    readonly entries: readonly UnexpressibleCount[];
  };
}

/** Where a page stopped, and the snapshot it was folded under. */
export interface RecordCursor {
  readonly snapshot: number;
  readonly repo: string;
  readonly collection: string;
  readonly rkey: string;
}

/** Rows read from the feed per round trip to the events worker. */
const BATCH_ROWS = 2_000;

/** Whole-space snapshots kept: one each. */
const MAX_FOLDS = 8;

/**
 * Heap a fold's retained records may cost and still be cached, estimated.
 *
 * A folded body is held as its JSON string, the object it parses to, and the
 * map entry that keys it — about {@link BODY_FOOTPRINT} times the body's own
 * bytes. The budget is the sum over cached folds, and above it paging re-folds
 * rather than pinning the snapshot; the fold itself is still served.
 *
 * `APPSERVER_RECORD_FOLD_CACHE_BYTES` overrides it for a host with room to
 * spare, which is the only way to page an enormous space from one fold.
 */
const MAX_CACHED_FOLD_BYTES = (() => {
  const raw = process.env.APPSERVER_RECORD_FOLD_CACHE_BYTES;
  if (raw === undefined) return 128 * 1024 * 1024;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 128 * 1024 * 1024;
})();

/** Resident bytes per retained body byte, measured over a folded space. */
const BODY_FOOTPRINT = 3;

/** A cached fold and what it costs. */
interface FoldEntry {
  readonly snapshot: number;
  readonly pending: Promise<SpaceRecordSet>;
  /** Estimated resident bytes; 0 until the fold finishes. */
  bytes: number;
}

/**
 * Cached folds, one snapshot per space. Values are promises so two requests
 * that arrive before the first fold finishes share it; a rejection evicts its
 * entry.
 */
const folds = new Map<string, FoldEntry>();

/** Evict oldest folds until the resident budget holds, keeping `keep`. */
function evictOverBudget(keep: string): void {
  let total = 0;
  for (const entry of folds.values()) total += entry.bytes;
  for (const [key, entry] of folds) {
    if (total <= MAX_CACHED_FOLD_BYTES) return;
    if (key === keep) continue;
    folds.delete(key);
    total -= entry.bytes;
  }
}

/** Drop every cached fold. Used by tests, which reuse a space DID per DB. */
export function _resetSpaceRecordFolds(): void {
  folds.clear();
}

/** The snapshot a fresh read folds, or `-1` when the stream has no events. */
async function latestEventOf(space: string): Promise<number> {
  const row = await openEventsDb()
    .query("select latest_event from stream_state where stream_id = ?")
    .get<{ latest_event: number }>(space);
  return row?.latest_event ?? -1;
}

/** A `record_changes` row as the fold reads it. */
interface RawRow {
  readonly idx: number;
  readonly ord: number;
  readonly kind: string;
  readonly repo: string;
  readonly collection: string;
  readonly rkey: string;
  readonly op: "create" | "update" | "delete";
  readonly order_stamp: string;
  readonly actor: string;
  readonly event_id: string;
  readonly body: string | null;
}

/**
 * Every change in the space's partition up to `snapshot`, in the log's order,
 * one bounded batch at a time.
 *
 * The batch is walked by the primary key's own `(idx, ord)`, so SQLite seeks
 * straight into the partition and each round trip returns only its own rows.
 * That is what keeps a large space's log from ever being resident whole.
 */
async function* changeBatches(
  space: string,
  snapshot: number,
): AsyncGenerator<RecordChangeRow[]> {
  let afterIdx = -1;
  let afterOrd = -1;
  const db = openEventsDb();

  for (;;) {
    const rows = await db
      .query(
        `select idx, ord, kind, repo, collection, rkey, op, order_stamp, actor,
                event_id, body
           from record_changes
          where stream_id = ?
            and idx <= ?
            and (idx > ? or (idx = ? and ord > ?))
          order by idx, ord
          limit ?`,
      )
      .all<RawRow>(
        space,
        snapshot,
        afterIdx,
        afterIdx,
        afterOrd,
        BATCH_ROWS,
      );
    if (rows.length === 0) return;

    const last = rows[rows.length - 1]!;
    afterIdx = last.idx;
    afterOrd = last.ord;

    yield rows.map((row) => ({
      streamId: space,
      idx: row.idx,
      ord: row.ord,
      kind: row.kind,
      repo: row.repo,
      collection: row.collection,
      rkey: row.rkey,
      op: row.op,
      orderStamp: row.order_stamp,
      actor: row.actor,
      eventId: row.event_id,
      body: row.body,
    }));

    if (rows.length < BATCH_ROWS) return;
  }
}

/** Count entries of a map into a list, largest first, ties by key. */
function tally<K extends string>(
  counts: Map<K, number>,
): Array<{ key: K; count: number }> {
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) =>
      a.count !== b.count ? b.count - a.count : a.key < b.key ? -1 : 1,
    );
}

/** Fold the space's changes, then tally what they describe. */
function summarize(
  space: string,
  snapshot: number,
  folder: RecordFolder,
): SpaceRecordSet {
  const records: FoldedRecord[] = [];
  const byKind = new Map<RecordKind, number>();
  const byRepo = new Map<string, number>();
  const unexpressible = new Map<string, number>();

  for (const folded of folder.finish()) {
    // The refusal is read without building the record: counting a large space
    // must not allocate a JSON copy of every record it counts.
    const reason = refusalOf(folded);
    if (reason !== undefined) {
      const key = `${folded.collection}\u0000${reason}`;
      unexpressible.set(key, (unexpressible.get(key) ?? 0) + 1);
      continue;
    }

    const kind = KIND_BY_COLLECTION[folded.collection]!;
    records.push(folded);
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
    byRepo.set(folded.repo, (byRepo.get(folded.repo) ?? 0) + 1);
  }

  return {
    space,
    snapshot,
    records,
    total: records.length,
    byKind: tally(byKind).map(({ key, count }) => ({
      kind: key,
      collection: RECORD_KINDS[key].collection,
      count,
    })),
    byRepo: tally(byRepo).map(({ key, count }) => ({ repo: key, count })),
    unexpressible: {
      total: [...unexpressible.values()].reduce((sum, n) => sum + n, 0),
      entries: tally(unexpressible).map(({ key, count }) => {
        const [collection, reason] = key.split("\u0000");
        return { collection: collection!, reason: reason!, count };
      }),
    },
  };
}

/**
 * The space's records at `snapshot`, folding at most once per snapshot.
 *
 * `snapshot` defaults to the stream's current `latest_event`; a cursor passes
 * the snapshot it was minted under so a page continuation sees the same fold.
 */
export function loadSpaceRecordSet(
  space: string,
  snapshot?: number,
): Promise<SpaceRecordSet> {
  return (async () => {
    const at = snapshot ?? (await latestEventOf(space));

    const cached = folds.get(space);
    if (cached !== undefined && cached.snapshot === at) {
      // Refresh recency: Map iteration order is insertion order.
      folds.delete(space);
      folds.set(space, cached);
      return cached.pending;
    }

    // Only a snapshot at least as new as the cached one is worth keeping: an
    // older cursor continuation must not evict the current fold of a busy
    // space, so it folds without touching the cache.
    const replaces = cached === undefined || at >= cached.snapshot;

    const folder = createRecordFolder();
    const pending = (async () => {
      for await (const rows of changeBatches(space, at)) {
        for (const row of rows) folder.apply(row);
      }
      return summarize(space, at, folder);
    })();

    if (replaces) {
      folds.delete(space);
      folds.set(space, { snapshot: at, pending, bytes: 0 });
      if (folds.size > MAX_FOLDS) {
        const oldest = folds.keys().next();
        if (!oldest.done) folds.delete(oldest.value);
      }
    }

    try {
      const set = await pending;
      if (replaces) {
        const entry = folds.get(space);
        if (entry?.pending === pending) {
          const bytes = folder.retainedBodyBytes() * BODY_FOOTPRINT;
          if (bytes > MAX_CACHED_FOLD_BYTES) folds.delete(space);
          else {
            entry.bytes = bytes;
            evictOverBudget(space);
          }
        }
      }
      return set;
    } catch (err) {
      if (replaces && folds.get(space)?.pending === pending) {
        folds.delete(space);
      }
      throw err;
    }
  })();
}

/** Whether a record sorts after the cursor's position. */
export function isAfterCursor(
  record: Pick<SpaceRecord, "repo" | "collection" | "rkey">,
  cursor: RecordCursor,
): boolean {
  if (record.repo !== cursor.repo) return record.repo > cursor.repo;
  if (record.collection !== cursor.collection) {
    return record.collection > cursor.collection;
  }
  return record.rkey > cursor.rkey;
}

/** One folded record in the shape the endpoint serves, or a corrupt-row error. */
function toSpaceRecord(folded: FoldedRecord): SpaceRecord {
  const json = toRecordJson(folded);
  if (!json.ok) {
    throw new Error(
      `record ${folded.collection}/${folded.rkey} was counted unexpressible and must not be served: ${json.reason}`,
    );
  }
  return {
    repo: folded.repo,
    collection: folded.collection,
    rkey: folded.rkey,
    record: json.record,
    op: folded.ops === 1 ? "create" : "update",
  };
}

/** How a page narrows the set, and where it starts. */
export interface RecordPageOptions {
  readonly repo?: string;
  readonly collection?: string;
  readonly cursor?: RecordCursor;
  readonly limit: number;
}

/**
 * One page of the set, in cursor order, plus the cursor a continuation needs.
 *
 * `repo` and `collection` narrow what a page returns, not what was folded: a
 * record re-homed by an edit is still folded from every row that touched it.
 * Only the page's records are turned into lexicon shape, so the rest of the
 * set costs its folded bodies and nothing more.
 */
export function pageRecords(
  set: SpaceRecordSet,
  opts: RecordPageOptions,
): { records: SpaceRecord[]; cursor?: RecordCursor } {
  const matching: FoldedRecord[] = [];
  for (const record of set.records) {
    if (opts.repo !== undefined && record.repo !== opts.repo) continue;
    if (
      opts.collection !== undefined &&
      record.collection !== opts.collection
    ) {
      continue;
    }
    if (opts.cursor !== undefined && !isAfterCursor(record, opts.cursor)) {
      continue;
    }
    matching.push(record);
    // One past the limit is all it takes to know a cursor is owed.
    if (matching.length > opts.limit) break;
  }

  const page = matching.slice(0, opts.limit).map(toSpaceRecord);
  const last = matching[opts.limit - 1];
  if (last === undefined || matching.length <= opts.limit) {
    return { records: page };
  }

  return {
    records: page,
    cursor: {
      snapshot: set.snapshot,
      repo: last.repo,
      collection: last.collection,
      rkey: last.rkey,
    },
  };
}

/** A cursor as the opaque string the endpoints hand back. */
export function encodeRecordCursor(cursor: RecordCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/**
 * The cursor an opaque string names, or a 400 naming the problem.
 *
 * The value is opaque to callers but not secret; a malformed one is a client
 * error rather than a silent restart at the first page, which would loop a
 * pager forever.
 */
export function decodeRecordCursor(raw: string): RecordCursor {
  const invalid = (why: string): XrpcError =>
    new XrpcError(
      400,
      "InvalidRequest",
      `cursor is not one this endpoint issued: ${why}`,
    );

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalid("not base64url JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid("not an object");
  }

  const { snapshot, repo, collection, rkey } = parsed as Record<
    string,
    unknown
  >;
  if (
    typeof snapshot !== "number" ||
    !Number.isInteger(snapshot) ||
    typeof repo !== "string" ||
    typeof collection !== "string" ||
    typeof rkey !== "string"
  ) {
    throw invalid("missing its snapshot or position");
  }
  return { snapshot, repo, collection, rkey };
}
