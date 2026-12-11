/**
 * XRPC handler glue for the auth unit (`src/auth/access.ts`).
 *
 * The auth unit returns decisions; this module is the only place where those
 * decisions become HTTP semantics. Handlers import from here, not from
 * `src/auth/`. Keeping the translation in one file means the auth unit can be
 * driven directly by model-based tests without going through XRPC.
 */

import type { DbLike } from "../db/types.ts";
import { type, UserDid, type UserDid as UserDidT } from "@roomy-space/sdk";
import { ADMIN_DIDS } from "../admin.ts";
import {
  type AccessMemo,
  type RoomAccess,
  type SpaceAccess,
  allowsPublicJoin,
  roomAccess,
  spaceAccess,
} from "../auth/access.ts";
import { federatedRoomAccess } from "../auth/federation.ts";
import { openGlobalDb, openSpaceDb, spaceExists } from "../db/db.ts";
import { XrpcError } from "./errors.ts";
import type { AuthCtx } from "./types.ts";

/**
 * Parse the caller's DID from auth context into a UserDid, or return null
 * for anonymous callers. Handlers that support anonymous access should use
 * this instead of calling `UserDid(auth.did)` directly.
 */
export function parseUserDid(auth: AuthCtx): UserDidT | null {
  if (auth.did === null) return null;
  const parsed = UserDid(auth.did);
  if (parsed instanceof type.errors) {
    throw new XrpcError(
      400,
      "InvalidRequest",
      `Caller DID is not a valid UserDid: ${parsed.summary}`,
    );
  }
  return parsed;
}

/**
 * Caller must be a member or admin of the space, and not banned. Returns the
 * full access decision so handlers don't re-query.
 *
 * Pass a per-request `memo` (from `createAccessMemo()`) to share access
 * decisions across all checks in this request — see `access.ts`.
 */
export async function requireSpaceAccess(
  db: DbLike,
  spaceId: string,
  did: string | null,
  memo?: AccessMemo,
): Promise<SpaceAccess> {
  if (did === null) {
    throw new XrpcError(401, "AuthRequired", "Authentication required");
  }
  const access = await spaceAccess(db, spaceId, did, memo);
  if (access.isBanned) {
    throw new XrpcError(403, "Forbidden", "Caller is banned from this space");
  }
  if (!access.isMember && !access.isAdmin) {
    throw new XrpcError(
      403,
      "Forbidden",
      "Caller is neither a member nor an admin of this space",
    );
  }
  return access;
}

/**
 * Caller must have read access to the space (member, admin, OR public space
 * with allowPublicJoin). Unlike requireSpaceAccess, this allows anonymous
 * access to public spaces. Returns the full access decision.
 *
 * Pass a per-request `memo` (from `createAccessMemo()`) to share access
 * decisions across all checks in this request — see `access.ts`.
 */
export async function requireSpaceRead(
  db: DbLike,
  spaceId: string,
  did: string | null,
  memo?: AccessMemo,
): Promise<SpaceAccess> {
  const access = await spaceAccess(db, spaceId, did, memo);
  if (access.isBanned) {
    throw new XrpcError(403, "Forbidden", "Caller is banned from this space");
  }
  if (!access.isMember && !access.isAdmin) {
    // Allow anonymous/member access if the space allows public join.
    if (!(await allowsPublicJoin(db, spaceId, memo))) {
      throw new XrpcError(
        403,
        "Forbidden",
        "Caller is neither a member nor an admin of this space",
      );
    }
  }
  return access;
}

/**
 * Caller may read a space's raw record set (`space.roomy.admin.getSpaceRecords`
 * and `getSpaceRecordCounts`): an appserver operator, or an admin of the space
 * itself.
 *
 * A space's own admin is the party a migration exports for. An operator keeps
 * the record browser working across every space. The space DB is opened only
 * on the space-admin path, so an operator read of a never-materialised space
 * still returns the empty set instead of creating its DB.
 */
export async function requireSpaceAdminOrOperator(
  spaceId: string,
  did: string | null,
  memo?: AccessMemo,
): Promise<void> {
  if (did !== null && ADMIN_DIDS.has(did)) return;
  if (did === null) {
    throw new XrpcError(401, "AuthRequired", "Authentication required");
  }
  if (!(await spaceExists(spaceId))) {
    throw new XrpcError(404, "NotFound", "Space not found");
  }
  const access = await spaceAccess(openSpaceDb(spaceId), spaceId, did, memo);
  if (!access.isAdmin) {
    throw new XrpcError(403, "Forbidden", "Caller is not an admin of this space");
  }
}

/**
 * Caller must have read access to the room. 404 if the room doesn't exist,
 * 403 otherwise. Returns the full access decision.
 *
 * Pass a per-request `memo` (from `createAccessMemo()`) to share access
 * decisions across all checks in this request — see `access.ts`.
 */
export async function requireRoomRead(
  db: DbLike,
  roomId: string,
  did: string | null,
  memo?: AccessMemo,
): Promise<RoomAccess> {
  const access = await roomAccess(db, roomId, did, memo);
  if (!access.exists) {
    throw new XrpcError(404, "NotFound", `Room not found: ${roomId}`);
  }
  if (access.isBanned) {
    throw new XrpcError(403, "Forbidden", "Caller is banned from this space");
  }
  if (access.canRead) return access;

  // Federation fallback: the caller may not be a member of this
  // space but may have federated read access via another space they belong
  // to. Only consulted when native access denies.
  if (did !== null) {
    const fed = await federatedRoomAccess(db, openGlobalDb(), roomId, did, {
      spaceDbResolver: openSpaceDb,
    });
    if (fed && fed.canRead) {
      return {
        ...access,
        canRead: true,
        canWrite: fed.canWrite,
        // The receiving space (B) whose members read this room through the
        // federation — callers use it to target invalidation at B's sidebar.
        federatedHomeSpaceId: fed.homeSpaceDid,
      };
    }
  }
  throw new XrpcError(
    403,
    "Forbidden",
    "Caller has no read access to this room",
  );
}

/**
 * Caller must have write access to the room. 404 if the room doesn't exist,
 * 403 if banned or no write permission. Returns the full access decision.
 *
 * Pass a per-request `memo` (from `createAccessMemo()`) to share access
 * decisions across all checks in this request — see `access.ts`.
 */
export async function requireRoomWrite(
  db: DbLike,
  roomId: string,
  did: string | null,
  memo?: AccessMemo,
): Promise<RoomAccess> {
  const access = await roomAccess(db, roomId, did, memo);
  if (!access.exists) {
    throw new XrpcError(404, "NotFound", `Room not found: ${roomId}`);
  }
  if (access.isBanned) {
    throw new XrpcError(403, "Forbidden", "Caller is banned from this space");
  }
  if (access.canWrite) return access;

  // Federation fallback: a member of a federated receiving space
  // may write when both the origin and receiver grants allow it.
  if (did !== null) {
    const fed = await federatedRoomAccess(db, openGlobalDb(), roomId, did, {
      spaceDbResolver: openSpaceDb,
    });
    if (fed && fed.canWrite) {
      return {
        ...access,
        canRead: true,
        canWrite: true,
        federatedHomeSpaceId: fed.homeSpaceDid,
      };
    }
  }
  throw new XrpcError(
    403,
    "Forbidden",
    "Caller does not have write access to this room",
  );
}