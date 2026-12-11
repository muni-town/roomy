/**
 * Keeping a bridged space current.
 *
 * The relay is a pull loop over the same plan the migration executes: every
 * interval it reads the space's records and posts whatever is not in the store
 * yet. Re-running the importer is the mechanism, so the two paths share
 * idempotency, rate-limit handling and transforms.
 *
 * What it does not do: propagate deletions or edits. Roomy's record set is the
 * folded state, so a deleted message is simply absent; a bridged copy already
 * posted stays until it is deleted in Colibri. Colibri → Roomy is not
 * implemented either — this is a one-way relay.
 */

import type { TargetConfig } from "./config.ts";
import { Importer } from "./importer.ts";
import { logger } from "./log.ts";
import { sleep } from "./time.ts";

export interface RelayOptions {
	readonly intervalSeconds: number;
	readonly once?: boolean;
	readonly signal?: AbortSignal;
}

export async function relay(
	config: TargetConfig,
	options: RelayOptions,
): Promise<void> {
	const importer = await Importer.create(config);
	try {
		while (options.signal?.aborted !== true) {
			try {
				const report = await importer.run({
					structure: false,
					avatars: false,
				});
				if (report.messages > 0 || report.reactions > 0) {
					logger.info("relay tick", {
						messages: report.messages,
						reactions: report.reactions,
					});
				}
			} catch (error) {
				logger.error("relay tick failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			if (options.once === true) return;
			await sleep(options.intervalSeconds * 1000);
		}
	} finally {
		importer.close();
	}
}
