/**
 * Appserver factory — constructs a fully wired Bun.serve appserver instance
 * from options, decoupled from the process env and the boot path in
 * `index.ts`.
 *
 * Why: `index.ts` reads env and calls `Bun.serve()` at module top-level, so
 * importing it starts the server and hits the network. Extracting the
 * construction here lets tests spin up a clean appserver on an ephemeral port
 * with a test auth verifier, a temp DB, and backfill disabled — then `close()`
 * it — without spawning a process.
 *
 * The boot path (`index.ts`) calls `createAppserver` with env-derived
 * options and then starts backfill; tests call it with `backfillMode:
 * "disabled"` and a `testAuthVerifier`.
 */

import type { Server } from "bun";
import { XrpcRouter, type AuthVerifier, type SyncHandler, type WsData } from "./xrpc/index.ts";
import { selectAuthVerifier } from "./xrpc/auth.ts";
import { appserverSigningKeyMultibase } from "./auth/serviceAuth.ts";
import { Router as InvalidationRouter } from "./invalidation/index.ts";
import { startEmbedSweeper, stopEmbedSweeper, embedSweeperStats } from "./embed/sweeper.ts";
import { countPendingLinks } from "./embed/enricher.ts";
import { openDb, openGlobalDb, openReadStateDb, openSpaceDb, openSpaceDbForEntity, closeDb, poolStats } from "./db/db.ts";
import { DB_STATEMENT_METRIC, DB_WAIT_METRIC } from "./db/asyncDatabase.ts";
import { StreamManager, setStreamManager, _resetStreamManager } from "./streams/StreamManager.ts";
import { ACTIVE_WINDOW_MS, purgeStaleThreadActivity, purgeStaleThreadBackfill } from "./queries/userActiveThreads.ts";
import { warmBlockSet } from "./queries/userBlocks.ts";
import { getConnectionTicketHandler } from "./handlers/space.roomy.auth.getConnectionTicket.ts";
import { getLoginScopeHandler } from "./handlers/space.roomy.auth.getLoginScope.ts";
import { recordScopeGrantHandler } from "./handlers/space.roomy.auth.recordScopeGrant.ts";
import { getScopeSettingsHandler } from "./handlers/space.roomy.auth.getScopeSettings.ts";
import { setScopeSettingsHandler } from "./handlers/space.roomy.auth.setScopeSettings.ts";
import { createSyncSubscribeHandler } from "./handlers/space.roomy.sync.subscribe.ts";
import { connectSpaceHandler } from "./handlers/space.roomy.admin.connectSpace.ts";
import { getEventsHandler } from "./handlers/space.roomy.sync.getEvents.ts";
import { materializeSpaceHandler } from "./handlers/space.roomy.admin.materializeSpace.ts";
import { getFlagsHandler } from "./handlers/space.roomy.getFlags.ts";
import { adminGetFlagsHandler } from "./handlers/space.roomy.admin.getFlags.ts";
import { adminSetFlagHandler } from "./handlers/space.roomy.admin.setFlag.ts";
import { adminClearFlagHandler } from "./handlers/space.roomy.admin.clearFlag.ts";
import { adminGetSubscriptionsHandler } from "./handlers/space.roomy.admin.push.getSubscriptions.ts";
import { adminGetPushStatsHandler } from "./handlers/space.roomy.admin.push.getStats.ts";
import { adminGetDashboardStatsHandler } from "./handlers/space.roomy.admin.getDashboardStats.ts";
import { adminListSpacesHandler } from "./handlers/space.roomy.admin.listSpaces.ts";
import { adminTestSendHandler } from "./handlers/space.roomy.admin.push.testSend.ts";
import { adminResetSearchBackfillHandler } from "./handlers/space.roomy.admin.resetSearchBackfill.ts";
import { adminRunSearchBackfillHandler } from "./handlers/space.roomy.admin.runSearchBackfill.ts";
import { adminReindexSpaceHandler } from "./handlers/space.roomy.admin.reindexSpace.ts";
import { getSpacesHandler } from "./handlers/space.roomy.space.getSpaces.ts";
import { getMembersHandler } from "./handlers/space.roomy.space.getMembers.ts";
import { getMetadataHandler } from "./handlers/space.roomy.space.getMetadata.ts";
import { getSpaceSummaryHandler } from "./handlers/space.roomy.space.getSpaceSummary.ts";
import { getSpaceThreadsHandler } from "./handlers/space.roomy.space.getThreads.ts";
import { getSpaceLinksHandler } from "./handlers/space.roomy.space.getLinks.ts";
import { getRolesHandler } from "./handlers/space.roomy.space.getRoles.ts";
import { getInvitesHandler } from "./handlers/space.roomy.space.getInvites.ts";
import { getFederationRequestsHandler } from "./handlers/space.roomy.federation.getRequests.ts";
import { getFederationIncomingHandler } from "./handlers/space.roomy.federation.getIncoming.ts";
import { getFederationOutgoingHandler } from "./handlers/space.roomy.federation.getOutgoing.ts";
import { getFederationGrantsHandler } from "./handlers/space.roomy.federation.getGrants.ts";
import { getRoomMetadataHandler } from "./handlers/space.roomy.room.getMetadata.ts";
import { getRoomSummaryHandler } from "./handlers/space.roomy.room.getRoomSummary.ts";
import { getRoomThreadsHandler } from "./handlers/space.roomy.room.getThreads.ts";
import { getRoomLinksHandler } from "./handlers/space.roomy.room.getLinks.ts";
import { getMessagesHandler } from "./handlers/space.roomy.room.getMessages.ts";
import { getMessageHandler } from "./handlers/space.roomy.message.getMessage.ts";
import { getReactionsHandler } from "./handlers/space.roomy.message.getReactions.ts";
import { getProfileHandler } from "./handlers/space.roomy.user.getProfile.ts";
import { getMembershipStatusHandler } from "./handlers/space.roomy.user.getMembershipStatus.ts";
import { refreshBlocksHandler } from "./handlers/space.roomy.user.refreshBlocks.ts";
import { getMentionsHandler } from "./handlers/space.roomy.mention.getMentions.ts";
import { searchMessagesHandler } from "./handlers/space.roomy.search.messages.ts";
import { searchRoomsHandler } from "./handlers/space.roomy.search.rooms.ts";
import { getLinkMetadataHandler } from "./handlers/space.roomy.embed.getLinkMetadata.ts";
import { updateSeenHandler } from "./handlers/space.roomy.room.updateSeen.ts";
import { sendEventsHandler } from "./handlers/space.roomy.space.sendEvents.ts";
import { createSpaceHandler } from "./handlers/space.roomy.space.createSpace.ts";
import { joinSpaceHandler } from "./handlers/space.roomy.space.joinSpace.ts";
import { leaveSpaceHandler } from "./handlers/space.roomy.space.leaveSpace.ts";
import { reorderSpacesHandler } from "./handlers/space.roomy.space.reorderSpaces.ts";
import { setHandleHandler } from "./handlers/space.roomy.space.setHandle.ts";
import { updatePolicyHandler } from "./handlers/space.roomy.space.updatePolicy.ts";
import { getActivityFeedHandler } from "./handlers/space.roomy.space.getActivityFeed.ts";
import { getUserAccessHandler } from "./handlers/space.roomy.space.getUserAccess.ts";
import { grantBridgeTokenHandler } from "./handlers/space.roomy.space.grantBridgeToken.ts";
import { revokeBridgeTokenHandler } from "./handlers/space.roomy.space.revokeBridgeToken.ts";
import { getBridgeTokensHandler } from "./handlers/space.roomy.space.getBridgeTokens.ts";
import { createProCheckoutHandler } from "./handlers/space.roomy.pro.createCheckout.ts";
import { adminGetSpaceMembershipHandler } from "./handlers/space.roomy.admin.getSpaceMembership.ts";
import { adminReconcileProMembersHandler } from "./handlers/space.roomy.admin.reconcileProMembers.ts";
import { adminGetSpaceRecordsHandler } from "./handlers/space.roomy.admin.getSpaceRecords.ts";
import { adminGetSpaceRecordCountsHandler } from "./handlers/space.roomy.admin.getSpaceRecordCounts.ts";
import { getVapidPublicKeyHandler } from "./handlers/space.roomy.push.getVapidPublicKey.ts";
import { getPreferencesHandler } from "./handlers/space.roomy.push.getPreferences.ts";
import { registerSubscriptionHandler } from "./handlers/space.roomy.push.registerSubscription.ts";
import { unregisterSubscriptionHandler } from "./handlers/space.roomy.push.unregisterSubscription.ts";
import { pushStreamHandler } from "./handlers/space.roomy.push.stream.ts";
import { setPreferencesHandler } from "./handlers/space.roomy.push.setPreferences.ts";
import { getVoiceTokenHandler } from "./handlers/space.roomy.voice.getToken.ts";
import { getVoiceParticipantsHandler } from "./handlers/space.roomy.voice.getParticipants.ts";
import { getVoiceActiveCallsHandler } from "./handlers/space.roomy.voice.getActiveCalls.ts";
import { voiceJoinHandler } from "./handlers/space.roomy.voice.join.ts";
import { voiceLeaveHandler } from "./handlers/space.roomy.voice.leave.ts";
import { initLiveKit, setLiveKit, type LiveKitConfig } from "./voice/livekit.ts";
import { createLiveKitRoomLister } from "./voice/livekitClient.ts";
import { startVoiceReconciler } from "./voice/reconciler.ts";
import { processLiveKitWebhook } from "./voice/webhook.ts";
import { processTestWebhook } from "./voice/testWebhook.ts";
import { startPushDispatcher, stopPushDispatcher, pushDispatcherStats } from "./push/dispatcher.ts";
import {
  countPendingPushRetries,
  selectParkedSubscriptions,
  type PushSubscriptionRow,
} from "./queries/pushSubscriptions.ts";
import { startSearchIndexer, stopSearchIndexer, searchIndexerStats } from "./search/indexer.ts";
import { startSearchBackfill, stopSearchBackfill, searchBackfillStats } from "./search/backfill.ts";
import { schemas, type UserDid } from "@roomy-space/sdk";
import {
  initHappyView,
  setHappyView,
  getHappyView,
  logHappyViewStartup,
  type HappyViewConfig,
} from "./happyview.ts";
import { initQdrant } from "./qdrant.ts";
import { initPolar } from "./billing/polar.ts";
import {
  runProMembersReconcile,
  PRO_MEMBERS_RECONCILE_INTERVAL_MS,
} from "./billing/proMembersReconcile.ts";
import { getArbiterConfig, type ArbiterConfig } from "./arbiter/config.ts";

