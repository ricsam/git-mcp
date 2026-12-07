/** Helpers for the browse module's tests (not imported by production code). */
import { gunzipSync, inflateRawSync } from "node:zlib";
import { branchRef, ZERO_SHA } from "../../shared/refs";
import type { PushEvent } from "../events";
import { commitOf, repoGit } from "../git/read";
import { type Identity, identityEnv } from "../git/store";
import { commitChanges, type TreeChange } from "../git/write";
import { markPushed, type RepoRow } from "../repos-core";
import { TEST_AUTHOR, TEST_BASE_URL, type TestApp, type TestUser } from "../test-utils";

export interface ApiError {
  status: number;
  code: string;
  message: string;
  details?: any;
}

/** The error envelope of a failed response. */
export async function errorOf(res: Response): Promise<ApiError> {
  const text = await res.text();
  try {
    return { status: res.status, ...(JSON.parse(text) as { error: Omit<ApiError, "status"> }).error };
  } catch {
    throw new Error(`Expected an error body, got ${res.status}: ${text.slice(0, 300)}`);
  }
}

/**
 * A request with a JSON body (user null: anonymous; anonymous browsers must send the app's Origin on mutations, or the
 * origin check answers 403 before the route is reached).
 */
export function send(t: TestApp, user: TestUser | null, path: string, method: string, body?: unknown): Promise<Response> {
  const init: RequestInit = { method, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) };
  return user ? user.request(path, init) : t.request(path, { ...init, headers: { Origin: TEST_BASE_URL } });
}

/** A GET (user null: anonymous). */
export function get(t: TestApp, user: TestUser | null, path: string, init: RequestInit = {}): Promise<Response> {
  return user ? user.request(path, init) : t.request(path, init);
}

/** The JSON of a GET that must succeed. */
export async function getJson<T = any>(t: TestApp, user: TestUser | null, path: string): Promise<T> {
  const res = await get(t, user, path);
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** Records the push events of the app from now on. */
export function recordPushes(t: TestApp): PushEvent[] {
  const events: PushEvent[] = [];
  t.ctx.events.on("push", (event) => {
    events.push(event);
  });
  return events;
}

/** A date `minutes` from a fixed point in the past, for commits that must sort deterministically. */
export const minutesAfter = (minutes: number) => new Date(Date.UTC(2025, 0, 1, 12, 0, 0) + minutes * 60_000);

/** git, run against a repository of the test app (for fixtures that the HTTP API cannot make), as the test author. */
export async function gitText(t: TestApp, repoId: string, args: string[], input?: string, as: Identity = TEST_AUTHOR): Promise<string> {
  return t.ctx.repos.git.text(args, { gitDir: t.ctx.repos.path(repoId), input, env: identityEnv(as) });
}

export type FileSpec = string | Uint8Array | null | { content: string | Uint8Array; mode: "100644" | "100755" | "120000" };

export interface CommitFilesInput {
  branch: string;
  /** path -> content (null deletes), or content with a mode (100755 executable, 120000 symlink with the target as content). */
  files: Record<string, FileSpec>;
  message?: string;
  author?: Identity;
  /** Start a new branch from this branch/SHA (default: the branch's current head). */
  from?: string;
  emit?: boolean;
}

/** Like TestApp.commit, but with binary content and modes. Returns the new commit SHA. */
export async function commitFiles(t: TestApp, repo: RepoRow, input: CommitFilesInput): Promise<string> {
  const r = repoGit(t.ctx.repos, repo.id);
  const ref = branchRef(input.branch);
  const current = await commitOf(r, ref);
  const parent = input.from ? await commitOf(r, /^[0-9a-f]{40}$/.test(input.from) ? input.from : branchRef(input.from)) : current;
  if (input.from && !parent) throw new Error(`No such start point: ${input.from}`);
  const changes: TreeChange[] = Object.entries(input.files).map(([path, spec]) => {
    if (spec === null) return { path, content: null };
    if (typeof spec === "string" || spec instanceof Uint8Array) return { path, content: spec };
    return { path, content: spec.content, mode: spec.mode };
  });
  const sha = await commitChanges(r, {
    ref,
    parent,
    expectedOld: current ?? ZERO_SHA,
    changes,
    message: input.message ?? `Update ${Object.keys(input.files).join(", ")}`,
    author: input.author ?? TEST_AUTHOR,
  });
  markPushed(t.ctx.db, repo.id);
  if (input.emit !== false) await t.ctx.events.emit("push", { repoId: repo.id, actorId: null, updates: [{ ref, oldSha: current ?? ZERO_SHA, newSha: sha }], source: "push" });
  return sha;
}

// ---------------------------------------------------------------------------------------------------------------
// Archives

export interface ArchiveEntry {
  /** Unix mode bits (e.g. 0o100755), or 0 when the archive does not say. */
  mode: number;
  data: Uint8Array;
  /** tar only: the target of a symbolic link. */
  link?: string;
}

/** The entries of a zip file (read through its central directory), by name. */
export function readZip(data: Uint8Array): Map<string, ArchiveEntry> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip file");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const files = new Map<string, ArchiveEntry>();
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error("Bad zip central directory");
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const attributes = view.getUint32(offset + 38, true);
    const local = view.getUint32(offset + 42, true);
    const name = decoder.decode(data.subarray(offset + 46, offset + 46 + nameLength));
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = data.subarray(start, start + compressed);
    files.set(name, { mode: attributes >>> 16, data: method === 0 ? raw : new Uint8Array(inflateRawSync(raw)) });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

/** The entries of a .tar.gz, by name (pax headers are understood; hard links and devices are not expected). */
export function readTarGz(data: Uint8Array): Map<string, ArchiveEntry & { type: string }> {
  const tar = new Uint8Array(gunzipSync(data));
  const decoder = new TextDecoder();
  const entries = new Map<string, ArchiveEntry & { type: string }>();
  let paxPath: string | null = null;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (from: number, length: number) => decoder.decode(header.subarray(from, from + length)).replace(/\0[\s\S]*$/, "");
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    const mode = parseInt(field(100, 8).trim() || "0", 8);
    offset += 512;
    const body = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === "g") continue;
    if (type === "x") {
      const match = /\d+ path=([^\n]*)\n/.exec(decoder.decode(body));
      paxPath = match?.[1] ?? null;
      continue;
    }
    entries.set(paxPath ?? name, { type, mode, data: body, link: field(157, 100) || undefined });
    paxPath = null;
  }
  return entries;
}

/** Command lines of the running processes that mention `needle` (to see whether git processes are still around). */
export async function processesMentioning(needle: string): Promise<string[]> {
  const proc = Bun.spawn(["ps", "-axo", "args="], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.split("\n").filter((line) => line.includes(needle));
}
