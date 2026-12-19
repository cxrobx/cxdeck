/**
 * T3 Code threads, read straight from T3's own database at
 * ~/.t3/userdata/statev2.sqlite (read-only; T3 keeps it in WAL mode, so reading
 * never blocks it). The query takes about 150 ms at ~2,000 threads, so a short poll is
 * all the watching this needs. A press opens the thread with T3's deep link
 * t3code://threads/<environmentId>/<threadId>, which also marks it seen.
 */
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { T3Thread } from "./waiting";

export const T3_DIR = process.env.T3_USERDATA ?? path.join(os.homedir(), ".t3/userdata");

const POLL_MS = 2500;
/** Threads untouched for longer than this are ignored, so long-forgotten unread ones don't pile up. */
const WINDOW_MS = 7 * 24 * 3600 * 1000;

/**
 * T3 files a fork under its parent, so settling a thread settles its whole family in the
 * sidebar while the forks' own settledOverride stays null. `settled_family` walks that tree
 * down from every settled thread. A thread's parent is the run it was forked from, else its
 * lineage parent (T3's own rule).
 *
 * `edges` parses each thread's JSON once and is materialized, so the walk joins plain
 * columns. Doing the json_extract inside the recursive step reparsed every thread for every
 * settled one: 12 s at 1,900 threads (2026-12-18), longer than POLL_MS, which pinned a core.
 */
const QUERY = `
with recursive edges(id, parent, settled) as materialized (
  select thread_id,
    coalesce(
      case when json_extract(payload_json, '$.forkedFrom.type') = 'run' then json_extract(payload_json, '$.forkedFrom.threadId') end,
      json_extract(payload_json, '$.lineage.parentThreadId')),
    json_extract(payload_json, '$.settledOverride') = 'settled'
  from orchestration_v2_projection_threads
),
settled_family(id) as (
  select id from edges where settled
  union
  select e.id from edges e join settled_family s on s.id = e.parent
)
select t.thread_id, t.title,
  p.title as project,
  json_extract(t.payload_json, '$.lastVisitedAt') as last_visited,
  json_extract(t.payload_json, '$.settledAt') as settled_at,
  (t.thread_id in (select id from settled_family)) as family_settled,
  json_extract(t.payload_json, '$.snoozedUntil') as snoozed_until,
  json_extract(t.payload_json, '$.snoozedAt') as snoozed_at,
  (json_extract(t.payload_json, '$.delegatedFrom.threadId') is not null) as delegated,
  json_extract(t.payload_json, '$.lineage.relationshipToParent') as relation,
  r.status as run_status, r.completed_at,
  (select min(q.created_at) from orchestration_v2_projection_runtime_requests q
     where q.thread_id = t.thread_id and q.status = 'pending') as pending_since
from orchestration_v2_projection_threads t
left join projection_projects p on p.project_id = t.project_id
left join orchestration_v2_projection_runs r on r.run_id = (
  select r2.run_id from orchestration_v2_projection_runs r2
  where r2.thread_id = t.thread_id order by r2.ordinal desc limit 1)
where t.archived_at is null and t.deleted_at is null and t.updated_at > ?`;

/** The same query for the sqlite3 CLI on another Mac, with the window's start inlined. */
export function remoteSql(now = Date.now()): string {
	return `${QUERY.replace("> ?", `> '${new Date(now - WINDOW_MS).toISOString()}'`)};\n`;
}

/** Every recent, live thread in the database, or none when it is missing or unreadable. */
export function readThreads(db: DatabaseSync, now = Date.now()): T3Thread[] {
	return db.prepare(QUERY).all(new Date(now - WINDOW_MS).toISOString()) as unknown as T3Thread[];
}

export function openDb(dir = T3_DIR): DatabaseSync | null {
	const file = path.join(dir, "statev2.sqlite");
	if (!fs.existsSync(file)) return null;
	try {
		return new DatabaseSync(file, { readOnly: true });
	} catch {
		return null;
	}
}

/** Emits "change" whenever the thread list changes. */
export class T3Watcher extends EventEmitter {
	threads: T3Thread[] = [];

	private readonly dir: string;
	#db: DatabaseSync | null = null;
	#poll: NodeJS.Timeout | null = null;

	constructor(dir = T3_DIR) {
		super();
		this.dir = dir;
	}

	start(): void {
		this.refresh();
		this.#poll = setInterval(() => this.refresh(), POLL_MS);
	}

