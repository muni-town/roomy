/**
 * The bridge's local state: what has been created, posted or uploaded.
 *
 * It exists so a run is idempotent and resumable. A crash half way through a
 * channel re-runs the remainder; a second `import` posts nothing new. None of
 * it is authoritative — Colibri owns the records — so losing the file costs a
 * verification pass, not data.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface ChannelState {
	readonly space: string;
	readonly type: string;
}

export interface MessageState {
	readonly colibriRkey: string;
	readonly channelSpace: string;
}

export class Store {
	readonly #db: Database;

	constructor(path: string) {
		mkdirSync(dirname(path), { recursive: true });
		this.#db = new Database(path, { create: true });
		this.#db.exec("PRAGMA journal_mode = WAL;");
		this.#db.exec(`
			create table if not exists meta (
				key text primary key,
				value text not null
			);
			create table if not exists categories (
				source_id text primary key,
				colibri_rkey text not null
			);
			create table if not exists channels (
				source_room text primary key,
				colibri_space text not null,
				type text not null
			);
			create table if not exists threads (
				source_room text primary key,
				colibri_space text not null
			);
			create table if not exists messages (
				source_rkey text primary key,
				colibri_rkey text not null,
				channel_space text not null
			);
			create table if not exists reactions (
				source_key text primary key
			);
			create table if not exists blobs (
				source_uri text primary key,
				blob_json text not null
			);
			create table if not exists avatars (
				did text primary key
			);
			create table if not exists authors (
				did text primary key,
				name text not null
			);
		`);
	}

	meta(key: string): string | undefined {
		const row = this.#db
			.query<{ value: string }, [string]>(
				"select value from meta where key = ?",
			)
			.get(key);
		return row?.value;
	}

	setMeta(key: string, value: string): void {
		this.#db
			.query<unknown, [string, string]>(
				"insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
			)
			.run(key, value);
	}

	category(sourceId: string): string | undefined {
		const row = this.#db
			.query<{ colibri_rkey: string }, [string]>(
				"select colibri_rkey from categories where source_id = ?",
			)
			.get(sourceId);
		return row?.colibri_rkey;
	}

	setCategory(sourceId: string, rkey: string): void {
		this.#db
			.query<unknown, [string, string]>(
				"insert or replace into categories (source_id, colibri_rkey) values (?, ?)",
			)
			.run(sourceId, rkey);
	}

	channel(sourceRoom: string): ChannelState | undefined {
		const row = this.#db
			.query<{ colibri_space: string; type: string }, [string]>(
				"select colibri_space, type from channels where source_room = ?",
			)
			.get(sourceRoom);
		return row === null
			? undefined
			: { space: row.colibri_space, type: row.type };
	}

	setChannel(sourceRoom: string, space: string, type: string): void {
		this.#db
			.query<unknown, [string, string, string]>(
				"insert or replace into channels (source_room, colibri_space, type) values (?, ?, ?)",
			)
			.run(sourceRoom, space, type);
	}

	/** Colibri space refs of the created channels. */
	channelSpaces(): string[] {
		return this.#db
			.query<{ colibri_space: string }, []>(
				"select colibri_space from channels",
			)
			.all()
			.map((row) => row.colibri_space);
	}

	/** Colibri space refs of the created threads. */
	threadSpaces(): string[] {
		return this.#db
			.query<{ colibri_space: string }, []>("select colibri_space from threads")
			.all()
			.map((row) => row.colibri_space);
	}

	thread(sourceRoom: string): string | undefined {
		const row = this.#db
			.query<{ colibri_space: string }, [string]>(
				"select colibri_space from threads where source_room = ?",
			)
			.get(sourceRoom);
		return row?.colibri_space;
	}

	setThread(sourceRoom: string, space: string): void {
		this.#db
			.query<unknown, [string, string]>(
				"insert or replace into threads (source_room, colibri_space) values (?, ?)",
			)
			.run(sourceRoom, space);
	}

	message(sourceRkey: string): MessageState | undefined {
		const row = this.#db
			.query<{ colibri_rkey: string; channel_space: string }, [string]>(
				"select colibri_rkey, channel_space from messages where source_rkey = ?",
			)
			.get(sourceRkey);
		return row === null
			? undefined
			: { colibriRkey: row.colibri_rkey, channelSpace: row.channel_space };
	}

	setMessage(
		sourceRkey: string,
		colibriRkey: string,
		channelSpace: string,
	): void {
		this.#db
			.query<unknown, [string, string, string]>(
				"insert or replace into messages (source_rkey, colibri_rkey, channel_space) values (?, ?, ?)",
			)
			.run(sourceRkey, colibriRkey, channelSpace);
	}

	reactionDone(sourceKey: string): boolean {
		return (
			this.#db
				.query<unknown, [string]>(
					"select 1 from reactions where source_key = ?",
				)
				.get(sourceKey) !== null
		);
	}

	setReaction(sourceKey: string): void {
		this.#db
			.query<unknown, [string]>(
				"insert or ignore into reactions (source_key) values (?)",
			)
			.run(sourceKey);
	}

	blob(sourceUri: string): unknown {
		const row = this.#db
			.query<{ blob_json: string }, [string]>(
				"select blob_json from blobs where source_uri = ?",
			)
			.get(sourceUri);
		return row === null ? undefined : JSON.parse(row.blob_json);
	}

	setBlob(sourceUri: string, blob: unknown): void {
		this.#db
			.query<unknown, [string, string]>(
				"insert or replace into blobs (source_uri, blob_json) values (?, ?)",
			)
			.run(sourceUri, JSON.stringify(blob));
	}

	avatarDone(did: string): boolean {
		return (
			this.#db
				.query<unknown, [string]>("select 1 from avatars where did = ?")
				.get(did) !== null
		);
	}

	setAvatarDone(did: string): void {
		this.#db
			.query<unknown, [string]>(
				"insert or ignore into avatars (did) values (?)",
			)
			.run(did);
	}

	author(did: string): string | undefined {
		const row = this.#db
			.query<{ name: string }, [string]>(
				"select name from authors where did = ?",
			)
			.get(did);
		return row?.name;
	}

	setAuthor(did: string, name: string): void {
		this.#db
			.query<unknown, [string, string]>(
				"insert or replace into authors (did, name) values (?, ?)",
			)
			.run(did, name);
	}

	counts(): {
		categories: number;
		channels: number;
		threads: number;
		messages: number;
		reactions: number;
		avatars: number;
	} {
		const count = (
			table:
				| "categories"
				| "channels"
				| "threads"
				| "messages"
				| "reactions"
				| "avatars",
		): number => {
			const row = this.#db
				.query<{ n: number }, []>(`select count(*) as n from ${table}`)
				.get();
			return row?.n ?? 0;
		};
		return {
			categories: count("categories"),
			channels: count("channels"),
			threads: count("threads"),
			messages: count("messages"),
			reactions: count("reactions"),
			avatars: count("avatars"),
		};
	}

	close(): void {
		this.#db.close();
	}
}
