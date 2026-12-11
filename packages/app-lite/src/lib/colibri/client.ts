/**
 * The browser's Colibri client.
 *
 * Calls go to the user's own PDS with `atproto-proxy` naming the Colibri
 * AppView. The PDS verifies the session, mints a service-auth JWT for the
 * AppView, and forwards the call — so the user's credentials never leave their
 * PDS and the AppView sees the caller's own authority. That is the same shape
 * every Colibri client uses; there is no Colibri OAuth client to register.
 *
 * The proxy target is a DID plus the service id its DID document declares
 * (`#colibri_appview`).
 */

import type { Agent } from "@atproto/api";
import { CONFIG } from "$lib/config";
import { COLIBRI_APPVIEW_SERVICE } from "$lib/scopes";
import { isRecord } from "$lib/json";
import { COLIBRI_LEXICONS } from "./lexicons";

/** The community permission that may create structure and manage bridges. */
export const COMMUNITY_MANAGE = "community.manage";

export interface ColibriCommunityView {
  readonly did: string;
  readonly handle: string;
  readonly name: string;
  readonly description?: string;
  readonly memberCount?: number;
  readonly viewer?: {
    readonly isMember?: boolean;
    readonly isOwner?: boolean;
    readonly permissions?: readonly string[];
  };
}

export interface ColibriChannelView {
  readonly space: string;
  readonly type: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
}

export interface ColibriCategoryView {
  readonly rkey: string;
  readonly name: string;
  readonly channels: readonly ColibriChannelView[];
}

export interface ColibriRegistrationView {
  readonly id: string;
  readonly community?: string;
  readonly bridge: string;
  readonly platform: string;
  readonly remoteSpace?: string;
  readonly channels: readonly string[];
  readonly enabled: boolean;
}

export interface ColibriThreadView {
  readonly space: string;
  readonly channel: string;
  readonly name: string;
}


function communityOf(value: unknown): ColibriCommunityView | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.did !== "string" || typeof value.name !== "string") return undefined;
  const viewer = isRecord(value.viewer) ? value.viewer : undefined;
  return {
    did: value.did,
    handle: typeof value.handle === "string" ? value.handle : value.did,
    name: value.name,
    ...(typeof value.description === "string"
      ? { description: value.description }
      : {}),
    ...(typeof value.memberCount === "number"
      ? { memberCount: value.memberCount }
      : {}),
    ...(viewer === undefined
      ? {}
      : {
          viewer: {
            ...(typeof viewer.isMember === "boolean"
              ? { isMember: viewer.isMember }
              : {}),
            ...(typeof viewer.isOwner === "boolean"
              ? { isOwner: viewer.isOwner }
              : {}),
            ...(Array.isArray(viewer.permissions)
              ? {
                  permissions: viewer.permissions.filter(
                    (entry): entry is string => typeof entry === "string",
                  ),
                }
              : {}),
          },
        }),
  };
}

function channelOf(value: unknown): ColibriChannelView | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.space !== "string" || typeof value.name !== "string") {
    return undefined;
  }
  return {
    space: value.space,
    type: typeof value.type === "string" ? value.type : "",
    name: value.name,
    ...(typeof value.description === "string"
      ? { description: value.description }
      : {}),
    ...(typeof value.category === "string" ? { category: value.category } : {}),
  };
}

function categoryOf(value: unknown): ColibriCategoryView | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.name !== "string") return undefined;
  const rkey =
    typeof value.rkey === "string"
      ? value.rkey
      : typeof value.uri === "string"
        ? value.uri.split("/").pop()
        : undefined;
  if (rkey === undefined) return undefined;
  return {
    rkey,
    name: value.name,
    channels: Array.isArray(value.channels)
      ? value.channels.flatMap((channel) => {
          const parsed = channelOf(channel);
          return parsed === undefined ? [] : [parsed];
        })
      : [],
  };
}

function registrationOf(value: unknown): ColibriRegistrationView | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "string") return undefined;
  return {
    id: value.id,
    ...(typeof value.community === "string"
      ? { community: value.community }
      : {}),
    bridge: typeof value.bridge === "string" ? value.bridge : "",
    platform: typeof value.platform === "string" ? value.platform : "",
    ...(typeof value.remoteSpace === "string"
      ? { remoteSpace: value.remoteSpace }
      : {}),
    channels: Array.isArray(value.channels)
      ? value.channels.filter((entry): entry is string => typeof entry === "string")
      : [],
    enabled: value.enabled === true,
  };
}

function threadOf(value: unknown): ColibriThreadView | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.space !== "string" || typeof value.name !== "string") {
    return undefined;
  }
  return {
    space: value.space,
    channel: typeof value.channel === "string" ? value.channel : "",
    name: value.name,
  };
}

export class ColibriClient {
  readonly #agent: Agent;

