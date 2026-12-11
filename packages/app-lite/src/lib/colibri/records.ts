/**
 * Reading the space's structure records for the migration page.
 *
 * Only three collections matter to structure: rooms, the sidebar, and the
 * space's info record. The export endpoint filters server-side, so a space with
 * a million messages still costs three small paged reads rather than a full
 * record dump.
 */

import { px } from "$lib/auth.svelte";
import type { SourceRecord } from "./plan.ts";

const STRUCTURE_COLLECTIONS = [
  "space.roomy.space.room",
  "space.roomy.space.sidebar",
  "space.roomy.space.info",
] as const;

async function readCollection(
  space: string,
  collection: string,
): Promise<SourceRecord[]> {
  const records: SourceRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await px().query("space.roomy.admin.getSpaceRecords", {
      space,
      collection,
      limit: "1000",
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const record of page.records) {
      records.push({
        collection: record.collection,
        rkey: record.rkey,
        record: record.record as Record<string, unknown>,
      });
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return records;
}

/** Every room, sidebar and info record the space currently describes. */
export async function loadStructureRecords(
  space: string,
): Promise<SourceRecord[]> {
  const pages = await Promise.all(
    STRUCTURE_COLLECTIONS.map((collection) => readCollection(space, collection)),
  );
  return pages.flat();
}
