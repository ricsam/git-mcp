/**
 * Browsing files: the tree of a directory, the latest commit per entry, blobs (text, binary, LFS pointers, symlinks), raw
 * bytes with safe headers, and README lookup.
 */
import { z } from "zod";
import type { BlobResponse, Commit, ResolvedRef, TreeEntry, TreeResponse } from "../../shared/types";
import { fail, queryParams, type App } from "../http";
import { entryAt, getCommits, isBinary, listTree, parseLfsPointer, readBlob } from "../git/read";
import { attachUsers, cleanPathParam, flagParam, guarded, heavy, loadRepo, optionalText, pathText, type RepoRequest, resolveParam } from "./common";
import { LIMITS } from "./limits";
import { contentDisposition, contentHeaders, servingPlan } from "./mime";
import { blobStream, streamGit } from "./stream";

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const base = "/api/repos/:owner/:repo";

const README_NAMES = ["README.md", "README.markdown", "README.rst", "README.txt", "README"];

/** The README of a directory listing: README.md, README.markdown, README.rst, README.txt or README (any letter case). */
export function findReadme(entries: TreeEntry[]): TreeEntry | null {
  let best: { rank: number; exact: boolean; entry: TreeEntry } | null = null;
  for (const entry of entries) {
    if (entry.type !== "blob") continue;
    const rank = README_NAMES.findIndex((name) => name.toLowerCase() === entry.name.toLowerCase());
    if (rank < 0) continue;
    const exact = entry.name === README_NAMES[rank];
    if (!best || rank < best.rank || (rank === best.rank && exact && !best.exact)) best = { rank, exact, entry };
  }
  return best?.entry ?? null;
}

/** The query parameters every file route takes. */
const fileQuery = z.object({ ref: optionalText(400), path: pathText });

/** A directory listing (404 when the path is not a directory). */
async function directory(rq: RepoRequest, sha: string, path: string): Promise<TreeEntry[]> {
  const entries = await listTree(rq.git, sha, path);
  if (entries) return entries;
  const entry = await entryAt(rq.git, sha, path);
  throw fail.notFound(entry ? `${path} is not a directory` : `${path} does not exist at this ref`);
}

/** The file at a path (404 when it is missing or is a directory or submodule). */
export async function fileAt(rq: RepoRequest, sha: string, path: string): Promise<TreeEntry> {
  const entry = await entryAt(rq.git, sha, path);
  if (!entry) throw fail.notFound(`${path} does not exist at this ref`);
  if (entry.type === "tree") throw fail.notFound(`${path} is a directory, not a file`);
  if (entry.type === "submodule") throw fail.notFound(`${path} is a submodule, not a file`);
  return entry;
}

