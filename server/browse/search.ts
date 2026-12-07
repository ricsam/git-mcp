/**
 * Code search with `git grep` (fixed strings, case-insensitive, binary files skipped): inside one repository at a ref,
 * and across the repositories the caller can read (their default branches, most recently pushed first). Every search is
 * bounded in hits, output and time; unreadable repositories are never searched.
 */
import { z } from "zod";
import { branchRef } from "../../shared/refs";
import type { CodeSearchHit, CodeSearchResult } from "../../shared/types";
import { principal, readableReposSql } from "../access";
import { commitOf, type RepoGit, repoGit } from "../git/read";
import { type App, type AppContext, fail, queryParams } from "../http";
import { repoFullName, type RepoRow } from "../repos-core";
import { cleanPathParam, guarded, limitParam, loadRepo, mapLimit, optionalText, pathText, resolveParam, Semaphore } from "./common";
import { LIMITS } from "./limits";
import { streamGit } from "./stream";

/** `git grep` processes running at once (all requests together); a few more wait, the rest are refused. */
export const grepSlots = new Semaphore(LIMITS.searchConcurrent, 32);

/** The search text: 1..searchQuery characters, no control characters (a line break would start a second pattern). */
export function searchText(raw: string | undefined): string {
  const text = raw ?? "";
  if (!text.trim()) throw fail.invalid("Enter something to search for (q)");
  if (text.length > LIMITS.searchQuery) throw fail.invalid(`The search text can have at most ${LIMITS.searchQuery} characters`);
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(text)) throw fail.invalid("The search text cannot contain line breaks or control characters");
  return text;
}

