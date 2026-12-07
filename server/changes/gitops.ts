/**
 * Git operations behind merging: three-way merges without a working tree (`git merge-tree --write-tree`), replaying
 * commits for the rebase method, commit messages and ref helpers. Pure git, no database; callers check access first.
 */
import { HEADS, SHA_PATTERN, ZERO_SHA } from "../../shared/refs";
import { decode, GitError } from "../git/exec";
import { commitOf, getCommits, type RepoGit } from "../git/read";
import type { Identity } from "../git/store";
import { createCommit, updateRef } from "../git/write";

/** Bound on the conflicting paths reported. */
const MAX_CONFLICT_PATHS = 200;

export type TreeMerge = { kind: "clean"; tree: string } | { kind: "conflict"; conflicts: string[] } | { kind: "unrelated" };

/**
 * Merges two commits in memory (exit 0: clean, the merged tree is returned; exit 1: conflicts, the paths are
 * returned). With `base` the merge base is given (cherry-pick style); without it git finds one. The merged tree's
 * objects are written to the repository's object database (unreferenced, collected by gc).
 */
export async function mergeTree(r: RepoGit, ours: string, theirs: string, base?: string): Promise<TreeMerge> {
  for (const sha of [ours, theirs, base]) if (sha !== undefined && !SHA_PATTERN.test(sha)) throw new Error("mergeTree: full SHAs required");
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"];
  if (base) args.push(`--merge-base=${base}`);
  args.push("--end-of-options", ours, theirs);
  const result = await r.git.run(args, { gitDir: r.gitDir, okCodes: [0, 1, 128] });
  const parts = decode(result.stdout).split("\0").filter(Boolean);
  if (result.code === 0 && parts[0] && SHA_PATTERN.test(parts[0])) return { kind: "clean", tree: parts[0] };
  if (result.code === 1 && parts[0] && SHA_PATTERN.test(parts[0])) return { kind: "conflict", conflicts: [...new Set(parts.slice(1))].slice(0, MAX_CONFLICT_PATHS) };
  if (/unrelated histories/i.test(result.stderr)) return { kind: "unrelated" };
  throw new GitError(`git merge-tree failed (exit ${result.code}): ${result.stderr.trim().split("\n").slice(-2).join(" ")}`, "exit", result.code, result.stderr, args);
}

/** Commits reachable from head but not from base (all of head's history when base is null). */
export async function countNew(r: RepoGit, base: string | null, head: string): Promise<number> {
  for (const sha of [base, head]) if (sha && !SHA_PATTERN.test(sha)) throw new Error("countNew: full SHAs required");
  const range = base ? [`^${base}`, head] : [head];
  return Number((await r.git.text(["rev-list", "--count", "--end-of-options", ...range], { gitDir: r.gitDir })).trim()) || 0;
}

/** The message of a commit exactly as written (everything after the header block). */
export async function rawMessage(r: RepoGit, sha: string): Promise<string> {
  const out = await r.git.text(["cat-file", "commit", sha], { gitDir: r.gitDir });
  const split = out.indexOf("\n\n");
  return split < 0 ? "" : out.slice(split + 2);
}

/** The tip of a branch, or null. */
export function branchTip(r: RepoGit, branch: string): Promise<string | null> {
  return commitOf(r, HEADS + branch);
}

/**
 * Every server-managed head ref (merge requests and pull requests) of the repository with its commit, and whether that
 * commit is part of `tip`'s history: two git processes however many changes there are.
 */
export async function headRefStates(r: RepoGit, tip: string): Promise<Map<string, { sha: string; merged: boolean }>> {
  if (!SHA_PATTERN.test(tip)) throw new Error("headRefStates: a full SHA is required");
  const prefixes = ["refs/merge-requests/", "refs/pull/"];
  const all = await r.git.text(["for-each-ref", "--format=%(refname) %(objectname)", ...prefixes], { gitDir: r.gitDir });
  const merged = new Set((await r.git.text(["for-each-ref", `--merged=${tip}`, "--format=%(refname)", ...prefixes], { gitDir: r.gitDir })).split("\n").filter(Boolean));
  const states = new Map<string, { sha: string; merged: boolean }>();
  for (const line of all.split("\n")) {
    const [ref, sha] = line.split(" ");
    if (ref && sha) states.set(ref, { sha, merged: merged.has(ref) });
  }
  return states;
}