  constructor(agent: Agent) {
    const proxied = agent.clone();
    // `configureProxy` types its argument as a known atproto service type;
    // Colibri declares its own, which is exactly what the header carries.
    proxied.configureProxy(
      `${CONFIG.colibriAppviewDid}#${COLIBRI_APPVIEW_SERVICE}` as Parameters<
        Agent["configureProxy"]
      >[0],
    );
    for (const doc of COLIBRI_LEXICONS) {
      proxied.lex.add(
        doc as unknown as Parameters<Agent["lex"]["add"]>[0],
      );
    }
    this.#agent = proxied;
  }

  async listCommunities(): Promise<ColibriCommunityView[]> {
    const response = await this.#agent.call(
      "social.colibri.beta.actor.listCommunities",
    );
    const data = response.data;
    return isRecord(data) && Array.isArray(data.communities)
      ? data.communities.flatMap((community) => {
          const parsed = communityOf(community);
          return parsed === undefined ? [] : [parsed];
        })
      : [];
  }

  async listCategories(community: string): Promise<ColibriCategoryView[]> {
    const response = await this.#agent.call(
      "social.colibri.beta.community.listCategories",
      { community },
    );
    const data = response.data;
    return isRecord(data) && Array.isArray(data.categories)
      ? data.categories.flatMap((category) => {
          const parsed = categoryOf(category);
          return parsed === undefined ? [] : [parsed];
        })
      : [];
  }

  async listChannels(community: string): Promise<ColibriChannelView[]> {
    const response = await this.#agent.call(
      "social.colibri.beta.community.listChannels",
      { community },
    );
    const data = response.data;
    return isRecord(data) && Array.isArray(data.channels)
      ? data.channels.flatMap((channel) => {
          const parsed = channelOf(channel);
          return parsed === undefined ? [] : [parsed];
        })
      : [];
  }

  async createCategory(community: string, name: string): Promise<string> {
    const response = await this.#agent.call(
      "social.colibri.beta.category.create",
      undefined,
      { community, name },
    );
    const data = response.data;
    const category = isRecord(data) ? categoryOf(data.category) : undefined;
    if (category === undefined) {
      throw new Error("Colibri did not return the created category");
    }
    return category.rkey;
  }

  async createChannel(input: {
    community: string;
    /** The category rkey; absent creates an uncategorized channel. */
    category?: string;
    name: string;
    type: string;
    description?: string;
  }): Promise<ColibriChannelView> {
    const response = await this.#agent.call(
      "social.colibri.beta.channel.create",
      undefined,
      {
        community: input.community,
        ...(input.category === undefined ? {} : { category: input.category }),
        name: input.name,
        type: input.type,
        ...(input.description === undefined
          ? {}
          : { description: input.description }),
      },
    );
    const data = response.data;
    const channel = isRecord(data) ? channelOf(data.channel) : undefined;
    if (channel === undefined) {
      throw new Error("Colibri did not return the created channel");
    }
    return channel;
  }

  async createThread(input: {
    community: string;
    channel: string;
    name: string;
  }): Promise<ColibriThreadView> {
    const response = await this.#agent.call(
      "social.colibri.beta.thread.create",
      undefined,
      input,
    );
    const data = response.data;
    const thread = isRecord(data) ? threadOf(data.thread) : undefined;
    if (thread === undefined) {
      throw new Error("Colibri did not return the created thread");
    }
    return thread;
  }

  async redeemPairing(
    community: string,
    code: string,
  ): Promise<ColibriRegistrationView> {
    const response = await this.#agent.call(
      "social.colibri.beta.bridge.redeemPairing",
      undefined,
      { community, code: code.trim() },
    );
    const data = response.data;
    const registration = isRecord(data)
      ? registrationOf(data.registration)
      : undefined;
    if (registration === undefined) {
      throw new Error("Colibri did not return a bridge registration");
    }
    return registration;
  }

  async listRegistrations(
    community: string,
  ): Promise<ColibriRegistrationView[]> {
    const response = await this.#agent.call(
      "social.colibri.beta.bridge.listRegistrations",
      { community },
    );
    const data = response.data;
    return isRecord(data) && Array.isArray(data.registrations)
      ? data.registrations.flatMap((registration) => {
          const parsed = registrationOf(registration);
          return parsed === undefined ? [] : [parsed];
        })
      : [];
  }

  async updateBridge(input: {
    community: string;
    registration: string;
    channels: readonly string[];
    enabled?: boolean;
  }): Promise<ColibriRegistrationView | undefined> {
    const response = await this.#agent.call(
      "social.colibri.beta.bridge.update",
      undefined,
      {
        community: input.community,
        registration: input.registration,
        channels: [...input.channels],
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      },
    );
    const data = response.data;
    return isRecord(data) ? registrationOf(data.registration) : undefined;
  }
}
