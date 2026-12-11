/**
 * XRPC: space.roomy.admin.getSpaceRecords (query, operator or space-admin).
 *
 * One page of the records a space's change feed currently describes, in
 * lexicon shape — the read surface for the record browser
 * (`docs/plans/record-migration.md` §4 P3/P4).
 *
 * The feed is folded on read (`queries/spaceRecords.ts`), one batch of changes
 * at a time, and cached per `(space, latest_event)`, so paging a space costs
 * one ordered scan of its `record_changes` partition rather than one per page.
 * Only the page's records are turned into lexicon shape; the rest of the fold
 * stays as the bodies the feed stores. `repo` and `collection` narrow what a
 * page returns, not what is folded: a record re-homed by an edit is still
 * folded from every row that touched it.
 *
 * The cursor is opaque and carries the snapshot the page was folded under, so
 * a continuation sees the same records even after a write has moved the space
 * on. Replay it with the same `repo`/`collection` filters: the position is a
 * `(repo, collection, rkey)` in the filtered sequence.
 *
 * Authorisation: an appserver operator (`APPSERVER_ADMIN_DIDS`) or an admin
 * of the space. A space admin reads their own space's record set, which is
 * what a migration exports.
 */

import { optionalInt, optionalString, requireString } from "../xrpc/params.ts";
import { requireSpaceAdminOrOperator } from "../xrpc/authGuards.ts";
import type { AuthCtx, QueryHandler, QueryParams } from "../xrpc/types.ts";
import {
  decodeRecordCursor,
  encodeRecordCursor,
  loadSpaceRecordSet,
  pageRecords,
  type SpaceRecord,
} from "../queries/spaceRecords.ts";

export interface GetSpaceRecordsResult {
  records: SpaceRecord[];
  /** Present when more records follow; absent on the last page. */
  cursor?: string;
}

export const adminGetSpaceRecordsHandler: QueryHandler<
  QueryParams,
  GetSpaceRecordsResult
> = async (params: QueryParams, auth: AuthCtx) => {
  const space = requireString(params, "space");
  await requireSpaceAdminOrOperator(space, auth.did);

  const repo = optionalString(params, "repo");
  const collection = optionalString(params, "collection");
  const limit = optionalInt(params, "limit", {
    min: 1,
    max: 1000,
    default: 100,
  });
  const rawCursor = optionalString(params, "cursor");
  const cursor =
    rawCursor === undefined ? undefined : decodeRecordCursor(rawCursor);

  const set = await loadSpaceRecordSet(space, cursor?.snapshot);
  const { records, cursor: next } = await pageRecords(set, {
    repo,
    collection,
    cursor,
    limit,
  });

  return next === undefined
    ? { records }
    : { records, cursor: encodeRecordCursor(next) };
};
