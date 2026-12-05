/**
 * A space's change feed as current records, folded once per snapshot.
 *
 * `docs/plans/record-migration.md` §4 P3. The admin read endpoints
 * (`space.roomy.admin.getSpaceRecords`, `space.roomy.admin.getSpaceRecordCounts`)
 * both need the same thing: every record the space's `record_changes`
 * partition currently describes, in lexicon shape.
 *
 * A busy space's current records do not fit in memory — Meri's Forest folds to
 * a quarter of a million records whose JSON is around two thirds of a gigabyte
 * — so the fold keeps identities, not bodies. It reads the partition in
 * `(idx, ord)` batches and tracks, per live `(repo, collection, rkey)`: how many
 * changes produced it, and the log position of the last one. `body` is read
 * from the database only for the one kind whose expressibility depends on it
 * (`profile`), which is a rounding error of the feed.
 *
 * A page then materialises the bodies it needs. A record written by a single
 * change — 99.7% of Meri's Forest, and what creates are — is read back by its
 * primary key `(idx, ord)`. A record rewritten since is replayed from the
 * changes that name its `(collection, rkey)`, which is as narrow as the feed
 * allows. Only the page's records are ever turned into lexicon shape.
 *
 * The identity set is kept in an in-process cache keyed by
 * `(space, latest_event)`, so paging a space costs one scan rather than one per
 * page. The cache holds one snapshot per space — a busy space re-folds after
 * every write, and keeping eight whole-space snapshots of it is eight times the
 * memory for no gain — under a resident budget of
 * {@link MAX_CACHED_FOLD_BYTES}. Evicting costs a re-fold, which is correct
 * because the snapshot bounds the input: a cursor carries the snapshot it was
 * minted under, and replaying it folds the same rows even after an append has
 * moved `latest_event` on.
 *
 * Nothing here opens a per-space DB. The feed is partitioned by `stream_id` in
 * the event-log DB, so the events worker answers the fold's input, the
 * snapshot lookup, and the page's body reads.
 */