	stop(): void {
		if (this.#poll) clearInterval(this.#poll);
		this.#db?.close();
		this.#db = null;
	}

	refresh(): void {
		let next: T3Thread[] = [];
		try {
			this.#db ??= openDb(this.dir);
			if (this.#db) next = readThreads(this.#db);
		} catch (e) {
			// A schema change in a T3 update, or the file replaced: reopen next time.
			this.emit("log", `T3 read failed: ${(e as Error).message}`);
			this.#db?.close();
			this.#db = null;
		}
		if (JSON.stringify(next) === JSON.stringify(this.threads)) return;
		this.threads = next;
		this.emit("change", next);
	}

	/** T3's id for this machine's environment, which its thread links need. */
	environmentId(): string | null {
		try {
			return fs.readFileSync(path.join(this.dir, "environment-id"), "utf8").trim() || null;
		} catch {
			return null;
		}
	}
}

/**
 * Where to read other Macs' T3 threads from: `{"hosts": ["user@host"]}` in
 * ~/.config/cx-deck/t3-remotes.json. Absent on the Mac that hosts them, so it only reads its own.
 */
export const REMOTES_FILE = process.env.CX_DECK_T3_REMOTES ?? path.join(os.homedir(), ".config/cx-deck/t3-remotes.json");

export function readRemoteHosts(file = REMOTES_FILE): string[] {
	try {
		const hosts = (JSON.parse(fs.readFileSync(file, "utf8")) as { hosts?: unknown }).hosts;
		return Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === "string" && h.length > 0) : [];
	} catch {
		return [];
	}
}

/** The remote command prints the environment id on its first line, then sqlite3's JSON rows (nothing for none). */
export function parseRemote(out: string): { env: string; threads: T3Thread[] } {
	const nl = out.indexOf("\n");
	const env = (nl < 0 ? out : out.slice(0, nl)).trim();
	if (!env) throw new Error("no environment id");
	const body = nl < 0 ? "" : out.slice(nl + 1).trim();
	const rows = body ? (JSON.parse(body) as T3Thread[]) : [];
	return { env, threads: rows.map((r) => ({ ...r, env })) };
}

/**
 * Threads of the T3 server on another Mac (the mini), read over SSH with the same query,
 * read-only. Each thread carries that Mac's environment id, so its link opens it there
 * through this Mac's T3 app. One shared SSH connection, so a poll costs one round trip.
 */
export class RemoteT3Watcher extends EventEmitter {
	threads: T3Thread[] = [];
	readonly host: string;
	#poll: NodeJS.Timeout | null = null;
	#busy = false;
	#failing = false;

	constructor(host: string) {
		super();
		this.host = host;
	}

	start(): void {
		this.refresh();
		this.#poll = setInterval(() => this.refresh(), REMOTE_POLL_MS);
	}

	stop(): void {
		if (this.#poll) clearInterval(this.#poll);
	}

	refresh(): void {
		if (this.#busy) return;
		this.#busy = true;
		runSsh(this.host, `cat ~/.t3/userdata/environment-id && sqlite3 -readonly -json ~/.t3/userdata/statev2.sqlite`, remoteSql())
			.then((out) => {
				const { threads } = parseRemote(out);
				if (this.#failing) this.emit("log", `T3 on ${this.host}: reading again`);
				this.#failing = false;
				this.#set(threads);
			})
			.catch((e) => {
				// Mini asleep, off the tailnet, or a T3 schema change: show none rather than stale ones.
				if (!this.#failing) this.emit("log", `T3 on ${this.host} read failed: ${(e as Error).message}`);
				this.#failing = true;
				this.#set([]);
			})
			.finally(() => {
				this.#busy = false;
			});
	}

	#set(next: T3Thread[]): void {
		if (JSON.stringify(next) === JSON.stringify(this.threads)) return;
		this.threads = next;
		this.emit("change", next);
	}
}

const REMOTE_POLL_MS = 5000;

function runSsh(host: string, command: string, input: string): Promise<string> {
	// /tmp, not os.tmpdir(): the per-user temp path pushes a socket path past macOS's 104-byte limit.
	const control = "/tmp/cxdeck-ssh-%C";
	const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", "-o", "ControlMaster=auto", "-o", `ControlPath=${control}`, "-o", "ControlPersist=600", host, command];
	return new Promise((resolve, reject) => {
		const child = spawn("/usr/bin/ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		const timer = setTimeout(() => child.kill(), 10_000);
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("error", (e) => reject(e));
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(out);
			else reject(new Error(err.trim().split("\n").pop() || `ssh exited ${code}`));
		});
		child.stdin.end(input);
	});
}

/** A waiting item's id: "<environmentId>/<threadId>" for another Mac's thread, the bare thread id for this Mac's. */
export function splitThreadRef(ref: string): { env: string | null; thread: string } {
	const slash = ref.indexOf("/");
	return slash < 0 ? { env: null, thread: ref } : { env: ref.slice(0, slash), thread: ref.slice(slash + 1) };
}

export function threadLink(environmentId: string, threadId: string): string {
	// ":" stays literal (ids like "mcp:<uuid>"): it is a plain path character, and the form T3 was checked with.
	const seg = (v: string) => encodeURIComponent(v).replace(/%3A/gi, ":");
	return `t3code://threads/${seg(environmentId)}/${seg(threadId)}`;
}

/** Opens the thread in T3 Code; with no environment id, just brings T3 Code forward. Resolves to an error message, or null. */
export function openT3Thread(environmentId: string | null, threadId: string): Promise<string | null> {
	const args = environmentId ? [threadLink(environmentId, threadId)] : ["-b", "com.t3tools.t3code"];
	return new Promise((resolve) => {
		execFile("/usr/bin/open", args, { timeout: 4000 }, (err, _out, stderr) => resolve(err ? `${err.message.trim()} ${String(stderr).trim()}`.trim() : null));
	});
}
