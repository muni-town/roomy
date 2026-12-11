/**
 * Reading a Roomy space's records and profiles.
 * The export uses the appserver's record endpoint, which serves a space's
 * folded records to an admin of that space (or an appserver operator). That is
 * the same surface the migration was validated against: it needs no database
 * access and no materialisation of its own.
 */
import { AtpAgent } from "@atproto/api";
import { transport } from "@roomy-space/sdk";

import type { RoomySettings } from "./config.ts";
import { resolvePds } from "./pds.ts";

const { ServiceAuthClient, DirectXrpcClient } = transport;

type DirectXrpcClient = InstanceType<typeof DirectXrpcClient>;

export interface RoomyRecord {
	readonly repo: string;
	readonly collection: string;
	readonly rkey: string;
	readonly record: Record<string, unknown>;
}

export interface RoomyProfile {
	readonly did: string;
	readonly handle?: string;
	readonly displayName?: string;
	readonly avatar?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRecordRow(value: unknown): value is RoomyRecord {
	return (
		isRecord(value) &&
		typeof value.repo === "string" &&
		typeof value.collection === "string" &&
		typeof value.rkey === "string" &&
		isRecord(value.record)
	);
}

function readPage(data: unknown): {
	records: RoomyRecord[];
	cursor?: string;
} {
	if (!isRecord(data)) return { records: [] };
	const records = Array.isArray(data.records)
		? data.records.filter(isRecordRow)
		: [];
	return {
		records,
		...(typeof data.cursor === "string" ? { cursor: data.cursor } : {}),
	};
}

function readProfile(data: unknown, did: string): RoomyProfile | undefined {
	if (!isRecord(data)) return undefined;
	return {
		did,
		...(typeof data.handle === "string" ? { handle: data.handle } : {}),
		...(typeof data.displayName === "string"
			? { displayName: data.displayName }
			: {}),
		...(typeof data.avatar === "string" ? { avatar: data.avatar } : {}),
	};
}

export class RoomyClient {
	private constructor(private readonly xrpc: DirectXrpcClient) {}

	static async connect(settings: RoomySettings): Promise<RoomyClient> {
		const pds = await resolvePds(settings.identifier, settings.pds);
		const agent = new AtpAgent({ service: pds });
		await agent.login({
			identifier: settings.identifier,
			password: settings.appPassword,
		});
		const serviceAuth = new ServiceAuthClient(agent);
		return new RoomyClient(
			new DirectXrpcClient(
				settings.appviewUrl,
				settings.appviewDid,
				serviceAuth,
				{ requestTimeoutMs: 300_000 },
			),
		);
	}

	/** Every record the space's change feed currently describes. */
	async records(space: string): Promise<RoomyRecord[]> {
		const records: RoomyRecord[] = [];
		let cursor: string | undefined;
		do {
			const params: Record<string, string> = { space, limit: "1000" };
			if (cursor !== undefined) params.cursor = cursor;
			const response = await this.xrpc.call(
				"space.roomy.admin.getSpaceRecords",
				params,
			);
			const page = readPage(response.data);
			records.push(...page.records);
			cursor = page.cursor;
		} while (cursor !== undefined);
		return records;
	}

	/** A user's Roomy profile, when one exists. */
	async profile(did: string): Promise<RoomyProfile | undefined> {
		try {
			const response = await this.xrpc.call("space.roomy.user.getProfile", {
				actor: did,
			});
			return readProfile(response.data, did);
		} catch {
			return undefined;
		}
	}
}