import { openEventsDb } from "../db/db.ts";
import {
  changeBody,
  createRecordFolder,
  type FoldedRecord,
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

/**
 * A record's identity in the fold, without its body.
 *
 * `idx`/`ord` is the log position of the change that last wrote it. When that
 * change is a `create` and `ops` is 1, the row's body *is* the record; anything
 * else has to be folded from the changes that name the record, because a lone
 * patch is not the record it patches. Those positions are remembered only once
 * a record is rewritten — `positions` — which is why a page can read a
 * rewritten record back without scanning the partition.
 */
export interface RecordRef {
  readonly repo: string;
  readonly collection: string;
  readonly rkey: string;
  readonly ops: number;
  /** The op of the change at `idx`/`ord`. */
  readonly lastOp: "create" | "update";
  readonly idx: number;
  readonly ord: number;
  /** Every change to the record's key, in log order; present once `ops` > 1. */
  readonly positions?: ReadonlyArray<readonly [number, number]>;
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
  readonly refs: readonly RecordRef[];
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

/** Records read back per primary-key lookup when materialising a page. */
const LOOKUP_ROWS = 400;

/** Whole-space snapshots kept: one each. */
const MAX_FOLDS = 8;

/**
 * Heap an identity set may cost and still be cached, estimated.
 *
 * A ref holds three short strings and three numbers behind a map entry — about
 * {@link REF_BYTES} resident bytes. The budget is the sum over cached folds, and
 * above it paging re-folds rather than pinning the snapshot; the fold itself is
 * still served. `APPSERVER_RECORD_FOLD_CACHE_BYTES` overrides it for a host with
 * room to spare, which is the only way to page an enormous space from one fold.
 */
const MAX_CACHED_FOLD_BYTES = (() => {
  const raw = process.env.APPSERVER_RECORD_FOLD_CACHE_BYTES;
  if (raw === undefined) return 128 * 1024 * 1024;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 128 * 1024 * 1024;
})();

/** Resident bytes per cached ref, measured over a folded space. */
const REF_BYTES = 320;

/** The one collection whose record shape is decided by its body. */
const PROFILE_COLLECTION = RECORD_KINDS.profile.collection;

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

/** The columns every read of the feed selects. */
const ROW_COLUMNS = `idx, ord, kind, repo, collection, rkey, op, order_stamp,
                    actor, event_id, body`;

/** A selected row as the fold reads it. */
function toChangeRow(space: string, row: RawRow): RecordChangeRow {
  return {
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
  };
}

/**
 * Every change in the space's partition up to `snapshot`, in the log's order,
 * one bounded batch at a time.
 *
 * The batch is walked by the primary key's own `(idx, ord)`, so SQLite seeks
 * straight into the partition and each round trip returns only its own rows.
 * `body` is read only for the collection whose body the fold has to see, so the
 * bytes of a message never cross the worker to be folded away.
 */
async function* changeBatches(
  space: string,
  snapshot: number,
): AsyncGenerator<Array<RecordChangeRow>> {
  let afterIdx = -1;
  let afterOrd = -1;
  const db = openEventsDb();

  for (;;) {
    const rows = await db
      .query(
        `select idx, ord, kind, repo, collection, rkey, op, order_stamp, actor,
                event_id,
                case when collection = ? then body else null end as body
           from record_changes
          where stream_id = ?
            and idx <= ?
            and (idx > ? or (idx = ? and ord > ?))
          order by idx, ord
          limit ?`,
      )
      .all<RawRow>(
        PROFILE_COLLECTION,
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

    yield rows.map((row) => toChangeRow(space, row));

    if (rows.length < BATCH_ROWS) return;
  }
}

/** A record the fold currently describes, and the body `profile` needs. */
interface LiveKey extends RecordRef {
  /** Present only for {@link PROFILE_COLLECTION}: its shape is read from here. */
  readonly body?: Readonly<Record<string, unknown>>;
}

/**
 * Identities and tallies of a space's current records.
 *
 * The rules are `foldChanges`' own — an update is an upsert, a delete removes,
 * an edit lands where the actor's repo holds the record — restated without the
 * bodies. A record's body is only read when its expressibility depends on it.
 */
function createKeyFolder(): {
  apply(row: RecordChangeRow): void;
  finish(): LiveKey[];
} {
  const keys = new Map<string, LiveKey>();

  return {
    apply(row) {
      const actorHolds =
        row.op !== "create" &&
        keys.has(`${row.actor}\u0000${row.collection}\u0000${row.rkey}`);
      const repo = actorHolds ? row.actor : row.repo;
      const key = `${repo}\u0000${row.collection}\u0000${row.rkey}`;

      if (row.op === "delete") {
        keys.delete(key);
        return;
      }

      const current = keys.get(key);
      let body: Readonly<Record<string, unknown>> | undefined;
      if (row.collection === PROFILE_COLLECTION) {
        const parsed = changeBody(row);
        body =
          row.op === "update" && current?.body !== undefined
            ? { ...current.body, ...parsed }
            : parsed;
      }

      // A rewritten record keeps the positions of every change that wrote it,
      // so a page can read it back by primary key instead of rescanning the
      // partition for its collection and rkey.
      const positions =
        current?.positions !== undefined
          ? [...current.positions, [row.idx, row.ord] as const]
          : current !== undefined
            ? [
                [current.idx, current.ord] as const,
                [row.idx, row.ord] as const,
              ]
            : undefined;

      keys.set(key, {
        repo,
        collection: row.collection,
        rkey: row.rkey,
        ops: (current?.ops ?? 0) + 1,
        lastOp: row.op,
        idx: row.idx,
        ord: row.ord,
        ...(positions === undefined ? {} : { positions }),
        ...(body === undefined ? {} : { body }),
      });
    },
    finish: () => [...keys.values()],
  };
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

/** Order records by repo, then collection, then rkey. */
function byRecordOrder(
  a: Pick<RecordRef, "repo" | "collection" | "rkey">,
  b: Pick<RecordRef, "repo" | "collection" | "rkey">,
): number {
  return (
    (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) ||
    (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : 0) ||
    (a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0)
  );
}

/** Fold the space's changes, then tally what they describe. */
function summarize(
  space: string,
  snapshot: number,
  keys: readonly LiveKey[],
): SpaceRecordSet {
  const refs: RecordRef[] = [];
  const byKind = new Map<RecordKind, number>();
  const byRepo = new Map<string, number>();
  const unexpressible = new Map<string, number>();

  for (const key of keys) {
    const kind = KIND_BY_COLLECTION[key.collection];
    if (kind === undefined) {
      throw new Error(
        `record ${key.collection}/${key.rkey} names no record kind`,
      );
    }

    const reason =
      key.body === undefined
        ? undefined
        : refusalOf(key.collection, key.rkey, key.body);
    if (reason !== undefined) {
      const at = `${key.collection}\u0000${reason}`;
      unexpressible.set(at, (unexpressible.get(at) ?? 0) + 1);
      continue;
    }

    refs.push({
      repo: key.repo,
      collection: key.collection,
      rkey: key.rkey,
      ops: key.ops,
      lastOp: key.lastOp,
      idx: key.idx,
      ord: key.ord,
      ...(key.positions === undefined ? {} : { positions: key.positions }),
    });
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
    byRepo.set(key.repo, (byRepo.get(key.repo) ?? 0) + 1);
  }

  refs.sort(byRecordOrder);

  return {
    space,
    snapshot,
    refs,
    total: refs.length,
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

    const folder = createKeyFolder();
    const pending = (async () => {
      for await (const rows of changeBatches(space, at)) {
        for (const row of rows) folder.apply(row);
      }
      return summarize(space, at, folder.finish());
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
          const bytes = set.refs.length * REF_BYTES;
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
  record: Pick<RecordRef, "repo" | "collection" | "rkey">,
  cursor: RecordCursor,
): boolean {
  if (record.repo !== cursor.repo) return record.repo > cursor.repo;
  if (record.collection !== cursor.collection) {
    return record.collection > cursor.collection;
  }
  return record.rkey > cursor.rkey;
}

/** The key a ref or folded record sits at. */
function recordKey(record: Pick<RecordRef, "repo" | "collection" | "rkey">): string {
  return `${record.repo}\u0000${record.collection}\u0000${record.rkey}`;
}

/** Split a list into chunks of at most `size`. */
function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * The records of refs written by exactly one change, read back by primary key.
 *
 * `idx` is the position the fold recorded for the record's last change, and one
 * applied change means there is nothing to merge: the row's body is the record.
 */
async function singleChangeRecords(
  space: string,
  refs: readonly RecordRef[],
): Promise<FoldedRecord[]> {
  const out: FoldedRecord[] = [];
  const db = openEventsDb();

  for (const batch of chunk(refs, LOOKUP_ROWS)) {
    const places = batch.map(() => "?").join(", ");
    const rows = await db
      .query(
        `select ${ROW_COLUMNS}
           from record_changes
          where stream_id = ? and idx in (${places})
          order by idx, ord`,
      )
      .all<RawRow>(space, ...batch.map((ref) => ref.idx));

    const at = new Map(rows.map((row) => [`${row.idx}\u0000${row.ord}`, row]));
    for (const ref of batch) {
      const row = at.get(`${ref.idx}\u0000${ref.ord}`);
      if (row === undefined) {
        throw new Error(
          `record ${ref.collection}/${ref.rkey} lost the change at ${ref.idx}`,
        );
      }
      out.push({
        repo: ref.repo,
        collection: ref.collection,
        rkey: ref.rkey,
        record: changeBody(toChangeRow(space, row)),
        orderStamp: row.order_stamp,
        ops: 1,
      });
    }
  }

  return out;
}

/**
 * The records of refs a single patch did not fully write, read back from every
 * change that wrote them.
 *
 * The fold remembered each such record's change positions, so these are
 * primary-key reads: no scan of the partition, and no assumption about what a
 * lone patch means. Rows are applied in log order through the same folder the
 * full fold uses, which is what resolves an entry patch against the record it
 * patches.
 */
async function replayedRecords(
  space: string,
  refs: readonly RecordRef[],
): Promise<FoldedRecord[]> {
  const wanted = new Set(refs.map(recordKey));
  const places = new Set<string>();
  for (const ref of refs) {
    const positions = ref.positions ?? [[ref.idx, ref.ord] as const];
    for (const [idx, ord] of positions) places.add(`${idx}\u0000${ord}`);
  }
  const idxs = [...new Set([...places].map((place) => Number(place.split("\u0000")[0])))];

  const rows: RawRow[] = [];
  const db = openEventsDb();
  for (const batch of chunk(idxs, LOOKUP_ROWS)) {
    const marks = batch.map(() => "?").join(", ");
    rows.push(
      ...(await db
        .query(
          `select ${ROW_COLUMNS}
             from record_changes
            where stream_id = ? and idx in (${marks})
            order by idx, ord`,
        )
        .all<RawRow>(space, ...batch)),
    );
  }
  rows.sort((a, b) => a.idx - b.idx || a.ord - b.ord);

  const folder = createRecordFolder();
  for (const row of rows) {
    if (places.has(`${row.idx}\u0000${row.ord}`)) {
      folder.apply(toChangeRow(space, row));
    }
  }

  return folder.finish().filter((folded) => wanted.has(recordKey(folded)));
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

/** Read the bodies of a page's records and state them as lexicon records. */
async function materializePage(
  space: string,
  snapshot: number,
  page: readonly RecordRef [],
): Promise<SpaceRecord[]> {
  const byKey = new Map<string, FoldedRecord>();
  // A lone `create` is the record; a lone patch is not, and one entry-patched
  // kind (the federation grants) is only ever written as a patch.
  for (const folded of await singleChangeRecords(
    space,
    page.filter((ref) => ref.ops === 1 && ref.lastOp === "create"),
  )) {
    byKey.set(recordKey(folded), folded);
  }
  const edited = page.filter(
    (ref) => ref.ops !== 1 || ref.lastOp !== "create",
  );
  if (edited.length > 0) {
    for (const folded of await replayedRecords(space, edited)) {
      byKey.set(recordKey(folded), folded);
    }
  }

  return page.map((ref) => {
    const folded = byKey.get(recordKey(ref));
    if (folded === undefined) {
      throw new Error(
        `record ${ref.collection}/${ref.rkey} is in the fold but could not be replayed`,
      );
    }
    return toSpaceRecord(folded);
  });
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
 * Only the page's records are read back and turned into lexicon shape.
 */
export async function pageRecords(
  set: SpaceRecordSet,
  opts: RecordPageOptions,
): Promise<{ records: SpaceRecord[]; cursor?: RecordCursor }> {
  const matching: RecordRef[] = [];
  for (const ref of set.refs) {
    if (opts.repo !== undefined && ref.repo !== opts.repo) continue;
    if (opts.collection !== undefined && ref.collection !== opts.collection) {
      continue;
    }
    if (opts.cursor !== undefined && !isAfterCursor(ref, opts.cursor)) {
      continue;
    }
    matching.push(ref);
    // One past the limit is all it takes to know a cursor is owed.
    if (matching.length > opts.limit) break;
  }

  const page = matching.slice(0, opts.limit);
  const records = await materializePage(set.space, set.snapshot, page);
  const last = page[page.length - 1];
  if (last === undefined || matching.length <= opts.limit) {
    return { records };
  }

  return {
    records,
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
