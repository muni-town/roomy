/**
 * Comparing what the migration planned with what Colibri now serves.
 *
 * A migration is only trustworthy if the target can be counted against the
 * source. This walks the same plan the importer executes and reads each mapped
 * channel back, so a missing message is visible per channel rather than as a
 * single total.
 */

import { ColibriClient } from "./colibri.ts";
import type { Config } from "./config.ts";
import { loadIdentity } from "./jwt.ts";
import { logger } from "./log.ts";
import { buildPlan, type Plan } from "./records.ts";
import { RoomyClient } from "./roomy.ts";
import { Store } from "./store.ts";

export interface ChannelComparison {
	readonly room: string;
	readonly name: string;
	readonly expected: number;
	readonly actual: number;
}

export interface VerifyReport {
	readonly channels: readonly ChannelComparison[];
	readonly expected: number;
	readonly actual: number;
	readonly missing: readonly ChannelComparison[];
	/** Rooms the import deliberately skips (deleted rooms, parentless threads). */
	readonly unmapped: readonly string[];
	readonly didNamed: number;
	readonly withoutAvatar: number;
}

export async function verify(config: Config): Promise<VerifyReport> {
	const identity = await loadIdentity(
		config.bridge.did,
		config.bridge.privateKey,
	);
	const roomy = await RoomyClient.connect(config.roomy);
	const store = new Store(`${config.dataDir}/bridge.sqlite`);
	const colibri = new ColibriClient({
		colibri: config.colibri,
		identity,
		admin: config.admin,
		platform: config.bridge.platform,
		uploadDelayMs: config.bridge.uploadDelayMs,
	});

	try {
		const plan: Plan = buildPlan(await roomy.records(config.roomy.space));
		const expectedByRoom = new Map<string, number>();
		for (const message of plan.messages) {
			expectedByRoom.set(
				message.room,
				(expectedByRoom.get(message.room) ?? 0) + 1,
			);
		}

		const comparisons: ChannelComparison[] = [];
		const unmapped: string[] = [];
		let didNamed = 0;
		let withoutAvatar = 0;
		for (const [room, expected] of expectedByRoom) {
			const space = store.channel(room)?.space ?? store.thread(room);
			if (space === undefined) {
				unmapped.push(plan.rooms.get(room)?.name ?? room);
				continue;
			}
			const messages = await colibri.listMessages(space);
			for (const message of messages) {
				const name = message.author.displayName ?? message.author.did;
				if (name.startsWith("did:") || name === "handle.invalid") didNamed++;
				if (message.author.avatar === undefined) withoutAvatar++;
			}
			comparisons.push({
				room,
				name: plan.rooms.get(room)?.name ?? room,
				expected,
				actual: messages.length,
			});
		}

		comparisons.sort((a, b) => a.name.localeCompare(b.name));
		const expected = comparisons.reduce((sum, row) => sum + row.expected, 0);
		const actual = comparisons.reduce((sum, row) => sum + row.actual, 0);
		const missing = comparisons.filter((row) => row.actual < row.expected);
		const report: VerifyReport = {
			channels: comparisons,
			expected,
			actual,
			missing,
			unmapped,
			didNamed,
			withoutAvatar,
		};
		for (const row of comparisons) {
			logger.info("channel", { ...row });
		}
		logger.info("verify", {
			channels: comparisons.length,
			expected,
			actual,
			missingChannels: missing.length,
			unmapped: unmapped.length,
			didNamed,
			withoutAvatar,
		});
		return report;
	} finally {
		store.close();
	}
}
