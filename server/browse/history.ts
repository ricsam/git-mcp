/**
 * History: the commit list, commit detail with its diff, comparisons (also against a branch of a fork) and blame.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { branchRef, HEADS, SHA_PATTERN } from "../../shared/refs";
import type { BlameRange, BlameResponse, CommitDetail, CompareResult, DiffResult, GitPerson, ResolvedRef } from "../../shared/types";
import { assertRepoLevel } from "../access";
import type { DB } from "../db";
import { GitError } from "../git/exec";
import { aheadBehind, commitDiff, commitOf, commitsBetween, compareCommits, diff as gitDiff, type DiffLimits, getCommit, isBinary, log, mergeBase, readBlob, type RepoGit, repoGit, resolveRef } from "../git/read";
import { fetchFromRepo } from "../git/write";
import { type App, fail, queryParams } from "../http";
import { findRepo, getRepo, type RepoRow } from "../repos-core";
import {
  attachPersonUsers,
  attachUsers,
  cleanPathParam,
  cursorOffset,
  cursorParam,
  decodeCursor,
  encodeCursor,
  flagParam,
  guarded,
  heavy,
  isEmptyRepo,
  limitParam,
  loadRepo,
  optionalText,
  pathText,
  plainParam,
  refNotFound,
  type RepoRequest,
  resolveParam,
} from "./common";
import { LIMITS } from "./limits";
import { fileAt } from "./tree";
import { refTip } from "./refs";

const base = "/api/repos/:owner/:repo";

const defaultLimits = (): DiffLimits => ({ maxFiles: LIMITS.diffFiles, maxLines: LIMITS.diffLines, maxFileLines: LIMITS.diffFileLines, maxPatchBytes: LIMITS.diffPatchBytes });

/**
 * The diff of one file between two commits (`from` null: against the empty tree), with relaxed limits so that files left
 * without a patch by the whole-diff limits can be loaded one by one. A rename needs both of its paths in the pathspec,
 * or git would report an addition: the path (new or old) is looked up in the whole diff first, without patches.
 */
async function singleFileDiff(git: RepoGit, from: string | null, to: string, path: string, ignoreWhitespace: boolean): Promise<DiffResult> {
  const overview = await gitDiff(git, from, to, { ignoreWhitespace, limits: { maxFiles: 1_000_000, maxLines: 0, maxFileLines: 0 } });
  const file = overview.files.find((f) => f.path === path || f.oldPath === path);
  return gitDiff(git, from, to, {
    paths: file ? [...new Set([file.oldPath, file.path])] : [path],
    ignoreWhitespace,
    limits: { maxFiles: 10, maxLines: LIMITS.singleFileDiffLines, maxFileLines: LIMITS.singleFileDiffFileLines, maxPatchBytes: LIMITS.singleFileDiffPatchBytes },
  });
}

/** A date query parameter (ISO 8601, or unix seconds) as the `@seconds` form git understands. */
function gitDate(name: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  plainParam(`since/until (${name})`, raw);
  const seconds = /^\d{9,11}$/.test(raw) ? Number(raw) : Date.parse(raw) / 1000;
  if (!Number.isFinite(seconds)) throw fail.invalid(`Invalid ${name} date; use an ISO 8601 date such as 2024-01-31 or 2024-01-31T12:00:00Z`);
  return `@${Math.floor(seconds)}`;
}

/** The branches (default branch first) that contain a commit, bounded in number and time. */
async function branchesContaining(rq: RepoRequest, sha: string): Promise<string[]> {
  try {
    const out = await rq.ctx.repos.git.text(["for-each-ref", `--contains=${sha}`, "--format=%(refname)", HEADS], { gitDir: rq.git.gitDir, timeoutMs: LIMITS.containingMs });
    const names = out.split("\n").filter(Boolean).map((ref) => ref.slice(HEADS.length));
    names.sort((a, b) => Number(b === rq.repo.default_branch) - Number(a === rq.repo.default_branch) || (a < b ? -1 : a > b ? 1 : 0));
    return names.slice(0, LIMITS.containingBranches);
  } catch (error) {
    if (error instanceof GitError) return [];
    throw error;
  }
}