/** The BlobResponse of a file: text up to the limit, otherwise `truncated` and no content. */
export async function blobResponse(rq: RepoRequest, ref: ResolvedRef, entry: TreeEntry): Promise<BlobResponse> {
  const blob = await readBlob(rq.git, entry.sha, LIMITS.blobTextBytes);
  if (!blob) throw fail.notFound("File not found");
  const binary = isBinary(blob.data);
  const text = binary || blob.truncated ? null : decoder.decode(blob.data);
  return {
    ref,
    path: entry.path,
    sha: entry.sha,
    mode: entry.mode,
    size: blob.size,
    binary,
    content: text,
    truncated: blob.truncated,
    lfs: text === null ? null : parseLfsPointer(text),
    symlinkTarget: entry.type === "symlink" ? text : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Latest commit per entry

/** A marker no file name will plausibly start with (a path would have to guess it). */
const newMarker = () => `GMTC${crypto.randomUUID().replaceAll("-", "")}:`;

/**
 * For each entry of a directory the newest commit that touched it, found in one pass over the history (`git log
 * --name-only`) that stops as soon as every entry is known, or when the budget (commits, bytes, time) is spent. Entries
 * whose last change is older than that are left out.
 */
export async function latestCommitPerEntry(rq: RepoRequest, sha: string, dir: string, entries: TreeEntry[]): Promise<Map<string, Commit>> {
  const pending = new Set(entries.map((entry) => entry.name));
  const found = new Map<string, string>();
  if (!pending.size) return new Map();
  const marker = newMarker();
  const args = ["log", "-z", "--name-only", "--no-renames", "--no-color", `--format=${marker}%H`, `--max-count=${LIMITS.treeCommitsScan}`, "--end-of-options", sha];
  if (dir) args.push("--", dir);
  const decode = new TextDecoder();
  let buffer = "";
  let current: string | null = null;
  let afterHeader = false;
  const take = (token: string): boolean => {
    if (token.startsWith(marker)) {
      current = token.slice(marker.length);
      afterHeader = true;
      return false;
    }
    if (!current) return false;
    // git puts a line feed between the header and the first file name.
    const file = afterHeader && token.startsWith("\n") ? token.slice(1) : token;
    afterHeader = false;
    if (!file) return false;
    const relative = dir ? (file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : null) : file;
    if (relative === null) return false;
    const name = relative.includes("/") ? relative.slice(0, relative.indexOf("/")) : relative;
    if (pending.delete(name)) found.set(name, current);
    return pending.size === 0;
  };
  await streamGit(rq.ctx.repos.git, args, { gitDir: rq.git.gitDir, timeoutMs: LIMITS.treeCommitsMs, maxBytes: 64 * 1024 * 1024 }, (chunk) => {
    buffer += decode.decode(chunk, { stream: true });
    let start = 0;
    for (let end = buffer.indexOf("\0"); end >= 0; end = buffer.indexOf("\0", start)) {
      const token = buffer.slice(start, end);
      start = end + 1;
      if (take(token)) return true;
    }
    buffer = buffer.slice(start);
    return false;
  });
  const commits = new Map((await getCommits(rq.git, [...new Set(found.values())])).map((commit) => [commit.sha, commit]));
  attachUsers(rq.ctx.db, [...commits.values()]);
  const result = new Map<string, Commit>();
  for (const [name, commitSha] of found) {
    const commit = commits.get(commitSha);
    if (commit) result.set(name, commit);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Raw

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

type ParsedRange = { start: number; end: number } | "unsatisfiable" | null;

/** A single byte range ("bytes=a-b", "bytes=a-", "bytes=-n"); null when the header is to be ignored. */
export function parseRange(header: string | undefined, size: number): ParsedRange {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (size === 0) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  if (start >= size) return "unsatisfiable";
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (end < start) return null;
  return { start, end };
}

export function registerTreeRoutes(app: App) {
  app.get(`${base}/tree`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, fileQuery);
    const path = cleanPathParam(query.path);
    return guarded(async () => {
      const ref = await resolveParam(rq, query.ref);
      const all = await directory(rq, ref.sha, path);
      const entries = all.slice(0, LIMITS.treeEntries);
      const readme = findReadme(entries);
      const body: TreeResponse = { ref, path, entries, readme: readme ? { path: readme.path, name: readme.name } : null };
      if (entries.length < all.length) body.truncated = true;
      return c.json(body);
    });
  });

  app.get(`${base}/tree-commits`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, fileQuery);
    const path = cleanPathParam(query.path);
    return guarded(() =>
      heavy(async () => {
        const ref = await resolveParam(rq, query.ref);
        const entries = (await directory(rq, ref.sha, path)).slice(0, LIMITS.treeCommitsEntries);
        const commits = await latestCommitPerEntry(rq, ref.sha, path, entries);
        return c.json({ entries: entries.filter((entry) => commits.has(entry.name)).map((entry) => ({ path: entry.path, commit: commits.get(entry.name)! })) });
      }),
    );
  });

  app.get(`${base}/blob`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, fileQuery);
    const path = cleanPathParam(query.path, true);
    return guarded(async () => {
      const ref = await resolveParam(rq, query.ref);
      return c.json(await blobResponse(rq, ref, await fileAt(rq, ref.sha, path)));
    });
  });

  app.get(`${base}/readme`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, fileQuery);
    const path = cleanPathParam(query.path);
    return guarded(async () => {
      const ref = await resolveParam(rq, query.ref);
      const readme = findReadme(await directory(rq, ref.sha, path));
      if (!readme) throw fail.notFound("This directory has no README");
      return c.json(await blobResponse(rq, ref, readme));
    });
  });

  app.get(`${base}/raw`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ ref: optionalText(400), path: pathText, download: flagParam }));
    const path = cleanPathParam(query.path, true);
    return guarded(async () => {
      const ref = await resolveParam(rq, query.ref);
      const entry = await fileAt(rq, ref.sha, path);
      const plan =
        entry.type === "symlink"
          ? { contentType: "text/plain; charset=utf-8", disposition: query.download ? ("attachment" as const) : ("inline" as const), sandbox: true }
          : servingPlan(entry.name, query.download);
      const etag = `"${entry.sha}"`;
      const shared = { ...contentHeaders(plan.sandbox), ETag: etag, "Accept-Ranges": "bytes" };
      if (matchesEtag(c.req.header("If-None-Match"), etag)) return new Response(null, { status: 304, headers: shared });
      const size = entry.size ?? 0;
      const headers = { ...shared, "Content-Type": plan.contentType, "Content-Disposition": contentDisposition(plan.disposition, entry.name) };
      const ifRange = c.req.header("If-Range");
      const range = !ifRange || ifRange.trim() === etag ? parseRange(c.req.header("Range"), size) : null;
      if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
      const status = range ? 206 : 200;
      const length = range ? range.end - range.start + 1 : size;
      const responseHeaders = { ...headers, "Content-Length": String(length), ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${size}` } : {}) };
      // HEAD gets the headers only (no git process is started for it).
      if (c.req.method === "HEAD" || length === 0) return new Response(null, { status, headers: responseHeaders });
      if (size <= LIMITS.rawBufferBytes) {
        // Small files go out whole, from memory: Bun then sends a Content-Length (it falls back to chunked encoding for streams).
        const data = (await rq.ctx.repos.git.run(["cat-file", "blob", entry.sha], { gitDir: rq.git.gitDir, maxOutputBytes: size + 1 })).stdout;
        return new Response((range ? data.subarray(range.start, range.end + 1) : data) as Uint8Array<ArrayBuffer>, { status, headers: responseHeaders });
      }
      return new Response(blobStream(rq.ctx.repos.git, rq.git.gitDir, entry.sha, range ?? undefined), { status, headers: responseHeaders });
    });
  });
}