import { proxyBlob } from "./blob.ts";
import { log } from "./log.ts";
import { createOgRoutes } from "./og/routes.ts";
import { metrics } from "./metrics.ts";
import { resolveBuildId } from "./telemetry/build.ts";
import { initTracing, shutdownTracing } from "./telemetry/tracing.ts";
import {
  CACHEABLE_NSIDS,
  createQueryCacheFromEnv,
  attachCacheEvictionListener,
  type QueryCache,
} from "./cache/index.ts";

// ─── Options ──────────────────────────────────────────────────────────────


export interface AppserverOptions {
  /** Auth verifier. Defaults to `selectAuthVerifier()` (env-driven). */
  authVerifier?: AuthVerifier;
  /** Port to listen on. Defaults to `process.env.PORT` or 8080. */
  port?: number;
  /** Appserver DID (for JWT audience + did.json). Defaults to env or production. */
  ownDid?: string;
  /** Public origin (service endpoint in did.json). Defaults to env or production. */
  serviceEndpoint?: string;
  /** CORS origin header. Defaults to `process.env.CORS_ORIGIN` or `"*"`. */
  corsOrigin?: string;
  /** Materialisation DB path. Defaults to `dbPath("roomy-events.sqlite")` (under `DATA_DIR`). */
  dbPath?: string;
  /** Read-state DB path. Defaults to `dbPath("roomy-readstate.sqlite")` (under `DATA_DIR`). */
  readStateDbPath?: string;
  /** Suppress the per-request log.info lines. Tests set this to quiet output. */
  quiet?: boolean;
  /** Disable the background embed enrichment sweeper. Useful for tests that don't exercise embeds. */
  disableEmbedSweeper?: boolean;
  /** Disable ALL background worker loops: the embed enrichment sweeper, the
   *  search indexer + backfill sweeper, and the push dispatcher. E2E tests
   *  that exercise request handling directly set this: no detached loop is
   *  running against the test DB, so none can resume mid-teardown (a loop
   *  waking against a closed DB is the #1 CI flake source). Implies
   *  `disableEmbedSweeper`. */
  disableBackgroundWorkers?: boolean;
  /** Disable the query response cache. Tests set this so handler call counts
   *  are deterministic (the cache would skip the handler on the second call).
   *  Also disabled when the `APPSERVER_QUERY_CACHE_ENABLED` env var is `"false"`. */
  disableQueryCache?: boolean;
  /** HappyView profile index service config. When unset, reads from env
   *  (`HAPPYVIEW_ENDPOINT` / `HAPPYVIEW_DID`). When `null`, HappyView is
   *  disabled and profile fetching uses Bluesky only. */
  happyView?: HappyViewConfig | null;
  /** Arbiter server config. When unset, reads from env (`ARBITER_URL` /
   *  `ARBITER_DID`). When `null`, the arbiter is disabled and new spaces are
   *  self-provisioned (legacy did:plc path). */
  arbiter?: ArbiterConfig | null;
  /** LiveKit config. When unset, reads from env (`LIVEKIT_URL` /
   *  `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`). When `null`, voice is
   *  disabled: every voice RPC degrades to empty/null and no reconciler runs. */
  liveKit?: LiveKitConfig | null;
}



// ─── Result handle ────────────────────────────────────────────────────────

export interface AppserverHandle {
  /** The underlying Bun server. */
  server: Server<WsData>;
  /** The port the server is actually listening on. */
  port: number;
  /** The appserver DID. */
  ownDid: string;
  /** The query response cache, or undefined when caching is disabled. Exposed
   *  for stats/metrics and for tests to assert hit/miss behaviour. */
  queryCache: QueryCache | undefined;
  /** Stop the server, close DBs, and reset process-wide singletons. */
  close(): Promise<void>;
}

// ─── Route registration ───────────────────────────────────────────────────

/**
 * Build the XRPC router with all registered procedures/queries/sync.
 * The sync handler is injected so it shares the factory's invalidation
 * router. Extracted so it's reusable and testable without a running server.
 */