/** A matching line for display: trimmed, and cut to a window around the match when it is very long. */
export function previewOf(line: string, query: string): string {
  const text = line.replace(/\r$/, "").trim();
  const max = LIMITS.searchPreview;
  if (text.length <= max) return text;
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, Math.min(text.length - max, (at < 0 ? 0 : at) - 60));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + max)}${start + max < text.length ? "…" : ""}`;
}

export interface GrepOptions {
  ctx: AppContext;
  git: RepoGit;
  /** The commit to search. */
  sha: string;
  query: string;
  /** A directory or file to restrict the search to (cleanPath'd; "" for everything). */
  path: string;
  limit: number;
  /** What the hits call the ref (branch, tag or SHA). */
  refName: string;
  repo: { id: string; fullName: string };
}

/** Searches one commit. Stops reading as soon as limit + 1 hits are known, and when the byte or time budget runs out. */
export async function grepCommit(options: GrepOptions): Promise<CodeSearchResult> {
  const release = await grepSlots.acquire();
  try {
    const hits: CodeSearchHit[] = [];
    let truncated = false;
    const args = ["grep", "-n", "-I", "-i", "-F", "-z", "--no-color", `--max-count=${LIMITS.searchPerFile}`, "-e", options.query, options.sha];
    if (options.path) args.push("--", options.path);
    const decode = new TextDecoder();
    let buffer = "";
    const prefix = `${options.sha}:`;
    // Reads the complete records of the buffer: <sha>:<path> NUL <line> NUL <text> LF (the text may contain NUL bytes: a file
    // counts as binary by its first 8000 bytes only). Returns true once there are more hits than the limit.
    const consume = (): boolean => {
      let pos = 0;
      let done = false;
      while (!done) {
        const first = buffer.indexOf("\0", pos);
        const second = first < 0 ? -1 : buffer.indexOf("\0", first + 1);
        const end = second < 0 ? -1 : buffer.indexOf("\n", second + 1);
        if (end < 0) break;
        const file = buffer.slice(pos, first);
        const line = Number(buffer.slice(first + 1, second));
        const text = buffer.slice(second + 1, end);
        pos = end + 1;
        if (!Number.isInteger(line)) continue;
        if (hits.length >= options.limit) {
          truncated = true;
          done = true;
        } else hits.push({ repo: options.repo, ref: options.refName, path: file.startsWith(prefix) ? file.slice(prefix.length) : file, line, preview: previewOf(text, options.query) });
      }
      buffer = buffer.slice(pos);
      return done;
    };
    const result = await streamGit(
      options.ctx.repos.git,
      args,
      { gitDir: options.git.gitDir, timeoutMs: LIMITS.searchMs, maxBytes: LIMITS.searchBytes },
      (chunk) => {
        buffer += decode.decode(chunk, { stream: true });
        return consume();
      },
    );
    if (result.timedOut || (result.stoppedEarly && !truncated)) truncated = true;
    if (!result.timedOut && !result.stoppedEarly && result.code !== 0 && result.code !== 1) throw new Error(`git grep failed (${result.code}): ${result.stderr.slice(0, 300)}`);
    return { hits, truncated };
  } finally {
    release();
  }
}

export function registerSearchRoutes(app: App, ctx: AppContext) {
  // ---- one repository -------------------------------------------------------------------------------------------
  app.get("/api/repos/:owner/:repo/search", async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ q: z.string().max(2000).optional(), ref: optionalText(400), path: pathText, limit: limitParam(LIMITS.searchDefaultHits, LIMITS.searchHits) }));
    const text = searchText(query.q);
    const path = cleanPathParam(query.path);
    return guarded(async () => {
      // A repository without commits has nothing to find (rather than "ref not found").
      if (!query.ref && !(await commitOf(rq.git, branchRef(rq.repo.default_branch)))) return c.json({ hits: [], truncated: false } satisfies CodeSearchResult);
      const ref = await resolveParam(rq, query.ref);
      const result = await grepCommit({ ctx, git: rq.git, sha: ref.sha, query: text, path, limit: query.limit, refName: ref.kind === "commit" ? ref.sha : ref.name, repo: { id: rq.repo.id, fullName: repoFullName(ctx.db, rq.repo) } });
      return c.json(result);
    });
  });

  // ---- across repositories --------------------------------------------------------------------------------------
  app.get("/api/search/code", async (c) => {
    const p = principal(c);
    const query = queryParams(c, z.object({ q: z.string().max(2000).optional(), limit: limitParam(LIMITS.searchDefaultHits, LIMITS.searchHits) }));
    const text = searchText(query.q);
    return guarded(async () => {
      const filter = readableReposSql(ctx.db, p, "r");
      const rows = ctx.db
        .query(`SELECT r.* FROM repositories r WHERE ${filter.sql} AND r.is_empty = 0 ORDER BY r.pushed_at IS NULL, r.pushed_at DESC, r.updated_at DESC, r.id LIMIT ?`)
        .all(...filter.params, LIMITS.searchRepos + 1) as RepoRow[];
      const candidates = rows.slice(0, LIMITS.searchRepos);
      let truncated = rows.length > candidates.length;
      const deadline = Date.now() + LIMITS.searchTotalMs;
      const hits: CodeSearchHit[] = [];
      // Repositories are searched a few at a time, but their hits are merged in order (most recently pushed first).
      for (let i = 0; i < candidates.length; i += LIMITS.searchConcurrent) {
        if (Date.now() >= deadline) {
          truncated = true;
          break;
        }
        const batch = candidates.slice(i, i + LIMITS.searchConcurrent);
        const results = await mapLimit(batch, LIMITS.searchConcurrent, async (repo): Promise<CodeSearchResult> => {
          const git = repoGit(ctx.repos, repo.id);
          const sha = await commitOf(git, branchRef(repo.default_branch));
          if (!sha) return { hits: [], truncated: false };
          return grepCommit({ ctx, git, sha, query: text, path: "", limit: query.limit, refName: repo.default_branch, repo: { id: repo.id, fullName: repoFullName(ctx.db, repo) } });
        });
        for (const result of results) {
          if (result.truncated) truncated = true;
          for (const hit of result.hits) {
            if (hits.length >= query.limit) truncated = true;
            else hits.push(hit);
          }
        }
        if (hits.length >= query.limit) {
          // Enough: later repositories are not searched, so there may be more.
          if (i + batch.length < candidates.length) truncated = true;
          break;
        }
      }
      return c.json({ hits, truncated } satisfies CodeSearchResult);
    });
  });
}
