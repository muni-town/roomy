import { env as dynamicEnv } from "$env/dynamic/public";

export const CONFIG = {
  appserverDid:
    import.meta.env.VITE_APPSERVER_DID || "did:web:api.roomy.space",
  /**
   * Override the WebSocket origin for the sync connection.
   * When set, bypasses DID document resolution and uses this URL directly.
   * Useful for local development: VITE_APPSERVER_WS_ORIGIN=ws://127.0.0.1:8080
   */
  appserverWsOrigin: import.meta.env.VITE_APPSERVER_WS_ORIGIN || null,
  /**
   * HTTP origin for direct XRPC calls (getMessages, updateSeen, …). In local
   * dev we derive it from the WS-origin override so a single
   * VITE_APPSERVER_WS_ORIGIN points BOTH the sync WebSocket and the XRPC HTTP
   * client at the local appserver. When unset, the HTTP origin is resolved
   * from the appserver DID (i.e. production).
   */
  appserverHttpOrigin:
    (import.meta.env.VITE_APPSERVER_WS_ORIGIN || "")
      .replace(/^ws(s?):\/\//, "http$1://")
      .replace(/\/+$/, "") || null,
  /**
   * The public web deployment of this app — the origin shareable links are
   * rooted at, never the document origin. The desktop app is a Tauri webview
   * served from a custom scheme (`tauri://localhost`), so a shareable link
   * built from `location.origin` inside it is unopenable by its recipient.
   *
   * Two consumers: `share-url.ts` falls back to it when the document is not
   * the web deployment, and it is the `PUBLIC_WEB_ORIGIN` marker that tells a
   * build being served from its own configured origin that it may use
   * `location.origin`. A build with no such marker (the desktop bundle) can
   * therefore never mistake the webview for the public app — a static build
   * serving at `http://localhost:5180` included.
   *
   * The default matches the `https` appLink host declared in
   * `src-tauri/tauri.conf.json`: the desktop app's own statement of which web
   * origin it belongs to.
   */
  publicWebOrigin: import.meta.env.VITE_PUBLIC_WEB_ORIGIN || "https://roomy.space",
  publicWebOriginMarker: dynamicEnv.PUBLIC_WEB_ORIGIN || null,
  port: Number(import.meta.env.VITE_PORT) || 5180,
  /**
   * HappyView instance that custodies the user's ATProto OAuth session. The
   * browser holds only a HappyView DPoP session (access token + shared key);
   * the PDS tokens — including the long-lived refresh token of the
   * confidential client — live server-side at HappyView, encrypted.
   */
  happyviewEndpoint: import.meta.env.VITE_HAPPYVIEW_ENDPOINT || null,
  /** HappyView API client key (`hvc_…`). Public identity + rate-limit bucket;
   *  safe to bundle. The `hvs_…` secret must never reach the browser. */
  happyviewClientKey: import.meta.env.VITE_HAPPYVIEW_CLIENT_KEY || null,
  /**
   * URL of the served OAuth client metadata document (the OAuth client_id).
   * Governs both modes — legacy mode fetches and parses it; HappyView mode
   * passes it through. Required for deployed web builds (baked from
   * OAUTH_HOST by scripts/build-prod.sh); unset in dev → dev loopback
   * client id; Tauri uses the native document unless set. Confidential
   * fields (`jwks_uri`, `token_endpoint_auth_method`) live in the document
   * itself.
   */
  oauthClientId: import.meta.env.VITE_OAUTH_CLIENT_ID || null,
  /**
   * Handle→DID resolver used at sign-in. Defaults to Roomy's resolver
   * (resolver.roomy.chat/xrpc/com.atproto.identity.resolveHandle — the standard
   * atproto NSID; distinct from the Leaf handle endpoint the space-handle
   * settings page verifies), replacing DNS/DoH resolution so no login traffic
   * goes to dns.google.
   */
  handleResolverUrl: import.meta.env.VITE_HANDLE_RESOLVER_URL || null,
  profileSpaceNsid:
    import.meta.env.VITE_STREAM_HANDLE_NSID || "space.roomy.space.handle.dev",
  /** Test-mode app-password credentials (bake into env for headless E2E). */
  testIdentifier: dynamicEnv.PUBLIC_TEST_IDENTIFIER || null,
  testAppPassword: dynamicEnv.PUBLIC_TEST_APP_PASSWORD || null,
  /**
   * PDS to authenticate the test-mode app-password login against. Reuses
   * `PUBLIC_PDS` (the same PDS account creation targets), so a headless E2E
   * run against a self-hosted PDS works without a second setting. Defaults to
   * bsky.social.
   */
  testPds: dynamicEnv.PUBLIC_PDS || "https://bsky.social",
  /**
   * Grafana Faro endpoint for browser telemetry (frontend log collection).
   * Points at an Alloy `faro.receiver` (dev compose: http://127.0.0.1:12345,
   * prod: the deploy/alloy collector). When unset the Faro SDK is never
   * loaded/initialized — dev/build default is disabled.
   */
  faroUrl: dynamicEnv.PUBLIC_FARO_URL || null,
  /**
   * Faro API key sent as `x-api-key` with each telemetry POST. The dev
   * compose `faro.receiver` requires the placeholder "bad_api_key"; prod
   * defaults to no key (FARO_API_KEY unset on the collector). Note: a key
   * baked into a static client bundle is readable by anyone — it only gates
   * random browsers from writing to the collector, it is not a secret.
   */
  faroApiKey: dynamicEnv.PUBLIC_FARO_API_KEY || null,
  /**
   * Salt for the pseudonymised telemetry user id — the `salt:` half of the
   * SHA-256 in `pseudonymiseDid` (`lib/telemetry/scrub.ts`). Must be identical
   * across a deployment's builds, or the same logical user hashes to a new id
   * each deploy and their history splits at the deploy boundary. Unset means no
   * id at all, so every session stays anonymous. Like PUBLIC_FARO_API_KEY this
   * is baked into a static bundle and readable by anyone: it separates one
   * deployment's id space from another, it is not a secret.
   */
  analyticsSalt: dynamicEnv.PUBLIC_ANALYTICS_SALT || null,
  /**
   * DIDs of the Matrix bridges this build can talk to, comma-separated in
   * preference order. The first is the default: every bridge admin request
   * addresses its service-auth token to it.
   */
  matrixBridgeDids: (dynamicEnv.PUBLIC_MATRIX_BRIDGE_DIDS || "")
    .split(",")
    .map((did) => did.trim())
    .filter((did) => did !== ""),
  /**
   * Admin API base URL of the default (first) Matrix bridge, e.g.
   * `https://bridge.roomy.space`. Unset disables the Matrix section of the
   * Integrations page with a configuration message: the client has no way to
   * derive the base URL from a DID on its own.
   */
  matrixBridgeUrl:
    (dynamicEnv.PUBLIC_MATRIX_BRIDGE_URL || "").replace(/\/+$/, "") || null,
  /**
   * Colibri's AppView DID. Calls are proxied through the user's PDS with
   * `atproto-proxy: <did>#colibri_appview`, so only the DID is needed — not
   * the AppView's URL. The default is Colibri's hosted AppView.
   */
  colibriAppviewDid:
    import.meta.env.VITE_COLIBRI_APPVIEW_DID || "did:web:api.colibri.social",
  /**
   * Base URL of the Roomy→Colibri bridge service (packages/colibri-bridge).
   * The migration page asks it for a pairing code and starts the content
   * import. Unset hides those steps: the structure can still be created, but
   * there is no bridge to pair with.
   */
  colibriBridgeUrl:
    (dynamicEnv.PUBLIC_COLIBRI_BRIDGE_URL || "").replace(/\/+$/, "") || null,
};

/** Whether this build can pair with a bridge and start an import. */
export const COLIBRI_BRIDGE_CONFIGURED = CONFIG.colibriBridgeUrl !== null;

/**
 * Whether this build can talk to a Matrix bridge at all: it needs an audience
 * DID to sign admin tokens for and a base URL to send them to. Unset disables
 * the Matrix section of the Integrations page.
 */
export const MATRIX_BRIDGE_CONFIGURED =
  CONFIG.matrixBridgeUrl !== null && CONFIG.matrixBridgeDids.length > 0;

/**
 * Member limit of the free Discord Bridge tier (no Roomy Pro membership).
 * Mirrors the "up to 50 members" tier copy in the design system's
 * PricingTiers and the subscription page. The appserver enforces this as the
 * capacity floor for a space with no live bridge-token grant
 * (FREE_BRIDGE_CAPACITY in space.roomy.admin.getSpaceMembership.ts); the
 * bridge halts free-tier sync at 2x this, 100 members.
 */
export const FREE_BRIDGE_MEMBER_LIMIT = 50;