/** The root of a repository's fork network: follow `fork_of_id` upwards. */
export function forkRoot(db: DB, repo: RepoRow): string {
  let current = repo;
  const seen = new Set<string>();
  while (current.fork_of_id && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = getRepo(db, current.fork_of_id);
    if (!parent) break;
    current = parent;
  }
  return current.id;
}

/** Where the throwaway repositories of comparisons with forks live (removed after use; leftovers are removed at startup). */
export const compareScratchDir = (dataDir: string) => join(dataDir, "tmp", "compare");

const TEMP_REFS = "refs/git-mcp/compare/";

/**
 * Compares against a fork: the head ref of a readable fork in the same fork network is fetched (with fetchFromRepo, into
 * a unique temporary ref) into a throwaway repository that borrows this repository's objects, and `use` runs against
 * that repository. Neither refs nor objects of the fork ever reach this repository, and the throwaway repository is
 * always removed. `use` gets the repository to read from and the resolved head.
 */
async function withForkHead<T>(rq: RepoRequest, headRepoName: string, headSpec: string | undefined, use: (git: RepoGit, head: ResolvedRef) => Promise<T>): Promise<T> {
  const { db } = rq.ctx;
  const [owner, name, ...extra] = headRepoName.split("/");
  if (!owner || !name || extra.length) throw fail.invalid("headRepo must be <owner>/<name>");
  const row = findRepo(db, owner, name);
  if (!row) throw fail.notFound("Repository not found");
  assertRepoLevel(db, rq.p, row, "read");
  if (forkRoot(db, row) !== forkRoot(db, rq.repo)) throw fail.invalid(`${headRepoName} is not in the same fork network as this repository`);
  const headGit: RepoGit = repoGit(rq.ctx.repos, row.id);
  const resolved = headSpec
    ? await resolveRef(headGit, headSpec)
    : await (async () => {
        const sha = await commitOf(headGit, branchRef(row.default_branch));
        return sha ? ({ spec: row.default_branch, kind: "branch", name: row.default_branch, sha } as ResolvedRef) : null;
      })();
  if (!resolved) throw fail.notFound(`Ref not found in ${headRepoName}`);
  if (row.id === rq.repo.id) return use(rq.git, resolved);

  const root = compareScratchDir(rq.ctx.config.dataDir);
  const dir = join(root, `${crypto.randomUUID()}.git`);
  try {
    await mkdir(root, { recursive: true });
    await rq.ctx.repos.git.run(["init", "--bare", "--quiet", "--template=", dir]);
    await writeFile(join(dir, "objects", "info", "alternates"), `${join(rq.git.gitDir, "objects")}\n`);
    const scratch: RepoGit = { git: rq.ctx.repos.git, gitDir: dir };
    const tempRef = `${TEMP_REFS}${crypto.randomUUID()}`;
    const sourceDir = rq.ctx.repos.path(row.id);
    const sha =
      resolved.kind === "commit"
        ? await fetchCommit(scratch, sourceDir, resolved.sha, tempRef)
        : await fetchFromRepo(scratch, sourceDir, resolved.kind === "tag" ? `refs/tags/${resolved.name}` : `refs/heads/${resolved.name}`, tempRef);
    if (!sha) throw fail.notFound(`Ref not found in ${headRepoName}`);
    return await use(scratch, { ...resolved, sha });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Fetches one commit (by full SHA) of another repository on this server into `tempRef` of `target`. */
async function fetchCommit(target: RepoGit, sourceDir: string, sha: string, tempRef: string): Promise<string | null> {
  const result = await target.git.run(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--end-of-options", sourceDir, `+${sha}:${tempRef}`], {
    gitDir: target.gitDir,
    okCodes: [0, 1, 128],
    timeoutMs: LIMITS.fetchMs,
  });
  return result.code === 0 ? await refTip(target, tempRef) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Blame

interface BlameCommit {
  author: string;
  email: string;
  time: number;
  summary: string;
}

interface BlameRun {
  sha: string;
  /** First line (1-based) and number of lines. */
  startLine: number;
  lineCount: number;
}

/**
 * Parses `git blame --porcelain`: per file line a header, the commit's metadata (the first time the commit appears) and
 * the TAB-prefixed line itself. Consecutive lines of the same commit form one run.
 */
export function parseBlame(out: string): { runs: BlameRun[]; lines: string[]; commits: Map<string, BlameCommit> } {
  const commits = new Map<string, BlameCommit>();
  const lines: string[] = [];
  const runs: BlameRun[] = [];
  const records = out.split("\n");
  let i = 0;
  while (i < records.length) {
    const header = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(records[i]!);
    if (!header) {
      i++;
      continue;
    }
    const sha = header[1]!;
    const finalLine = Number(header[2]);
    i++;
    const meta: Record<string, string> = {};
    while (i < records.length && !records[i]!.startsWith("\t")) {
      const line = records[i]!;
      const space = line.indexOf(" ");
      meta[space < 0 ? line : line.slice(0, space)] = space < 0 ? "" : line.slice(space + 1);
      i++;
    }
    if (i >= records.length) break;
    lines.push(records[i]!.slice(1));
    i++;
    if (!commits.has(sha)) {
      commits.set(sha, {
        author: meta.author ?? "",
        email: (meta["author-mail"] ?? "").replace(/^<|>$/g, ""),
        time: Number(meta["author-time"] ?? 0),
        summary: meta.summary ?? "",
      });
    }
    const last = runs[runs.length - 1];
    if (last && last.sha === sha && last.startLine + last.lineCount === finalLine) last.lineCount++;
    else runs.push({ sha, startLine: finalLine, lineCount: 1 });
  }
  return { runs, lines, commits };
}

export function registerHistoryRoutes(app: App) {
  // ---- commit list ----------------------------------------------------------------------------------------------
  app.get(`${base}/commits`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(
      c,
      z.object({ ref: optionalText(400), path: pathText, author: optionalText(200), since: optionalText(100), until: optionalText(100), cursor: cursorParam, limit: limitParam(30, 100) }),
    );
    const path = cleanPathParam(query.path);
    const since = gitDate("since", query.since);
    const until = gitDate("until", query.until);
    const cursor = decodeCursor(query.cursor);
    return guarded(async () => {
      let from: string;
      let skip = 0;
      if (cursor) {
        // A cursor pins the starting commit, so pages stay consistent while the branch moves on.
        if (typeof cursor.s !== "string" || !SHA_PATTERN.test(cursor.s) || !(await commitOf(rq.git, cursor.s))) throw fail.invalid("Invalid cursor");
        from = cursor.s;
        skip = cursorOffset(cursor);
      } else {
        from = (await resolveParam(rq, query.ref)).sha;
      }
      const { commits, hasMore } = await log(rq.git, { from, path, skip, limit: query.limit, author: query.author, since, until });
      return c.json({ items: attachUsers(rq.ctx.db, commits), nextCursor: hasMore ? encodeCursor({ s: from, o: skip + query.limit }) : null });
    });
  });

  // ---- commit detail --------------------------------------------------------------------------------------------
  app.get(`${base}/commits/:sha`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ path: pathText, w: flagParam }));
    const path = cleanPathParam(query.path);
    return guarded(() => heavy(async () => {
      const resolved = await resolveRef(rq.git, plainParam("The commit", c.req.param("sha") ?? ""));
      if (!resolved) throw (await isEmptyRepo(rq)) ? await refNotFound(rq) : fail.notFound("Commit not found");
      const commit = await getCommit(rq.git, resolved.sha);
      if (!commit) throw fail.notFound("Commit not found");
      const diff = path ? await singleFileDiff(rq.git, commit.parents[0] ?? null, commit.sha, path, query.w) : await commitDiff(rq.git, commit, { ignoreWhitespace: query.w, limits: defaultLimits() });
      attachUsers(rq.ctx.db, [commit]);
      const body: CommitDetail = { commit, diff, branches: await branchesContaining(rq, commit.sha) };
      return c.json(body);
    }));
  });

  // ---- compare --------------------------------------------------------------------------------------------------
  app.get(`${base}/compare`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ base: optionalText(400), head: optionalText(400), headRepo: optionalText(300), path: pathText, w: flagParam }));
    const path = cleanPathParam(query.path);
    return guarded(() => heavy(async () => {
      const baseRef = await resolveParam(rq, query.base);
      const compare = async (git: RepoGit, head: ResolvedRef): Promise<CompareResult> => {
        if (!path) {
          const result = await compareCommits(git, baseRef.sha, head.sha, { ignoreWhitespace: query.w, limits: defaultLimits(), commitLimit: LIMITS.compareCommits });
          attachUsers(rq.ctx.db, result.commits);
          return {
            base: baseRef,
            head,
            mergeBase: result.mergeBase,
            aheadBy: result.aheadBy,
            behindBy: result.behindBy,
            commits: result.commits,
            commitsTruncated: result.commitsTotal > result.commits.length,
            diff: result.diff,
          };
        }
        // ?path=: the same answer, but the diff holds just that file (with relaxed limits).
        const [base, counts, between] = await Promise.all([mergeBase(git, baseRef.sha, head.sha), aheadBehind(git, baseRef.sha, head.sha), commitsBetween(git, baseRef.sha, head.sha, LIMITS.compareCommits)]);
        attachUsers(rq.ctx.db, between.commits);
        return {
          base: baseRef,
          head,
          mergeBase: base,
          aheadBy: counts.ahead,
          behindBy: counts.behind,
          commits: between.commits,
          commitsTruncated: between.total > between.commits.length,
          diff: await singleFileDiff(git, base ?? baseRef.sha, head.sha, path, query.w),
        };
      };
      if (query.headRepo) return c.json(await withForkHead(rq, query.headRepo, query.head, compare));
      return c.json(await compare(rq.git, await resolveParam(rq, query.head)));
    }));
  });

  // ---- blame ----------------------------------------------------------------------------------------------------
  app.get(`${base}/blame`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ ref: optionalText(400), path: pathText }));
    const path = cleanPathParam(query.path, true);
    return guarded(() => heavy(async () => {
      const ref = await resolveParam(rq, query.ref);
      const entry = await fileAt(rq, ref.sha, path);
      if (entry.type !== "blob") throw fail.invalid("Only regular files can be blamed", { reason: "not_a_file" });
      if ((entry.size ?? 0) > LIMITS.blobTextBytes) throw fail.invalid("This file is too large to blame", { reason: "too_large", size: entry.size });
      const blob = await readBlob(rq.git, entry.sha, LIMITS.blobTextBytes);
      if (!blob || blob.truncated) throw fail.invalid("This file is too large to blame", { reason: "too_large", size: entry.size });
      if (isBinary(blob.data)) throw fail.invalid("Binary files cannot be blamed", { reason: "binary" });
      // In a bare repository git reads HEAD:.mailmap on its own, and the repository could rename its authors with it: blame
      // shows the names and emails the commits carry, as the commit list does.
      const out = await rq.ctx.repos.git.text(["blame", "--porcelain", ref.sha, "--", path], {
        gitDir: rq.git.gitDir,
        timeoutMs: LIMITS.blameMs,
        config: { "mailmap.blob": "refs/git-mcp/no-mailmap:.mailmap", "mailmap.file": "/dev/null" },
      });
      const parsed = parseBlame(out);
      const ranges: BlameRange[] = parsed.runs.map((run) => {
        const info = parsed.commits.get(run.sha)!;
        const author: GitPerson = { name: info.author, email: info.email, date: new Date(info.time * 1000).toISOString() };
        return { commit: { sha: run.sha, shortSha: run.sha.slice(0, 7), subject: info.summary, author }, startLine: run.startLine, lineCount: run.lineCount };
      });
      attachPersonUsers(rq.ctx.db, ranges.map((range) => range.commit.author));
      const body: BlameResponse = { ref, path, ranges, lines: parsed.lines };
      return c.json(body);
    }));
  });
}
