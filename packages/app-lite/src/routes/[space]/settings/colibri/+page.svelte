<script lang="ts">
  /**
   * Approving a migration of this space into a Colibri community.
   *
   * The admin does everything here, in their own browser: choose a community
   * they manage, create the matching categories/channels/threads, pair the
   * Roomy bridge, open the channels to it, and start the content import. The
   * only party that sees the admin's credentials is the admin's own PDS, which
   * also mints the short-lived tokens this page uses.
   */
  import { page } from "$app/state";
  import Button from "@roomy/design/components/ui/button/Button.svelte";
  import { toast } from "@foxui/core";
  import { auth, serviceAuthToken } from "$lib/auth.svelte";
  import { COLIBRI_BRIDGE_CONFIGURED, CONFIG } from "$lib/config";

  import { createSpaceMetadataQuery } from "$lib/queries/space-metadata";
  import {
    ColibriClient,
    COMMUNITY_MANAGE,
    type ColibriCommunityView,
    type ColibriRegistrationView,
  } from "$lib/colibri/client";
  import {
    MigrationBridge,
    type BridgeMigrationStatus,
  } from "$lib/colibri/bridge";
  import {
    buildStructurePlan,
    type StructurePlan,
  } from "$lib/colibri/plan";
  import {
    applyStructure,
    loadMapping,
    saveMapping,
    structureKey,
    type StructureMapping,
  } from "$lib/colibri/structure";
  import { loadStructureRecords } from "$lib/colibri/records";

  const spaceId = $derived(page.params.space!);
  const metaQuery = createSpaceMetadataQuery(() => spaceId);
  const meta = $derived(metaQuery.data);
  const isAdmin = $derived(meta?.isAdmin ?? false);

  const bridge = $derived(
    CONFIG.colibriBridgeUrl === null
      ? null
      : new MigrationBridge(CONFIG.colibriBridgeUrl),
  );

  // Test-mode sessions sign in with an app password and hold no OAuth grant;
  // the PDS enforces no scopes for them, so the feature works there too.
  const scopeGranted = $derived(
    auth.hasScope("colibri") || (auth.authenticated && auth.session === null),
  );
  let communities = $state<ColibriCommunityView[]>([]);
  let communitiesError = $state<string | null>(null);
  let communitiesLoading = $state(false);
  let communityDid = $state("");

  let plan = $state<StructurePlan | null>(null);
  let mapping = $state<StructureMapping>({
    categories: {},
    channels: {},
    threads: {},
  });
  let registration = $state<ColibriRegistrationView | null>(null);

  let reading = $state(false);
  let structuring = $state(false);
  let pairing = $state(false);
  let starting = $state(false);
  let migration = $state<BridgeMigrationStatus | null>(null);
  let error = $state<string | null>(null);

  const selectedCommunity = $derived(
    communities.find((community) => community.did === communityDid),
  );
  const managedCommunities = $derived(
    communities.filter(
      (community) =>
        community.viewer?.isOwner === true ||
        (community.viewer?.permissions ?? []).includes(COMMUNITY_MANAGE),
    ),
  );

  const plannedChannels = $derived(
    plan === null
      ? 0
      : plan.categories.reduce((total, category) => total + category.roomIds.length, 0) +
          plan.orphanRoomIds.length,
  );
  const mappedChannels = $derived(Object.keys(mapping.channels).length);
  const mappedThreads = $derived(Object.keys(mapping.threads).length);
  const structureComplete = $derived(
    plan !== null &&
      plannedChannels > 0 &&
      plannedChannels === mappedChannels &&
      plan.threadRoomIds.length === mappedThreads,
  );
  const registrationId = $derived(mapping.registration ?? registration?.id);

  function client(): ColibriClient {
    const agent = auth.agent;
    if (agent === null) throw new Error("Sign in to connect to Colibri.");
    return new ColibriClient(agent);
  }

  function fail(cause: unknown): void {
    const message = cause instanceof Error ? cause.message : String(cause);
    error = message;
    toast.error(message);
  }

  function selectCommunity(did: string): void {
    communityDid = did;
    plan = null;
    registration = null;
    migration = null;
    error = null;
    mapping = did === "" ? { categories: {}, channels: {}, threads: {} } : loadMapping(structureKey(spaceId, did));
  }

  async function loadCommunities(): Promise<void> {
    communitiesLoading = true;
    communitiesError = null;
    try {
      communities = await client().listCommunities();
    } catch (cause) {
      communitiesError =
        cause instanceof Error ? cause.message : "Could not read your Colibri communities.";
    } finally {
      communitiesLoading = false;
    }
  }

  $effect(() => {
    if (!isAdmin || !scopeGranted) return;
    void loadCommunities();
  });

  async function readSpace(): Promise<void> {
    reading = true;
    error = null;
    try {
      const records = await loadStructureRecords(spaceId);
      plan = buildStructurePlan(records);
      if (plan.categories.length === 0 && plan.orphanRoomIds.length === 0) {
        error = "This space has no channels to migrate yet.";
      }
    } catch (cause) {
      fail(cause);
    } finally {
      reading = false;
    }
  }

  async function createStructure(): Promise<void> {
    if (plan === null || communityDid === "") return;
    structuring = true;
    error = null;
    try {
      const key = structureKey(spaceId, communityDid);
      const result = await applyStructure(
        client(),
        communityDid,
        plan,
        loadMapping(key),
      );
      mapping = result.mapping;
      saveMapping(key, mapping);
      toast.success(
        `Structure ready: ${result.created.categories + result.adopted.categories} categories, ` +
          `${result.created.channels + result.adopted.channels} channels, ` +
          `${result.created.threads} threads.`,
      );
    } catch (cause) {
      fail(cause);
    } finally {
      structuring = false;
    }
  }

  async function connectBridge(): Promise<void> {
    if (bridge === null || communityDid === "") return;
    pairing = true;
    error = null;
    try {
      const code = await bridge.pairing(spaceId, meta?.name ?? "Roomy");
      const redeemed = await client().redeemPairing(communityDid, code.code);
      const channels = Object.values(mapping.channels).map(
        (channel) => channel.space,
      );
      const updated = await client().updateBridge({
        community: communityDid,
        registration: redeemed.id,
        channels,
        enabled: true,
      });
      registration = updated ?? redeemed;
      mapping = { ...mapping, registration: redeemed.id };
      saveMapping(structureKey(spaceId, communityDid), mapping);
      toast.success("Bridge paired and channels opened.");
    } catch (cause) {
      fail(cause);
    } finally {
      pairing = false;
    }
  }

  async function startMigration(): Promise<void> {
    if (bridge === null || plan === null || communityDid === "") return;
    const registration = registrationId;
    if (registration === undefined) {
      error = "Pair the bridge before starting the import.";
      return;
    }
    starting = true;
    error = null;
    try {
      const token = await serviceAuthToken(
        CONFIG.appserverDid,
        "space.roomy.admin.getSpaceRecordCounts",
      );
      migration = await bridge.start(
        {
          roomySpace: spaceId,
          colibriCommunity: communityDid,
          registration,
          channels: Object.entries(mapping.channels).map(([room, channel]) => ({
            room,
            space: channel.space,
            type: channel.type,
          })),
          threads: Object.entries(mapping.threads).map(([room, space]) => ({
            room,
            space,
          })),
        },
        token,
      );
      toast.success("Import started. Messages appear in Colibri as they land.");
    } catch (cause) {
      fail(cause);
    } finally {
      starting = false;
    }
  }

  // Poll while the import runs. The effect's cleanup cancels the pending timer,
  // so each observed status schedules exactly one follow-up.
  $effect(() => {
    const running = migration?.state === "running" ? migration.id : undefined;
    if (running === undefined || bridge === null) return;
    const timer = setTimeout(async () => {
      try {
        migration = await bridge.status(running);
      } catch (cause) {
        fail(cause);
      }
    }, 3000);
    return () => clearTimeout(timer);
  });

  function formatCounts(report: Record<string, number> | undefined): string {
    if (report === undefined) return "";
    return Object.entries(report)
      .map(([key, value]) => `${value} ${key}`)
      .join(", ");
  }