export function buildRouter(
  authVerifier: AuthVerifier,
  syncHandler: SyncHandler,
): XrpcRouter {
  return new XrpcRouter(authVerifier)
    .procedure("space.roomy.auth.getConnectionTicket", {
      handler: getConnectionTicketHandler,
      inputSchema: schemas.procedures.getConnectionTicket.Input,
      outputSchema: schemas.procedures.getConnectionTicket.Output,
    })
    // ── Progressive scope expansion (Phase 1) ─────────────────────────────
    // getLoginScope is intentionally unauthenticated: the client calls it
    // before it has a token, to decide which scope to request at login. It
    // carries a tighter per-endpoint rate limit (see ENDPOINT_RATE_LIMITS in
    // xrpc/rateLimit.ts) because it resolves an attacker-chosen handle.
    .query("space.roomy.auth.getLoginScope", {
      handler: getLoginScopeHandler,
      paramsSchema: schemas.queries.getLoginScope.Params,
      outputSchema: schemas.queries.getLoginScope.Response,
    })
    .procedure("space.roomy.auth.recordScopeGrant", {
      handler: recordScopeGrantHandler,
      inputSchema: schemas.procedures.recordScopeGrant.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    // ── Progressive scope expansion (Phase 4): user-editable settings ────
    .query("space.roomy.auth.getScopeSettings", {
      handler: getScopeSettingsHandler,
      paramsSchema: schemas.queries.getScopeSettings.Params,
      outputSchema: schemas.queries.getScopeSettings.Response,
    })
    .procedure("space.roomy.auth.setScopeSettings", {
      handler: setScopeSettingsHandler,
      inputSchema: schemas.procedures.setScopeSettings.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .procedure("space.roomy.room.updateSeen", {
      handler: updateSeenHandler,
      inputSchema: schemas.procedures.updateSeen.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .procedure("space.roomy.space.sendEvents", {
      handler: sendEventsHandler,
      inputSchema: schemas.procedures.sendEvents.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .procedure("space.roomy.space.createSpace", {
      handler: createSpaceHandler,
      inputSchema: schemas.procedures.createSpace.Input,
      outputSchema: schemas.procedures.createSpace.Output,
    })
    .procedure("space.roomy.space.joinSpace", {
      handler: joinSpaceHandler,
      inputSchema: schemas.procedures.joinSpace.Input,
      outputSchema: schemas.procedures.joinSpace.Output,
    })
    .procedure("space.roomy.space.leaveSpace", {
      handler: leaveSpaceHandler,
      inputSchema: schemas.procedures.leaveSpace.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .procedure("space.roomy.space.reorderSpaces", {
      handler: reorderSpacesHandler,
      inputSchema: schemas.procedures.reorderSpaces.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .procedure("space.roomy.space.setHandle", {
      handler: setHandleHandler,
      inputSchema: schemas.procedures.setHandle.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .procedure("space.roomy.space.updatePolicy", {
      handler: updatePolicyHandler,
      inputSchema: schemas.procedures.updatePolicy.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    // Admin routes (connectSpace, materializeSpace) intentionally have no
    // arktype schemas — they're internal/admin endpoints not part of the
    // public XRPC interface spec.
    .query("space.roomy.admin.connectSpace", {
      handler: connectSpaceHandler,
    })
    .query("space.roomy.admin.materializeSpace", {
      handler: materializeSpaceHandler,
    })
    // ── Feature flags ─────────────────────────────────────────────────────
    .query("space.roomy.getFlags", {
      handler: getFlagsHandler,
      paramsSchema: schemas.queries.getFlags.Params,
      outputSchema: schemas.queries.getFlags.Response,
    })
    // Admin flag endpoints (no arktype schemas — internal/admin, matching
    // the connectSpace/materializeSpace convention).
    .query("space.roomy.admin.getFlags", {
      handler: adminGetFlagsHandler,
    })
    .procedure("space.roomy.admin.setFlag", {
      handler: adminSetFlagHandler,
    })
    .procedure("space.roomy.admin.clearFlag", {
      handler: adminClearFlagHandler,
    })
    // Admin push diagnostics (no arktype schemas — internal/admin).
    .query("space.roomy.admin.push.getSubscriptions", {
      handler: adminGetSubscriptionsHandler,
    })
    .query("space.roomy.admin.push.getStats", {
      handler: adminGetPushStatsHandler,
    })
    .procedure("space.roomy.admin.push.testSend", {
      handler: adminTestSendHandler,
    })
    .query("space.roomy.admin.getDashboardStats", {
      handler: adminGetDashboardStatsHandler,
    })
    .procedure("space.roomy.admin.resetSearchBackfill", {
      handler: adminResetSearchBackfillHandler,
    })
    .procedure("space.roomy.admin.runSearchBackfill", {
      handler: adminRunSearchBackfillHandler,
    })
    .procedure("space.roomy.admin.reindexSpace", {
      handler: adminReindexSpaceHandler,
    })
    .query("space.roomy.admin.listSpaces", {
      handler: adminListSpacesHandler,
    })
    .query("space.roomy.admin.getSpaceMembership", {
      handler: adminGetSpaceMembershipHandler,
    })
    .procedure("space.roomy.admin.reconcileProMembers", {
      handler: adminReconcileProMembersHandler,
    })
    // Admin record reads: the space's change feed folded to current records
    // (no arktype schemas — internal/admin, matching the block above).
    .query("space.roomy.admin.getSpaceRecords", {
      handler: adminGetSpaceRecordsHandler,
    })
    .query("space.roomy.admin.getSpaceRecordCounts", {
      handler: adminGetSpaceRecordCountsHandler,
    })
    .query("space.roomy.sync.getEvents", {
      handler: getEventsHandler,
    })
    .query("space.roomy.space.getSpaces", {
      handler: getSpacesHandler,
      paramsSchema: schemas.queries.getSpaces.Params,
      outputSchema: schemas.queries.getSpaces.Response,
    })
    .query("space.roomy.space.getActivityFeed", {
      handler: getActivityFeedHandler,
      paramsSchema: schemas.queries.getActivityFeed.Params,
      outputSchema: schemas.queries.getActivityFeed.Response,
    })
    .query("space.roomy.space.getMembers", {
      handler: getMembersHandler,
      paramsSchema: schemas.queries.getMembers.Params,
      outputSchema: schemas.queries.getMembers.Response,
    })
    .query("space.roomy.space.getMetadata", {
      handler: getMetadataHandler,
      paramsSchema: schemas.queries.getSpaceMetadata.Params,
      outputSchema: schemas.queries.getSpaceMetadata.Response,
    })
    .query("space.roomy.space.getSpaceSummary", {
      handler: getSpaceSummaryHandler,
      paramsSchema: schemas.queries.getSpaceSummary.Params,
      outputSchema: schemas.queries.getSpaceSummary.Response,
    })
    .query("space.roomy.space.getThreads", {
      handler: getSpaceThreadsHandler,
      paramsSchema: schemas.queries.getSpaceThreads.Params,
      outputSchema: schemas.queries.getSpaceThreads.Response,
    })
    .query("space.roomy.space.getLinks", {
      handler: getSpaceLinksHandler,
      paramsSchema: schemas.queries.getSpaceLinks.Params,
      outputSchema: schemas.queries.getSpaceLinks.Response,
    })
    .query("space.roomy.space.getRoles", {
      handler: getRolesHandler,
      paramsSchema: schemas.queries.getRoles.Params,
      outputSchema: schemas.queries.getRoles.Response,
    })
    .query("space.roomy.space.getInvites", {
      handler: getInvitesHandler,
      paramsSchema: schemas.queries.getInvites.Params,
      outputSchema: schemas.queries.getInvites.Response,
    })
    .query("space.roomy.space.getUserAccess", {
      handler: getUserAccessHandler,
      paramsSchema: schemas.queries.getUserAccess.Params,
      outputSchema: schemas.queries.getUserAccess.Response,
    })
    .procedure("space.roomy.space.grantBridgeToken", {
      handler: grantBridgeTokenHandler,
      inputSchema: schemas.procedures.grantBridgeToken.Input,
      outputSchema: schemas.procedures.grantBridgeToken.Output,
    })
    .procedure("space.roomy.space.revokeBridgeToken", {
      handler: revokeBridgeTokenHandler,
      inputSchema: schemas.procedures.revokeBridgeToken.Input,
      outputSchema: schemas.procedures.revokeBridgeToken.Output,
    })
    .query("space.roomy.space.getBridgeTokens", {
      handler: getBridgeTokensHandler,
      paramsSchema: schemas.queries.getBridgeTokens.Params,
      outputSchema: schemas.queries.getBridgeTokens.Response,
    })
    .procedure("space.roomy.pro.createCheckout", {
      handler: createProCheckoutHandler,
      inputSchema: schemas.procedures.createProCheckout.Input,
      outputSchema: schemas.procedures.createProCheckout.Output,
    })
    .query("space.roomy.federation.getRequests", {
      handler: getFederationRequestsHandler,
      paramsSchema: schemas.queries.getFederationRequests.Params,
      outputSchema: schemas.queries.getFederationRequests.Response,
    })
    .query("space.roomy.federation.getIncoming", {
      handler: getFederationIncomingHandler,
      paramsSchema: schemas.queries.getFederationIncoming.Params,
      outputSchema: schemas.queries.getFederationIncoming.Response,
    })
    .query("space.roomy.federation.getOutgoing", {
      handler: getFederationOutgoingHandler,
      paramsSchema: schemas.queries.getFederationOutgoing.Params,
      outputSchema: schemas.queries.getFederationOutgoing.Response,
    })
    .query("space.roomy.federation.getGrants", {
      handler: getFederationGrantsHandler,
      paramsSchema: schemas.queries.getFederationGrants.Params,
      outputSchema: schemas.queries.getFederationGrants.Response,
    })
    .query("space.roomy.room.getMetadata", {
      handler: getRoomMetadataHandler,
      paramsSchema: schemas.queries.getRoomMetadata.Params,
      outputSchema: schemas.queries.getRoomMetadata.Response,
    })
    .query("space.roomy.room.getRoomSummary", {
      handler: getRoomSummaryHandler,
      paramsSchema: schemas.queries.getRoomSummary.Params,
      outputSchema: schemas.queries.getRoomSummary.Response,
    })
    .query("space.roomy.room.getThreads", {
      handler: getRoomThreadsHandler,
      paramsSchema: schemas.queries.getRoomThreads.Params,
      outputSchema: schemas.queries.getRoomThreads.Response,
    })
    .query("space.roomy.room.getLinks", {
      handler: getRoomLinksHandler,
      paramsSchema: schemas.queries.getRoomLinks.Params,
      outputSchema: schemas.queries.getRoomLinks.Response,
    })
    .query("space.roomy.room.getMessages", {
      handler: getMessagesHandler,
      paramsSchema: schemas.queries.getMessages.Params,
      outputSchema: schemas.queries.getMessages.Response,
    })
    .query("space.roomy.message.getMessage", {
      handler: getMessageHandler,
      paramsSchema: schemas.queries.getMessage.Params,
      outputSchema: schemas.queries.getMessage.Response,
    })
    .query("space.roomy.message.getReactions", {
      handler: getReactionsHandler,
    })
    .query("space.roomy.user.getProfile", {
      handler: getProfileHandler,
      paramsSchema: schemas.queries.getProfile.Params,
      outputSchema: schemas.queries.getProfile.Response,
    })
    .query("space.roomy.user.getMembershipStatus", {
      handler: getMembershipStatusHandler,
      paramsSchema: schemas.queries.getMembershipStatus.Params,
      outputSchema: schemas.queries.getMembershipStatus.Response,
    })
    .procedure("space.roomy.user.refreshBlocks", {
      handler: refreshBlocksHandler,
      inputSchema: schemas.procedures.refreshBlocks.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .query("space.roomy.mention.getMentions", {
      handler: getMentionsHandler,
      paramsSchema: schemas.queries.getMentions.Params,
      outputSchema: schemas.queries.getMentions.Response,
    })
    .query("space.roomy.search.messages", {
      handler: searchMessagesHandler,
      paramsSchema: schemas.queries.searchMessages.Params,
      outputSchema: schemas.queries.searchMessages.Response,
    })
    .query("space.roomy.search.rooms", {
      handler: searchRoomsHandler,
      paramsSchema: schemas.queries.searchRooms.Params,
      outputSchema: schemas.queries.searchRooms.Response,
    })
    .query("space.roomy.embed.getLinkMetadata", {
      handler: getLinkMetadataHandler,
      paramsSchema: schemas.queries.getLinkMetadata.Params,
      outputSchema: schemas.queries.getLinkMetadata.Response,
    })
    // ── Web push ──────────────────────────────────────────────────────────
    .query("space.roomy.push.getVapidPublicKey", {
      handler: getVapidPublicKeyHandler,
      paramsSchema: schemas.queries.getVapidPublicKey.Params,
      outputSchema: schemas.queries.getVapidPublicKey.Response,
    })
    .query("space.roomy.push.getPreferences", {
      handler: getPreferencesHandler,
      paramsSchema: schemas.queries.getPreferences.Params,
      outputSchema: schemas.queries.getPreferences.Response,
    })
    .procedure("space.roomy.push.registerSubscription", {
      handler: registerSubscriptionHandler,
      inputSchema: schemas.procedures.registerPushSubscription.Input,
    })
    .stream("space.roomy.push.stream", {
      handler: pushStreamHandler,
    })
    .procedure("space.roomy.push.unregisterSubscription", {
      handler: unregisterSubscriptionHandler,
      inputSchema: schemas.procedures.unregisterPushSubscription.Input,
    })
    .procedure("space.roomy.push.setPreferences", {
      handler: setPreferencesHandler,
      inputSchema: schemas.procedures.setPreferences.Input,
    })
    // ── Voice ─────────────────────────────────────────────────────────────
    .query("space.roomy.voice.getToken", {
      handler: getVoiceTokenHandler,
      paramsSchema: schemas.queries.getVoiceToken.Params,
      outputSchema: schemas.queries.getVoiceToken.Response,
    })
    .query("space.roomy.voice.getParticipants", {
      handler: getVoiceParticipantsHandler,
      paramsSchema: schemas.queries.getVoiceParticipants.Params,
      outputSchema: schemas.queries.getVoiceParticipants.Response,
    })
    .query("space.roomy.voice.getActiveCalls", {
      handler: getVoiceActiveCallsHandler,
      paramsSchema: schemas.queries.getVoiceActiveCalls.Params,
      outputSchema: schemas.queries.getVoiceActiveCalls.Response,
    })
    .procedure("space.roomy.voice.join", {
      handler: voiceJoinHandler,
      inputSchema: schemas.procedures.voiceJoin.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .procedure("space.roomy.voice.leave", {
      handler: voiceLeaveHandler,
      inputSchema: schemas.procedures.voiceLeave.Input,
      // No outputSchema: void return; short-circuits to 200 with empty body.
    })
    .sync("space.roomy.sync.subscribe", {
      handler: syncHandler,
    });
}

/**
 * Return the list of registered XRPC NSIDs with their route kind.
 * Auto-discovers endpoints from buildRouter — new endpoints are measured
 * automatically by the perf harness.
 */
export function getRegisteredNsids(): { nsid: string; kind: string }[] {
  const router = buildRouter(
    // Dummy auth verifier — we only need the route registry, not actual auth.
    () => Promise.resolve({ did: null }),
    // Dummy sync handler — not used for NSID discovery.
    () => {},
  );
  return router.getRegisteredNsids();
}

// ─── Request metrics ──────────────────────────────────────────────────────

/**
 * Endpoint label value for every request that names no route: scanner probes
 * (`/.env`, `/.git/config`, `/wp-includes/ID3/`), and any other URL the
 * appserver does not serve. One value for all of them, because the label set
 * must be a function of the route table and not of the request.
 */
const OTHER_ENDPOINT = "/other";

/**
 * Label value for a request under `/xrpc/` naming an NSID the router does not
 * have. Distinct from `OTHER_ENDPOINT` so an unknown-NSID probe stays
 * distinguishable from a scan for `/.env`; both are bounded, and neither is
 * spelled `/xrpc/<nsid>`, so nothing that matches a route label picks them up.
 */
const OTHER_XRPC_ENDPOINT = `${OTHER_ENDPOINT}/xrpc`;

/**
 * Routes served outside the XRPC router, each kept as its own label value:
 * every one is a surface an operator reads separately, and the set is fixed
 * in this file. Path-parameterised routes are not listed — they collapse to a
 * prefix (see `metricEndpoint`).
 */
const LITERAL_ENDPOINTS: Readonly<Record<string, true>> = {
  "/metrics": true,
  "/health": true,
  "/health/embed": true,
  "/health/push": true,
  "/health/search": true,
  "/health/cache": true,
  "/health/pool": true,
  "/.well-known/did.json": true,
  "/webhooks/livekit": true,
};

/**
 * How many parked push subscriptions `/health/push` lists. The count beside it
 * is exact; the list is a sample so the route stays a diagnostic rather than a
 * dump of every parked device.
 */
const PUSH_HEALTH_RETRY_SAMPLE = 10;

/**
 * Normalise a request path into the `endpoint` label value.
 *
 * The label must be drawn from a bounded set: a Prometheus label set lives
 * for the life of the process and is re-emitted on every scrape, so a label
 * carrying a caller-chosen string is never reclaimed. `endpoint` is therefore
 * decided by the route table — `nsids` is the router's own registry — and
 * everything that names no route folds to `OTHER_ENDPOINT`, regardless of how
 * many distinct paths arrive. Without that, internet scanners mint one series
 * per path they guess, at ~11 series each (10 histogram buckets + `_count` +
 * the counter), which is the bulk of the stack's series growth.
 *
 * Kept: `/blob` and the test-mode webhooks, whose path parameters select an
 * object rather than a route; the literal routes above; and each registered
 * XRPC NSID, because per-route latency is the point of the metric and the
 * route table bounds that set.
 *
 * Folded to `OTHER_ENDPOINT`: every other path, and to
 * `OTHER_XRPC_ENDPOINT` every `/xrpc/<nsid>` the registry does not have.
 * Neither the registered NSIDs nor the literal routes can be reached from
 * here, so the whole label set is fixed at process start.
 *
 * The access log keeps the full path; per-path attribution lives there.
 */
export function metricEndpoint(
  pathname: string,
  nsids: ReadonlySet<string>,
): string {
  // Everything under /blob is one route: the path parameters select a blob,
  // not a route. Collapsing the whole prefix rather than just the
  // two-segment form leaves no spelling of a blob URL — trailing slash, extra
  // segment, percent-encoded DID — that can mint a label of its own.
  if (pathname === "/blob" || pathname.startsWith("/blob/")) return "/blob";
  // Test-mode webhooks: `/webhooks/test/<route>` → `/webhooks/test`. Bounded
  // either way (the route is one of a fixed set), but folding it keeps every
  // path-parameterised route named by its stable prefix.
  if (pathname.startsWith("/webhooks/test/")) return "/webhooks/test";
  // Open Graph: the card's path names a space and the join page's may name a
  // ref, so each is one route.
  if (pathname.startsWith("/og/space/")) return "/og/space";
  if (pathname === "/og/join" || pathname.startsWith("/og/join/")) return "/og/join";
  // An XRPC nsid is an endpoint when the route table has it. A scanner's
  // `/xrpc/anything` is not: it is refused with a 404 and belongs on the
  // catch-all, not on a label of its own.
  if (pathname.startsWith("/xrpc/")) {
    const nsid = pathname.slice("/xrpc/".length);
    return nsids.has(nsid) ? pathname : OTHER_XRPC_ENDPOINT;
  }
  return LITERAL_ENDPOINTS[pathname] === true ? pathname : OTHER_ENDPOINT;
}

// ─── Factory ──────────────────────────────────────────────────────────────

export async function createAppserver(
  opts: AppserverOptions = {},
): Promise<AppserverHandle> {
  const port = opts.port ?? Number(process.env.PORT ?? 8080);
  const ownDid = opts.ownDid ?? process.env.APPSERVER_DID ?? "did:web:api.roomy.space";
  const serviceEndpoint = opts.serviceEndpoint ?? process.env.APPSERVER_ORIGIN ?? "https://api.roomy.space";
  const corsOrigin = opts.corsOrigin ?? process.env.CORS_ORIGIN ?? "*";
  const quiet = opts.quiet ?? false;
  // Invite-link unfurls: the card image and the page a crawler is given.
  const handleOg = createOgRoutes({ serviceEndpoint });

  // ─── Tracing ────────────────────────────────────────────────────────
  // Install the OTLP tracer provider before any request is served, so every
  // handler span has a live context. No-op unless OTEL_EXPORTER_OTLP_ENDPOINT
  // (or the traces-specific variant) is set — see telemetry/tracing.ts.
  initTracing();

  // ─── HappyView config ───────────────────────────────────────────────
  // Initialize the process-wide singleton. When `opts.happyView` is unset,
  // reads from env (`HAPPYVIEW_ENDPOINT` / `HAPPYVIEW_DID`). When `null`,
  // HappyView is explicitly disabled.
  if (opts.happyView === undefined) initHappyView();
  else setHappyView(opts.happyView);
  logHappyViewStartup(getHappyView());

  // ─── LiveKit config ─────────────────────────────────────────────────
  // Process-wide singleton, like HappyView. Unconfigured is a supported
  // deployment: every voice path degrades to empty/null rather than failing.
  const liveKitConfig =
    opts.liveKit === undefined
      ? initLiveKit()
      : (setLiveKit(opts.liveKit), opts.liveKit);
  if (liveKitConfig) {
    log.info(`[voice] LiveKit configured (${liveKitConfig.url})`);
  }

  // ─── Qdrant config ──────────────────────────────────────────────────
  // Initialize the process-wide singleton from env (`QDRANT_URL` /
  // `QDRANT_API_KEY`). When unset, search is unavailable but the appserver
  // runs fine without it (the indexer queues nothing; the endpoint 503s).
  initQdrant();

  // ─── Polar config ───────────────────────────────────────────────────
  // Initialize the process-wide singleton from env (`POLAR_ACCESS_TOKEN` /
  // `ROOMY_PRO_PRODUCT_ID` / `POLAR_ENDPOINT`). When unset, the bridge-token
  // endpoints reject with 503 (Polar billing is unavailable).
  initPolar();

  // ─── Arbiter config ────────────────────────────────────────────────
  // When `opts.arbiter` is unset, reads from env (`ARBITER_URL` /
  // `ARBITER_DID`). When `null`, the arbiter is disabled and new spaces are
  // self-provisioned (legacy did:plc path).
  const arbiter = opts.arbiter === undefined
    ? getArbiterConfig()
    : opts.arbiter;

  const DID_DOCUMENT = {
    "@context": ["https://www.w3.org/ns/did/v1"],
    id: ownDid,
    verificationMethod: [
      {
        id: `${ownDid}#atproto`,
        type: "Multikey",
        controller: ownDid,
        publicKeyMultibase: await appserverSigningKeyMultibase(),
      },
    ],
    service: [
      {
        id: "#space_roomy_appserver",
        type: "RoomyAppserver",
        serviceEndpoint,
      },
    ],
  };

  // ─── Databases ──────────────────────────────────────────────────────
  // Open as process-wide singletons so handlers' internal `openDb()` calls
  // resolve to the same handle. Tests that want isolation should reset the
  // singletons (closeDb) before calling createAppserver.
  //
  // `opts.dbPath` is honored here (event-log path; `:memory:` also pins the
  // read-state/global/spaces DBs to memory, see `openDb`). Honoring it matters
  // in tests: ignoring the option silently opens the real files under
  // `DATA_DIR`, and closeDb→reopen cycles then race SQLite file locks on shared
  // CI runners (surfacing as `database is locked` 500s).
  const mainDb = openDb(opts.dbPath !== undefined ? { path: opts.dbPath } : {});

  // ─── Periodic maintenance ────────────────────────────────────────────
  // Purge stale user_thread_activity rows, and thread-backfill markers that
  // have outlived the activity window, once per hour.
  const maintenanceTimer = setInterval(async () => {
    const cutoff = Date.now() - ACTIVE_WINDOW_MS;
    const purged = await purgeStaleThreadActivity(openReadStateDb(), cutoff);
    if (purged > 0) {
      log.info(`[maintenance] purged ${purged} stale user_thread_activity rows`);
    }
    await purgeStaleThreadBackfill(openReadStateDb(), cutoff);
  }, 60 * 60 * 1000);
  maintenanceTimer.unref();

  // ─── Periodic metrics snapshot ──────────────────────────────────────
  // Emit a compact pool/cache/embed/search snapshot to Loki every 60s so
  // operators can chart saturation over time in Grafana without a metrics
  // backend. This is what surfaces a worker backlog (e.g. the system-worker
  // N+1) as a visible trend rather than a manual /health/pool curl. The
  // interval is deliberately the same as the Alloy scrape's: this line is the
  // fallback for the series Mimir carries, so sampling it faster than the
  // scrape it stands in for buys no resolution, only Loki ingest.
  const metricsTimer = setInterval(() => {
    // Fire-and-forget: the callback must stay synchronous, and the DB count
    // is the one async part. Failures are swallowed below so a DB hiccup
    // can't turn a metrics snapshot into an unhandled rejection.
    void (async () => {
      const pool = await poolStats();
      const cache = queryCache?.stats ?? { hits: 0, misses: 0, evictions: 0, size: 0, byNsid: {} };
      const embed = embedSweeperStats();
      const search = searchIndexerStats();
      const backfill = searchBackfillStats();
      // Backlog from the DB (same source as /health/embed), plus the
      // in-memory queue under its own key. Logging both makes the
      // "backlog non-empty but sweeper idle" state self-evident.
      const pending = await countPendingLinks(openGlobalDb()).catch(() => -1);
      log.info("[metrics] snapshot", {
        pool: pool
          ? {
              size: pool.size,
              // In-flight per worker, plus how many space connections that
              // worker holds open: the open count × the per-connection page
              // cache is the native-memory term RSS climbs on, and neither is
              // visible from the pending count alone.
              spaceWorkers: pool.spaceWorkers.map((w) => ({
                pending: w.pending,
                openSpaceDbs: w.openSpaceDbs,
              })),
              globalWorker: pool.globalWorker.pending,
              readStateWorker: pool.readStateWorker.pending,
              eventsWorker: pool.eventsWorker.pending,
              cacheKib: pool.cacheKib,
              maxSpaceDbs: pool.maxSpaceDbs,
            }
          : null,
        cache,
        embed: {
          // `pending` is the DB backlog ROW count (same source as
          // /health/embed); the rest is in-memory sweeper state. NOTE
          // `transientBackoff` counts URLs while `pending` counts rows, so do
          // NOT subtract them — read `lastCycle.selectableRows` for how many
          // rows were actually selectable, and `lastStallCause` for why a
          // stalled cycle selected nothing.
          pending,
          inFlight: embed.inFlight ?? 0,
          enrichedOk: embed.enrichedOk ?? 0,
          enrichedDefinitive: embed.enrichedDefinitive ?? 0,
          enrichedTransient: embed.enrichedTransient ?? 0,
          enrichedNull: embed.enrichedNull ?? 0,
          sweepCycles: embed.sweepCycles ?? 0,
          sweepThrottled: embed.sweepThrottled ?? 0,
          dbBackoff: embed.dbBackoffActive ?? false,
          transientBackoff: embed.transientBackoff ?? 0,
          // The parked set's shape: low attempt counts are slow hosts still
          // being retried; `parkedOverCeiling` is the inherited dead set (from
          // a build with no ceiling) counting down as it is settled. Both are
          // needed to read what `backlogStuck` is describing.
          parkedOverCeiling: embed.parkedOverCeiling ?? 0,
          parkedFinalAttempt: embed.parkedFinalAttempt ?? 0,
          parkedAttemptHistogram: embed.parkedAttemptHistogram ?? [],
          backlogStuck: embed.backlogStuck ?? false,
          backlogStuckTransitions: embed.backlogStuckTransitions ?? 0,
          stallBaselineRows: embed.stallBaselineRows ?? 0,
          stallDrainTarget: embed.stallDrainTarget ?? 0,
          lastStallCause: embed.lastStallCause ?? null,
          lastCycle: embed.lastCycle ?? null,
        },
        search: {
          queue: search.queueLength ?? 0,
          backfilled: backfill.backfilled ?? 0,
        },
      });
    })();
  }, 60 * 1000);
  metricsTimer.unref();

  // ─── Invalidation + Sync ─────────────────────────────────────────────
  const invalidationRouter = new InvalidationRouter();
  InvalidationRouter.setInstance(invalidationRouter);

  // ─── StreamManager ────────────────────────────────────────────────────
  // Per-stream signing keys are generated on demand in createStreamDid.
  // No appserver-wide signing key is needed.
  const streamManager = new StreamManager(mainDb, {
    invalidationRouter,
    appserverUrl: serviceEndpoint,
    arbiter,
    ownDid,
  });
  setStreamManager(streamManager);
  // Background worker loops (embed sweeper, search indexer/backfill, push
  // dispatcher). They are all safe to disable in tests: request handling is
  // independent, and a detached loop that resumes against a closed DB is a
  // teardown-race flake source (a loop's poke/backoff timer can fire after
  // closeDb(), turning a "Database is closed" rejection into an unhandled
  // error that fails the whole run).
  const backgroundWorkers = !opts.disableBackgroundWorkers;
  if (backgroundWorkers && !opts.disableEmbedSweeper) {
    // Start the centralized embed enrichment sweeper.
    startEmbedSweeper({ globalDb: openGlobalDb(), invalidationRouter });
  }
  if (backgroundWorkers) {
    // Start the Qdrant message-search indexer (drains the enqueue queue from
    // applyChunkSideEffects) and the boot backfill sweeper (re-indexes
    // messages missing from Qdrant). Both are no-op-safe when Qdrant is not
    // configured.
    startSearchIndexer();
    startSearchBackfill({ globalDb: openGlobalDb() });
  }
  if (backgroundWorkers) {
    // Start the centralized push dispatcher unconditionally. The dispatcher is
    // global infrastructure that processes every live createMessage and
    // computes fan-out. Starting it here means the StreamManager's pokes are
    // always queued and evaluated. No-op-safe when VAPID isn't configured
    // (deliveries just find no subscriptions).
    startPushDispatcher({ db: openReadStateDb() });
  }
  // ─── Roomy Pro members-role reconciliation (periodic sweep) ───────────
  // Every 10 minutes, reconcile the Roomy Space's 'Members' role against
  // Polar's live Pro-subscriber set (add paying subscribers, remove lapsed
  // tracked ones). Unref'd alongside the maintenance/metrics timers. No-op
  // when Polar isn't configured; fail-safe (writes nothing) on a Polar
  // outage. Disabled in tests via `disableBackgroundWorkers`.
  let proMembersTimer: ReturnType<typeof setInterval> | undefined;
  if (backgroundWorkers) {
    proMembersTimer = setInterval(() => {
      runProMembersReconcile().catch((err) => {
        log.error(
          "[pro-members] periodic sweep crashed",
          err instanceof Error ? err : undefined,
        );
      });
    }, PRO_MEMBERS_RECONCILE_INTERVAL_MS);
    proMembersTimer.unref();
  }
  // ─── Voice reconciler ─────────────────────────────────────────────────
  // The webhook path is push-based and lossy, so this loop corrects the
  // projection against LiveKit every 30 s. Leadership is a lease in the
  // global DB, so every replica may tick and one does the listing. Disabled
  // in tests via `disableBackgroundWorkers`; a no-op when LiveKit is
  // unconfigured, since there is nothing to list.
  let stopVoiceReconciler: (() => void) | undefined;
  if (backgroundWorkers) {
    stopVoiceReconciler = startVoiceReconciler({
      lister: createLiveKitRoomLister(),
      openSpaceDb,
      serviceDid: ownDid,
      holder: `${ownDid}#${process.pid}`,
    });
  }

  // ─── XRPC routes ──────────────────────────────────────────────────────
  const authVerifier = opts.authVerifier ?? selectAuthVerifier();
  const syncSubscribeHandler = createSyncSubscribeHandler(
    invalidationRouter,
    streamManager,
    {
      openSpaceDbForEntity,
      openSpaceDb,
      openGlobalDb,
    },
  );
  const router = buildRouter(authVerifier, syncSubscribeHandler);

  // An authenticated request is the appserver's only signal that an account is
  // present, and a block set is refreshed from that signal rather than from
  // other users' reads (see `queries/userBlocks.ts`). The DID is the caller's
  // own, established when the request was verified; the brand is what marks a
  // DID that reached a handler with it.
  router.setOnAuthenticated((did) => warmBlockSet(did as UserDid));

  // The router's route table, as the allowlist the `endpoint` label is drawn
  // from (see metricEndpoint). Read once here: the table is fixed at
  // construction, and resolving membership per request keeps a probing
  // `/xrpc/<anything>` off a label of its own.
  const registeredNsids: ReadonlySet<string> = new Set(
    router.getRegisteredNsids().map((r) => r.nsid),
  );

  // ─── Query response cache ─────────────────────────────────────────────
  // Process-local LRU cache for hot, expensive queries whose responses are
  // fully covered by invalidation signals. Disabled via env kill switch.
  // Registered after InvalidationRouter.setInstance so the eviction listener
  // can subscribe to the singleton.
  const queryCache = opts.disableQueryCache ? undefined : createQueryCacheFromEnv();
  let cacheUnsub: (() => void) | undefined;
  if (queryCache) {
    router.setQueryCache(queryCache, CACHEABLE_NSIDS);
    cacheUnsub = attachCacheEvictionListener(invalidationRouter, queryCache);
  }

  // ─── Server ─────────────────────────────────────────────────────────
  const corsHeaders = {
    "Access-Control-Allow-Origin": corsOrigin,
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Atproto-Proxy, X-Test-Did",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };

  // ─── Request metrics ────────────────────────────────────────────────
  // Per-endpoint request counter + latency histogram. The /metrics endpoint
  // (Prometheus scrape) exposes these so a dashboard can show which XRPC
  // endpoint is slow and how often it's called — the first signal that
  // pinpoints a pool-saturation / N+1 bottleneck.
  const xrpcRequests = metrics.counter(
    "roomy_xrpc_requests_total",
    "Total XRPC/HTTP requests handled, by endpoint, method and status.",
    ["endpoint", "method", "status"],
  );
  const xrpcDuration = metrics.histogram(
    "roomy_xrpc_request_duration_seconds",
    "Request handling latency in seconds, by endpoint and method.",
    ["endpoint", "method"],
  );

  // Live gauges refreshed on each /metrics scrape from the health stats.
  const poolGauge = metrics.gauge("roomy_pool_size", "Number of per-space DB workers in the pool.");
  const poolWorkerPending = metrics.gauge(
    "roomy_pool_worker_pending",
    "In-flight (queued) requests on a pool worker.",
    ["worker"],
  );
  const poolWorkerOpenDbs = metrics.gauge(
    "roomy_db_open_space_dbs",
    "Per-space DB connections held open by a worker's LRU cache.",
    ["worker"],
  );
  const poolDbCacheKib = metrics.gauge(
    "roomy_db_space_cache_kib",
    "Page cache per per-space DB connection, in KiB.",
  );
  const poolDbMaxSpaceDbs = metrics.gauge(
    "roomy_db_max_space_dbs",
    "Open per-space DBs per worker before LRU eviction (the cache's ceiling).",
  );
  // Resident set size of this process. The host bills the container's memory
  // per GB-minute and nothing else in the service reports it, so this series is
  // the only ground truth for the deployed footprint. Read at scrape time: the
  // value is then never staler than the scrape that reads it.
  const processRss = metrics.gauge(
    "roomy_process_rss_bytes",
    "Resident set size of the appserver process in bytes (what the host bills as memory).",
  );
  const cacheHits = metrics.gauge("roomy_cache_hits_total", "Query response cache hits.");
  const cacheMisses = metrics.gauge("roomy_cache_misses_total", "Query response cache misses.");
  const cacheEvictions = metrics.gauge("roomy_cache_evictions_total", "Query response cache evictions.");
  const cacheSize = metrics.gauge("roomy_cache_size", "Query response cache entries.");
  // Per-NSID breakdown. The aggregate hit rate cannot distinguish "the cache
  // is too small" from "one endpoint is evicted on every write" — those are
  // fixed differently, so the split has to be observable.
  const cacheNsidHits = metrics.gauge(
    "roomy_cache_nsid_hits",
    "Query response cache hits, by NSID.",
    ["nsid"],
  );
  const cacheNsidMisses = metrics.gauge(
    "roomy_cache_nsid_misses",
    "Query response cache misses, by NSID.",
    ["nsid"],
  );
  const cacheNsidEvictions = metrics.gauge(
    "roomy_cache_nsid_evictions",
    "Query response cache evictions, by NSID.",
    ["nsid"],
  );
  // `roomy_embed_pending` carries the DB BACKLOG — the count /health/embed
  // reports — by re-reading it in this scrape handler (see below). It must
  // NOT come from `embedSweeperStats().priorityQueue`: that is the in-memory
  // set of freshly-poked URLs, which reads 0 when the backlog is stuck in
  // transient-retry backoff, so a Grafana alert on this gauge could never
  // fire. The in-memory queue keeps its own name below.
  const embedPending = metrics.gauge(
    "roomy_embed_pending",
    "Rows in the global pending_links backlog awaiting enrichment (same value as /health/embed's `pending`).",
  );
  const embedPriorityQueue = metrics.gauge(
    "roomy_embed_priority_queue",
    "Freshly-detected embed URLs waiting in the in-memory priority queue (NOT the DB backlog).",
  );
  const embedInFlight = metrics.gauge("roomy_embed_in_flight", "Embed enrichments currently in flight.");
  // The null outcome is split by CLASS (see the sweeper counters):
  // `definitive` settles the row and removes it from the backlog, `transient`
  // leaves it pending for a retry. Their sum keeps the old series meaningful.
  const embedEnrichedNull = metrics.gauge(
    "roomy_embed_enriched_null",
    "Embed links enriched to null (definitive + transient). Prefer the split series below.",
  );
  const embedDbBackoff = metrics.gauge("roomy_embed_db_backoff", "1 when the embed sweeper is in DB backoff.");
  const embedTransientBackoff = metrics.gauge(
    "roomy_embed_transient_backoff",
    "Embed URLs currently skipped inside a transient-retry backoff window (URL-keyed; NOT row-comparable to roomy_embed_pending).",
  );
  const embedSelectableRows = metrics.gauge(
    "roomy_embed_selectable_rows",
    "Pending_links ROWS selectable by the sweeper's last stalled cycle (rows the URL backoff skip-set did not exclude).",
  );
  // The parked set's shape: `roomy_embed_transient_backoff` is one number for
  // both a queue of slow hosts and a queue of dead ones, so the attempt count
  // is published per bucket. The last two separate the dead set out of it —
  // `final_attempt` is how much of the parked population is a host one failure
  // short of the ceiling, `over_ceiling` is the persisted dead set (from a
  // build with no ceiling) counting down as it is settled.
  const embedParkedAttempts = metrics.gauge(
    "roomy_embed_parked_attempts",
    "Embed URLs parked in a transient-retry backoff window, by consecutive-failure count. Separate slow hosts (low attempts) from dead ones (at the ceiling).",
    ["attempts"],
  );
  const embedParkedFinalAttempt = metrics.gauge(
    "roomy_embed_parked_final_attempt",
    "Embed URLs parked one transient failure short of the attempt ceiling — the dead set as it arrives.",
  );
  const embedParkedOverCeiling = metrics.gauge(
    "roomy_embed_parked_over_ceiling",
    "Embed URLs parked at or past the attempt ceiling (persisted attempts from a build with no ceiling); settled on their next failure.",
  );
  const embedBacklogStuck = metrics.gauge(
    "roomy_embed_backlog_stuck",
    "1 when the embed backlog is non-empty, the sweeper selected nothing, and the empty selection is a fault: rows the backoff set does not account for went unselected. A backlog entirely inside its backoff windows is a retry schedule, and reads 0.",
  );
  const embedBacklogStuckSince = metrics.gauge(
    "roomy_embed_backlog_stuck_since_seconds",
    "Unix timestamp when the embed backlog stall began (0 when not stuck).",
  );
  // The drain measurement: `roomy_embed_pending` sits above
  // `backlog_stuck_baseline - drain_target` while the stall holds, and the
  // stall clears once it falls to that line. A backlog that never reaches it is
  // settling dead links without draining — the stall is real, not a flap.
  const embedBacklogStuckBaseline = metrics.gauge(
    "roomy_embed_backlog_stuck_baseline",
    "Rows in pending_links when the current backlog stall was raised (0 when not stuck).",
  );
  const embedBacklogStuckDrainTarget = metrics.gauge(
    "roomy_embed_backlog_stuck_drain_target",
    "Rows the pending_links backlog must fall by before the current stall clears.",
  );
  const searchQueue = metrics.gauge("roomy_search_indexer_queue", "Search indexer queue length.");
  const searchBackfilled = metrics.gauge("roomy_search_backfilled", "Search backfill progress.");
  const pushQueued = metrics.gauge("roomy_push_queued", "Push dispatcher queued messages.");
  const pushPendingRetries = metrics.gauge(
    "roomy_push_pending_retries",
    "Push subscriptions parked in a delivery backoff (-1 when the DB read failed).",
  );

  const server = Bun.serve({
    port,
    idleTimeout: 255,
    fetch: async (req, server) => {
      try {
        return await handleFetch(req, server);
      } catch (err) {
        // During teardown (tests) the DB workers are terminated while
        // requests are in flight; the rejection is expected and must not
        // surface as an unhandled error (bun exits 1 on those). The server
        // is being stopped anyway.
        if (!quiet) log.info(`${req.method} ${new URL(req.url).pathname} → error during teardown: ${err instanceof Error ? err.message : String(err)}`);
        return new Response("Service shutting down", { status: 503 });
      }
    },
    websocket: router.websocket,
  });

  async function handleFetchInner(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(req.url);

      if (url.pathname === "/.well-known/did.json") {
        return new Response(JSON.stringify(DID_DOCUMENT), {
          headers: { "content-type": "application/json", ...corsHeaders },
        });
      }

      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            status: "ok",
            uptime: process.uptime(),
            did: ownDid,
            port,
            build_id: resolveBuildId(),
          }),
          { headers: { "content-type": "application/json", ...corsHeaders } },
        );
      }
      if (url.pathname === "/health/embed") {
        const stats = embedSweeperStats();
        let pending: number;
        try {
          pending = await countPendingLinks(openGlobalDb());
        } catch {
          pending = -1;
        }
        return new Response(
          JSON.stringify({ ...stats, pending }),
          { headers: { "content-type": "application/json", ...corsHeaders } },
        );
      }
      if (url.pathname === "/health/push") {
        // The counters are in-memory, but the retry state is on the rows: a
        // parked count and a sample of why is what says whether a device is
        // being retried or has been given up on. A DB failure must not take
        // the health route down with it.
        let pendingRetries: number;
        let retrying: PushSubscriptionRow[];
        try {
          const readState = openReadStateDb();
          pendingRetries = await countPendingPushRetries(readState);
          retrying = await selectParkedSubscriptions(readState, PUSH_HEALTH_RETRY_SAMPLE);
        } catch {
          pendingRetries = -1;
          retrying = [];
        }
        return new Response(
          JSON.stringify({
            ...pushDispatcherStats(),
            pendingRetries,
            retrying: retrying.map((sub) => ({
              endpoint: sub.endpoint.slice(0, 60),
              kind: sub.kind,
              attempts: sub.attempts,
              retryAfter: sub.retryAfter,
              lastError: sub.lastError,
            })),
          }),
          { headers: { "content-type": "application/json", ...corsHeaders } },
        );
      }
      if (url.pathname === "/health/search") {
        return new Response(
          JSON.stringify({
            indexer: searchIndexerStats(),
            backfill: searchBackfillStats(),
          }),
          { headers: { "content-type": "application/json", ...corsHeaders } },
        );
      }
      if (url.pathname === "/health/cache") {
        const cacheStats = queryCache?.stats ?? {
          hits: 0,
          misses: 0,
          evictions: 0,
          size: 0,
          byNsid: {},
        };
        return new Response(
          JSON.stringify({
            enabled: queryCache !== undefined,
            ...cacheStats,
          }),
          { headers: { "content-type": "application/json", ...corsHeaders } },
        );
      }
      if (url.pathname === "/health/pool") {
        // Per-worker pool stats: size, in-flight per worker, and open
        // connection / prepared-statement counts against their bounds. Lets an
        // operator see whether load is spreading across the pool and the three
        // shared-DB workers or collapsing onto one — and whether the
        // connection cache is at its ceiling or still climbing.
        //
        // Alongside it, both halves of a DB round-trip: `wait` is enqueue to
        // reply, `statement` is the worker's own execution. Read together they
        // separate a queue build-up from statements that genuinely got slower
        // — a distinction `/metrics` alone leaves to a query author, and one
        // the `[db-slow]` threshold cannot make at all.
        const stats = await poolStats();
        return new Response(
          JSON.stringify({
            ...(stats ? { enabled: true, ...stats } : { enabled: false }),
            dbLatencySeconds: {
              wait: metrics.histogramSeries(DB_WAIT_METRIC),
              statement: metrics.histogramSeries(DB_STATEMENT_METRIC),
            },
          }),
          { headers: { "content-type": "application/json", ...corsHeaders } },
        );
      }

      // ─── LiveKit webhook ──────────────────────────────────────────────
      // HMAC-validated before the body is parsed: a forged payload must never
      // reach the call-fact pipeline. LiveKit retries on 5xx, which is what a
      // failed fact write returns — the write is idempotent, so a retry is
      // safe and a dropped fact is not.
      if (url.pathname === "/webhooks/livekit" && req.method === "POST") {
        const outcome = await processLiveKitWebhook({
          authorization: req.headers.get("authorization"),
          body: Buffer.from(await req.arrayBuffer()),
        });
        return Response.json(
          outcome.status === 200 ? { ok: true } : { error: outcome.error },
          { status: outcome.status, headers: corsHeaders },
        );
      }

      // Test-mode webhook endpoints: the same core handler the real webhook
      // calls, with the HMAC step skipped. Structurally absent unless test
      // mode is on — a production process has no route here at all, so there
      // is nothing to accidentally leave enabled.
      if (
        process.env.APPSERVER_TEST_MODE === "true" &&
        url.pathname.startsWith("/webhooks/test/") &&
        req.method === "POST"
      ) {
        const testOutcome = await processTestWebhook(
          url.pathname.slice("/webhooks/test/".length),
          await req.json().catch(() => null),
        );
        return Response.json(
          testOutcome.status === 200 ? { ok: true } : { error: testOutcome.error },
          { status: testOutcome.status, headers: corsHeaders },
        );
      }

      if (url.pathname === "/metrics") {
        // Prometheus text exposition for the observability stack (Alloy
        // scrapes this and remote-writes to Grafana Cloud Mimir). Pulls the
        // live pool/cache/embed/search/push stats into gauges, then renders
        // the registry (request counters/histograms + DB timeouts are
        // maintained incrementally elsewhere).
        const pool = await poolStats();
        if (pool) {
          poolGauge.set({}, pool.size);
          pool.spaceWorkers.forEach((w, i) => {
            poolWorkerPending.set({ worker: `space-${i}` }, w.pending);
            poolWorkerOpenDbs.set({ worker: `space-${i}` }, w.openSpaceDbs);
          });
          poolWorkerPending.set({ worker: "global" }, pool.globalWorker.pending);
          poolWorkerPending.set({ worker: "readstate" }, pool.readStateWorker.pending);
          poolWorkerPending.set({ worker: "events" }, pool.eventsWorker.pending);
          // The connection cache's own size and ceiling as exported gauges:
          // `roomy_db_open_space_dbs` × `roomy_db_space_cache_kib` is the
          // native-memory term the per-space connection cache contributes.
          poolDbCacheKib.set({}, pool.cacheKib);
          poolDbMaxSpaceDbs.set({}, pool.maxSpaceDbs);
        }
        const cache = queryCache?.stats ?? { hits: 0, misses: 0, evictions: 0, size: 0, byNsid: {} };
        cacheHits.set({}, cache.hits);
        cacheMisses.set({}, cache.misses);
        cacheEvictions.set({}, cache.evictions);
        cacheSize.set({}, cache.size);
        for (const [nsid, s] of Object.entries(cache.byNsid)) {
          cacheNsidHits.set({ nsid }, s.hits);
          cacheNsidMisses.set({ nsid }, s.misses);
          cacheNsidEvictions.set({ nsid }, s.evictions);
        }
        const embed = embedSweeperStats();
        // `roomy_embed_pending` is the DB backlog, not the in-memory priority
        // queue (see the gauge's definition above). Re-read the count on each
        // scrape so the gauge equals /health/embed's `pending` by construction.
        // One indexed `count(*)` per scrape on the global worker, on the same
        // DB/worker the /health/embed route already counts on each request.
        // Measured on a 21,756-row pending_links: well under 1ms.
        try {
          embedPending.set({}, await countPendingLinks(openGlobalDb()));
        } catch {
          // DB unavailable — leave the last value rather than publish a lie.
        }
        embedPriorityQueue.set({}, embed.priorityQueue ?? 0);
        embedInFlight.set({}, embed.inFlight ?? 0);
        embedEnrichedNull.set({}, embed.enrichedNull ?? 0);
        embedDbBackoff.set({}, embed.dbBackoffActive ? 1 : 0);
        embedTransientBackoff.set({}, embed.transientBackoff ?? 0);
        for (const bucket of embed.parkedAttemptHistogram) {
          embedParkedAttempts.set({ attempts: String(bucket.attempts) }, bucket.urls);
        }
        embedParkedFinalAttempt.set({}, embed.parkedFinalAttempt);
        embedParkedOverCeiling.set({}, embed.parkedOverCeiling);
        embedBacklogStuck.set({}, embed.backlogStuck ? 1 : 0);
        embedBacklogStuckSince.set(
          {},
          embed.backlogStuck ? Math.floor(embed.backlogStuckSince / 1000) : 0,
        );
        embedBacklogStuckBaseline.set({}, embed.stallBaselineRows);
        embedBacklogStuckDrainTarget.set({}, embed.stallDrainTarget);
        // Published only while stalled (0 otherwise): a stale non-zero value
        // after recovery would misreport selectable rows for a healthy queue.
        embedSelectableRows.set({}, embed.lastCycle?.selectableRows ?? 0);
        const search = searchIndexerStats();
        searchQueue.set({}, search.queueLength ?? 0);
        const backfill = searchBackfillStats();
        searchBackfilled.set({}, backfill.backfilled ?? 0);
        const push = pushDispatcherStats();
        pushQueued.set({}, push.queueDepth ?? 0);
        // The parked count is a DB read, like `roomy_embed_pending` above:
        // an unavailable DB must not publish a lie, so the gauge is left at its
        // last value and only a successful read updates it.
        try {
          pushPendingRetries.set({}, await countPendingPushRetries(openReadStateDb()));
        } catch {
          // DB unavailable — leave the last value.
        }
        // `rss` is what the host charges for; `heapUsed` moves under the GC and
        // is not the billed figure, so it is not published here.
        processRss.set({}, process.memoryUsage.rss());
        return new Response(metrics.render(), {
          headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", ...corsHeaders },
        });
      }

      const og = await handleOg(req, url);
      if (og !== null) {
        for (const [k, v] of Object.entries(corsHeaders)) {
          og.headers.set(k, v);
        }
        return og;
      }

      const blobMatch = url.pathname.match(/^\/blob\/(.+?)\/(.+)$/);
      if (blobMatch && req.method === "GET") {
        const did = decodeURIComponent(blobMatch[1]!);
        const cid = decodeURIComponent(blobMatch[2]!);
        const res = await proxyBlob(did, cid, req);
        for (const [k, v] of Object.entries(corsHeaders)) {
          res.headers.set(k, v);
        }
        return res;
      }

      const res = await router.fetch(req, server);
      if (res === undefined) {
        return undefined;
      }
      for (const [k, v] of Object.entries(corsHeaders)) {
        res.headers.set(k, v);
      }
      return res;
  }

  // Wrapper that records per-request metrics (counter + latency histogram)
  // and adds a duration field to the access log. The inner function has many
  // early returns (health endpoints, blob proxy, ws upgrade), so measuring
  // here keeps the instrumentation in one place.
  async function handleFetch(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    const start = performance.now();
    const pathname = new URL(req.url).pathname;
    // Label the metrics with the bounded route, not the raw path (see
    // metricEndpoint); the access log keeps the full path.
    const endpoint = metricEndpoint(pathname, registeredNsids);
    try {
      const res = await handleFetchInner(req, server);
      const status = res?.status ?? 0; // 0 = ws upgrade (undefined response)
      const durationMs = performance.now() - start;
      xrpcRequests.inc({ endpoint, method: req.method, status: String(status) });
      xrpcDuration.observe({ endpoint, method: req.method }, durationMs / 1000);
      if (!quiet && res) {
        log.info(`[xrpc] ${req.method} ${pathname} → ${res.status}`, { duration_ms: Math.round(durationMs) });
      }
      return res;
    } catch (err) {
      const durationMs = performance.now() - start;
      xrpcRequests.inc({ endpoint, method: req.method, status: "500" });
      xrpcDuration.observe({ endpoint, method: req.method }, durationMs / 1000);
      throw err;
    }
  }

  if (!quiet) log.info(`Appserver listening on port ${port} (DID: ${ownDid})`);

  return {
    server,
    port: server.port ?? port,
    ownDid,
    queryCache,
    close(): Promise<void> {
      return stopEmbedSweeper()
        .then(() => stopSearchIndexer())
        .then(() => stopSearchBackfill())
        .then(() => stopPushDispatcher())
        .finally(() => {
        // Graceful stop: wait for in-flight requests to complete so their
        // DB awaits resolve (or reject into the fetch guard's catch) before
        // the workers are terminated. A forced stop kills the handlers
        // mid-await, leaving their rejections unhandled (bun exits 1).
        try {
          server.stop();
        } catch (e) {
          log.error("appserver close: server.stop failed", e);
        }
        try {
          clearInterval(maintenanceTimer);
          clearInterval(metricsTimer);
          clearInterval(proMembersTimer);
          closeDb();
        } catch (e) {
          log.error("appserver close: closeDb failed", e);
        }
        try {
          _resetStreamManager();
        } catch (e) {
          log.error("appserver close: _resetStreamManager failed", e);
        }
        // Stop the voice reconciler before the DBs close: a pass in flight
        // would otherwise resume against a closed handle.
        try {
          stopVoiceReconciler?.();
        } catch (e) {
          log.error("appserver close: stopVoiceReconciler failed", e);
        }
        try {
          if (cacheUnsub) cacheUnsub();
          if (queryCache) queryCache.clear();
        } catch (e) {
          log.error("appserver close: query cache cleanup failed", e);
        }
        try {
          InvalidationRouter.resetInstance();
        } catch (e) {
          log.error("appserver close: resetInvalidationRouter failed", e);
        }
      })
      // Flush buffered spans last, after teardown has ended any in-flight
      // request spans, so a redeploy doesn't drop the final batch. No-op
      // when tracing is disabled.
      .then(() => shutdownTracing());
    },
  };
}