/** Points a ref at a commit whatever it pointed at before (the caller holds the repository's lock). */
export async function forceRef(r: RepoGit, ref: string, sha: string, reason = "git-mcp changes"): Promise<void> {
  const current = await commitOf(r, ref);
  if (current === sha) return;
  await updateRef(r, ref, sha, current ?? ZERO_SHA, reason);
}

/** Removes a ref when it exists (best effort, never throws). */
export async function dropRef(r: RepoGit, ref: string): Promise<void> {
  try {
    const current = await commitOf(r, ref);
    if (current) await updateRef(r, ref, ZERO_SHA, current, "git-mcp changes: cleanup");
  } catch {}
}

/** A git identity from a commit's recorded person, keeping git from refusing empty names or bad dates. */
export function personIdentity(person: { name: string; email: string; date: string }): Identity {
  const date = new Date(person.date);
  return { name: person.name.trim() || person.email || "unknown", email: person.email, date: Number.isNaN(date.getTime()) ? undefined : date };
}

// ---------------------------------------------------------------------------------------------------------------
// Rebase: replaying commits one by one.

export const REBASE_LIMIT = 100;

export type ReplayResult =
  | { ok: true; tip: string; replayed: number; dropped: number }
  | { ok: false; reason: "conflict"; commit: string; conflicts: string[] }
  | { ok: false; reason: "too_many"; count: number };

/**
 * Replays the commits of `head` that `onto` lacks on top of `onto`, oldest first, like `git rebase` does: merge
 * commits are dropped, commits that become empty are dropped, authors are kept, the committer is `committer`, and
 * commits that already sit on top of the new base are kept as they are (so a branch that is only ahead is simply
 * fast-forwarded). Returns the new tip. Rewritten commits are unreferenced until the caller moves a ref to the tip.
 */
export async function replay(r: RepoGit, onto: string, head: string, committer: Identity, limit = REBASE_LIMIT): Promise<ReplayResult> {
  const out = await r.git.text(["rev-list", "--reverse", "--topo-order", "--no-merges", "--end-of-options", `^${onto}`, head], { gitDir: r.gitDir });
  const list = out.split("\n").filter(Boolean);
  if (list.length > limit) return { ok: false, reason: "too_many", count: list.length };
  const commits = await getCommits(r, list);
  const known = new Map((await getCommits(r, [...new Set([onto, ...commits.flatMap((c) => c.parents)])])).map((c) => [c.sha, c]));
  let tip = onto;
  let tipTree = known.get(onto)?.tree ?? "";
  let replayed = 0;
  let dropped = 0;
  for (const commit of commits) {
    const parent = commit.parents[0];
    if (!parent) return { ok: false, reason: "conflict", commit: commit.sha, conflicts: [] };
    if (parent === tip) {
      tip = commit.sha;
      tipTree = commit.tree;
      replayed++;
      continue;
    }
    const merged = await mergeTree(r, tip, commit.sha, parent);
    if (merged.kind !== "clean") return { ok: false, reason: "conflict", commit: commit.sha, conflicts: merged.kind === "conflict" ? merged.conflicts : [] };
    if (merged.tree === tipTree && commit.tree !== known.get(parent)?.tree) {
      dropped++; // the target already has these changes
      continue;
    }
    tip = await createCommit(r, { tree: merged.tree, parents: [tip], message: await rawMessage(r, commit.sha), author: personIdentity(commit.author), committer });
    tipTree = merged.tree;
    replayed++;
  }
  return { ok: true, tip, replayed, dropped };
}
