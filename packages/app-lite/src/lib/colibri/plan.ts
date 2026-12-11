/**
 * The space's channel structure, read from its records.
 *
 * Colibri's categories and channels are created by the browser, so the browser
 * has to know what the space's sidebar says before it writes anything. Rooms
 * are records with a kind and an optional parent (a thread's channel);
 * categories and their order come from the sidebar record. This is a pure read
 * of the record set, and it follows the same rules the content importer uses:
 * soft-deleted rooms and thread rooms without a live channel are skipped.
 */

import { isRecord } from "../json.ts";

const INFO = "space.roomy.space.info";
const ROOM = "space.roomy.space.room";
const SIDEBAR = "space.roomy.space.sidebar";

export const CATEGORY_NAME_MAX = 32;
export const CHANNEL_NAME_MAX = 32;
export const THREAD_NAME_MAX = 128;

export interface SourceRecord {
  readonly collection: string;
  readonly rkey: string;
  readonly record: object;
}

export interface SourceRoom {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly parent?: string;
  readonly description?: string;
  readonly deleted: boolean;
}

export interface PlannedCategory {
  readonly id: string;
  readonly name: string;
  readonly roomIds: readonly string[];
}

export interface StructurePlan {
  readonly info?: { readonly name?: string; readonly description?: string };
  readonly rooms: ReadonlyMap<string, SourceRoom>;
  readonly categories: readonly PlannedCategory[];
  readonly orphanRoomIds: readonly string[];
  readonly threadRoomIds: readonly string[];
  readonly skippedRoomIds: readonly string[];
}

/** Clip to a Colibri field's maximum length. */
export function clipText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

/** The Colibri channel space type for a Roomy room kind. */
export function channelTypeOf(room: SourceRoom): string {
  return room.kind.includes("voice")
    ? "social.colibri.beta.channel.voice"
    : "social.colibri.beta.channel.text";
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function roomOf(rkey: string, record: Record<string, unknown>): SourceRoom {
  const description = stringField(record, "description");
  const parent = stringField(record, "parent");
  return {
    id: rkey,
    name: stringField(record, "name") ?? rkey,
    kind: stringField(record, "kind") ?? "space.roomy.channel",
    ...(parent === undefined ? {} : { parent }),
    ...(description === undefined ? {} : { description }),
    deleted: record.deleted === true,
  };
}

export function buildStructurePlan(records: readonly SourceRecord[]): StructurePlan {
  const rooms = new Map<string, SourceRoom>();
  let info: StructurePlan["info"];
  let categories: { id: string; name: string; roomIds: string[] }[] = [];

  for (const entry of records) {
    if (!isRecord(entry.record)) continue;
    if (entry.collection === ROOM) {
      rooms.set(entry.rkey, roomOf(entry.rkey, entry.record));
    } else if (entry.collection === INFO) {
      const name = stringField(entry.record, "name");
      const description = stringField(entry.record, "description");
      info = {
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
      };
    } else if (entry.collection === SIDEBAR) {
      const listed = entry.record.categories;
      if (!Array.isArray(listed)) continue;
      categories = listed.flatMap((category) => {
        if (!isRecord(category)) return [];
        const id = stringField(category, "id");
        const name = stringField(category, "name");
        if (id === undefined || name === undefined) return [];
        const roomIds = Array.isArray(category.children)
          ? category.children.filter(
              (child): child is string => typeof child === "string",
            )
          : [];
        return [{ id, name, roomIds }];
      });
    }
  }

  const isThread = (room: SourceRoom): boolean => room.kind.includes("thread");
  const live = (id: string): boolean => {
    const room = rooms.get(id);
    return room !== undefined && !room.deleted;
  };

  const plannedCategories = categories.map((category) => ({
    id: category.id,
    name: category.name,
    roomIds: category.roomIds.filter((id) => {
      const room = rooms.get(id);
      return room !== undefined && !room.deleted && !isThread(room);
    }),
  }));

  const placed = new Set(plannedCategories.flatMap((category) => category.roomIds));
  const orphanRoomIds = [...rooms.values()]
    .filter((room) => !room.deleted && !isThread(room) && !placed.has(room.id))
    .map((room) => room.id);
  const threadRoomIds = [...rooms.values()]
    .filter(
      (room) =>
        !room.deleted &&
        isThread(room) &&
        room.parent !== undefined &&
        live(room.parent) &&
        rooms.get(room.parent)?.kind.includes("voice") !== true,
    )
    .map((room) => room.id);
  const skippedRoomIds = [...rooms.values()]
    .filter(
      (room) =>
        room.deleted || (isThread(room) && !threadRoomIds.includes(room.id)),
    )
    .map((room) => room.id);

  return {
    ...(info === undefined ? {} : { info }),
    rooms,
    categories: plannedCategories,
    orphanRoomIds,
    threadRoomIds,
    skippedRoomIds,
  };
}