</script>

<div class="max-w-2xl">
  {#if metaQuery.isPending}
    <p class="text-sm text-base-400">Loading…</p>
  {:else if metaQuery.isLoadingError}
    <p class="text-sm text-base-500 dark:text-base-400">
      Couldn't load this space's settings right now.
    </p>
  {:else if !isAdmin}
    <div class="flex flex-col items-center gap-4 py-12">
      <p class="text-sm text-base-500 dark:text-base-400">
        Only an admin of this space can migrate it.
      </p>
    </div>
  {:else if !scopeGranted}
    <div class="flex flex-col gap-2 rounded-xl border border-base-200 dark:border-base-800 p-4">
      <p class="text-sm font-semibold text-base-900 dark:text-base-50">
        Connecting to Colibri needs permission
      </p>
      <p class="text-sm text-base-600 dark:text-base-300">
        Roomy will create the channels for this space in Colibri as you, and
        connect a bridge. That needs the Colibri endpoints granted to this
        session.
      </p>
      <p class="text-sm text-base-500 dark:text-base-400">
        This deployment cannot request that permission yet: the Colibri
        endpoints are declared in the sign-in metadata but not yet registered
        on the session service, so no session can hold them.
      </p>
    </div>
  {:else}
    <div class="flex flex-col gap-6">
      {#if error}
        <p class="text-sm text-red-600">{error}</p>
      {/if}

      <!-- 1. Community -->
      <section class="rounded-xl border border-base-200 dark:border-base-800 p-4">
        <h2 class="text-sm font-semibold text-base-900 dark:text-base-50">
          1. Colibri community
        </h2>
        <p class="mt-1 text-sm text-base-500 dark:text-base-400">
          The community this space becomes. You must manage it in Colibri.
        </p>
        {#if communitiesLoading}
          <p class="mt-3 text-sm text-base-400">Reading your communities…</p>
        {:else if communitiesError}
          <p class="mt-3 text-sm text-red-600">{communitiesError}</p>
        {:else if managedCommunities.length === 0}
          <p class="mt-3 text-sm text-base-500 dark:text-base-400">
            You don't manage a Colibri community yet. Create one at
            colibri.social first.
          </p>
        {:else}
          <div class="mt-3 flex flex-col gap-2">
            {#each managedCommunities as community (community.did)}
              <label class="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="colibri-community"
                  value={community.did}
                  checked={communityDid === community.did}
                  onchange={() => selectCommunity(community.did)}
                />
                <span class="font-medium text-base-800 dark:text-base-200">
                  {community.name}
                </span>
                <span class="text-base-400">{community.handle}</span>
              </label>
            {/each}
          </div>
        {/if}
      </section>

      <!-- 2. Structure -->
      {#if communityDid !== ""}
        <section class="rounded-xl border border-base-200 dark:border-base-800 p-4">
          <h2 class="text-sm font-semibold text-base-900 dark:text-base-50">
            2. Channels
          </h2>
          <p class="mt-1 text-sm text-base-500 dark:text-base-400">
            Categories, channels and threads are created from this space's
            sidebar{selectedCommunity ? ` in ${selectedCommunity.name}` : ""}.
            Running it again adopts what already exists.
          </p>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onclick={readSpace} disabled={reading}>
              {reading ? "Reading…" : plan === null ? "Read this space" : "Re-read this space"}
            </Button>
            {#if plan !== null}
              <Button
                variant="primary"
                size="sm"
                onclick={createStructure}
                disabled={structuring || plannedChannels === 0}
              >
                {structuring ? "Creating…" : "Create in Colibri"}
              </Button>
            {/if}
          </div>
          {#if plan !== null}
            <ul class="mt-3 space-y-1 text-sm text-base-600 dark:text-base-300">
              <li>{plan.categories.length} categories, {plannedChannels} channels, {plan.threadRoomIds.length} threads</li>
              <li class="text-base-500 dark:text-base-400">
                {mappedChannels} of {plannedChannels} channels mapped in Colibri;
                {mappedThreads} of {plan.threadRoomIds.length} threads
              </li>
              {#if plan.skippedRoomIds.length > 0}
                <li class="text-base-500 dark:text-base-400">
                  {plan.skippedRoomIds.length} deleted or orphaned rooms are skipped
                </li>
              {/if}
            </ul>
          {/if}
        </section>

        <!-- 3. Bridge -->
        <section class="rounded-xl border border-base-200 dark:border-base-800 p-4">
          <h2 class="text-sm font-semibold text-base-900 dark:text-base-50">
            3. Bridge
          </h2>
          <p class="mt-1 text-sm text-base-500 dark:text-base-400">
            The bridge writes the imported messages as the community, attributed
            to their original authors. Pairing registers it with Colibri.
          </p>
          {#if !COLIBRI_BRIDGE_CONFIGURED}
            <p class="mt-3 text-sm text-base-500 dark:text-base-400">
              No bridge is configured for this deployment, so the import cannot
              be started here. The channel structure above is still created.
            </p>
          {:else if plan === null || !structureComplete}
            <p class="mt-3 text-sm text-base-500 dark:text-base-400">
              Create the channels first.
            </p>
          {:else}
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onclick={connectBridge}
                disabled={pairing}
              >
                {pairing ? "Pairing…" : registrationId ? "Re-pair bridge" : "Pair bridge"}
              </Button>
              {#if registrationId}
                <span class="text-sm text-base-500 dark:text-base-400">
                  Registration {registrationId}: {(registration?.channels ?? Object.values(mapping.channels).map((c) => c.space)).length} channels open
                </span>
              {/if}
            </div>
          {/if}
        </section>

        <!-- 4. Import -->
        <section class="rounded-xl border border-base-200 dark:border-base-800 p-4">
          <h2 class="text-sm font-semibold text-base-900 dark:text-base-50">
            4. Import history
          </h2>
          <p class="mt-1 text-sm text-base-500 dark:text-base-400">
            Reads this space's records and posts them into the channels above,
            with original timestamps, replies, images and author names.
          </p>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              onclick={startMigration}
              disabled={starting || !COLIBRI_BRIDGE_CONFIGURED || !structureComplete || registrationId === undefined || migration?.state === "running"}
            >
              {starting ? "Starting…" : "Start import"}
            </Button>
            {#if migration}
              <span class="text-sm text-base-600 dark:text-base-300">
                {migration.state}{#if migration.state === "done"} — {formatCounts(migration.report)}{/if}{#if migration.state === "error"} — {migration.error}{/if}
              </span>
            {/if}
          </div>
        </section>
      {/if}
    </div>
  {/if}
</div>
