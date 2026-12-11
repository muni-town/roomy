/**
 * Creating the Colibri side of a migration from the browser.
 *
 * The admin approves, so the admin's own session writes the structure: one
 * category per sidebar category, one channel per channel room, one thread per
 * thread room. Everything is adopted by name when it already exists, and the
 * source-id → Colibri mapping is kept in local storage, so pressing the button
 * twice cannot duplicate the layout.
 *
 * The mapping is also what the bridge needs to post content into the right
 * channel; the page sends it along with the migration request.
 */

import type { ColibriClient, ColibriChannelView } from "./client.ts";
import {
  CATEGORY_NAME_MAX,
  CHANNEL_NAME_MAX,
  THREAD_NAME_MAX,
  channelTypeOf,
  clipText,
  type StructurePlan,
} from "./plan.ts";

export interface ChannelMapping {
  readonly space: string;
  readonly type: string;
}

export interface StructureMapping {
  /** Source category id → Colibri category record key. */
  readonly categories: Record<string, string>;
  /** Source room id → the Colibri channel it became. */
  readonly channels: Record<string, ChannelMapping>;
  /** Source thread room id → the Colibri thread space. */
  readonly threads: Record<string, string>;
  /** The bridge registration the structure was opened to. */
  readonly registration?: string;
}

export interface StructureResult {
  readonly mapping: StructureMapping;
  readonly created: { categories: number; channels: number; threads: number };
  readonly adopted: { categories: number; channels: number; threads: number };
}

const STORAGE_PREFIX = "roomy.colibri.structure";

export function structureKey(space: string, community: string): string {
  return `${STORAGE_PREFIX}.${space}.${community}`;
}

function isMapping(value: unknown): value is StructureMapping {
  return (
    value !== null &&
    typeof value === "object" &&
    "categories" in value &&
    "channels" in value &&
    "threads" in value
  );
}

/**
 * The mapping saved for this pair, or an empty one. A stored mapping from an
 * older Colibri community or a deleted channel is not trusted: the caller
 * reconciles it against the live channel list before using it.
 */
export function loadMapping(key: string): StructureMapping {
  const empty: StructureMapping = { categories: {}, channels: {}, threads: {} };
  if (typeof localStorage === "undefined") return empty;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return empty;
    const parsed: unknown = JSON.parse(raw);
    return isMapping(parsed) ? parsed : empty;
  } catch {
    return empty;
  }
}

export function saveMapping(key: string, mapping: StructureMapping): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(mapping));
  } catch {
    // Storage can be full or disabled; the mapping is a convenience, and a
    // rerun adopts the existing structure by name anyway.
  }
}

/**
 * Create what is missing. Existing categories and channels are adopted by
 * name, and anything already in `previous` is left untouched, so the result is
 * stable across repeated runs.
 */
export async function applyStructure(
  client: ColibriClient,
  community: string,
  plan: StructurePlan,
  previous: StructureMapping,
): Promise<StructureResult> {
  const categories = { ...previous.categories };
  const channels = { ...previous.channels };
  const threads = { ...previous.threads };
  const created = { categories: 0, channels: 0, threads: 0 };
  const adopted = { categories: 0, channels: 0, threads: 0 };

  const liveCategories = await client.listCategories(community);
  const categoryByRkey = new Map(
    liveCategories.map((category) => [category.rkey, category]),
  );
  const categoryByName = new Map(
    liveCategories.map((category) => [category.name, category.rkey]),
  );

  const liveChannels = await client.listChannels(community);
  const channelByName = new Map<string, ColibriChannelView>(
    liveChannels.map((channel) => [channel.name, channel]),
  );
  const adoptedChannels = new Set<string>();

  // Forget stored keys that no longer resolve: a category deleted in Colibri
  // would otherwise be referenced by the next channel, and a deleted channel
  // would never be recreated.
  for (const [sourceId, rkey] of Object.entries(categories)) {
    if (!categoryByRkey.has(rkey)) delete categories[sourceId];
  }
  const liveChannelSpaces = new Set(liveChannels.map((channel) => channel.space));
  for (const [roomId, mapping] of Object.entries(channels)) {
    if (!liveChannelSpaces.has(mapping.space)) delete channels[roomId];
  }

  for (const category of plan.categories) {
    if (categories[category.id] !== undefined) continue;
    const name = clipText(category.name, CATEGORY_NAME_MAX);
    const existing = categoryByName.get(name);
    if (existing !== undefined) {
      categories[category.id] = existing;
      adopted.categories++;
      continue;
    }
    categories[category.id] = await client.createCategory(community, name);
    created.categories++;
  }

  const createChannel = async (
    roomId: string,
    categoryRkey: string | undefined,
  ): Promise<void> => {
    const room = plan.rooms.get(roomId);
    if (room === undefined || channels[roomId] !== undefined) return;
    const name = clipText(room.name, CHANNEL_NAME_MAX);
    const existing = channelByName.get(name);
    if (existing !== undefined && !adoptedChannels.has(existing.space)) {
      adoptedChannels.add(existing.space);
      channels[roomId] = { space: existing.space, type: existing.type };
      adopted.channels++;
      return;
    }
    const channel = await client.createChannel({
      community,
      ...(categoryRkey === undefined ? {} : { category: categoryRkey }),
      name,
      type: channelTypeOf(room),
      ...(room.description === undefined || room.description === ""
        ? {}
        : { description: room.description.slice(0, 256) }),
    });
    channels[roomId] = { space: channel.space, type: channel.type };
    created.channels++;
  };

  for (const category of plan.categories) {
    const categoryRkey = categories[category.id];
    for (const roomId of category.roomIds) {
      await createChannel(roomId, categoryRkey);
    }
  }
  for (const roomId of plan.orphanRoomIds) {
    await createChannel(roomId, undefined);
  }

  for (const roomId of plan.threadRoomIds) {
    if (threads[roomId] !== undefined) continue;
    const room = plan.rooms.get(roomId);
    const parentSpace =
      room?.parent === undefined ? undefined : channels[room.parent]?.space;
    if (room === undefined || parentSpace === undefined) continue;
    const thread = await client.createThread({
      community,
      channel: parentSpace,
      name: clipText(room.name, THREAD_NAME_MAX),
    });
    threads[roomId] = thread.space;
    created.threads++;
  }


  return { mapping: { categories, channels, threads }, created, adopted };
}
