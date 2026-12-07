/**
 * Mergeability: whether a change can merge, with which methods, and what stands in the way for the caller.
 * Git facts about a (target commit, head commit) pair never change, so they are cached in `change_mergeability`;
 * the caller-specific parts (role, approvals, required status checks, draft, state) are computed on every request.
 */
import type { CommitStatusState, Mergeability, MergeabilityStatus, MergeMethod, RepoRole } from "../../shared/types";
import { atLeast } from "../../shared/roles";
import type { Migration } from "../db";
import { type AppContext } from "../http";
import { isAncestor, repoGit } from "../git/read";
import { listProtections, protectionFor, type ProtectionRow, requiredChecksOf } from "../protections-core";
import type { RepoRow } from "../repos-core";
import { currentStates } from "../statuses-core";
import { type ChangeRow, allowedMethods, effectiveMergeRole, noun, reviewsOf, sourceRepoRow, verdicts, type Verdicts } from "./core";
import { branchTip, mergeTree, REBASE_LIMIT, replay } from "./gitops";

export const mergeabilityMigrations: Migration[] = [
  {
    name: "changes:001-mergeability-cache",
    up(db) {
      db.exec(`
        -- Merge facts of a (target commit, head commit) pair in a repository; they never change, so they are cached.
        CREATE TABLE change_mergeability (
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          target_sha TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          status TEXT NOT NULL,               -- mergeable | conflict | up_to_date | unrelated
          conflicts TEXT NOT NULL DEFAULT '[]',
          fast_forward INTEGER NOT NULL DEFAULT 0,
          rebase TEXT,                        -- ok | conflict | too_many; NULL: not computed
          computed_at TEXT NOT NULL,
          PRIMARY KEY (repo_id, target_sha, head_sha)
        ) WITHOUT ROWID;
        CREATE INDEX change_mergeability_computed ON change_mergeability(computed_at);
      `);
    },
  },
];

/** Cached facts older than this are forgotten (see pruneMergeability). */
const KEEP_DAYS = 30;

export function pruneMergeability(ctx: AppContext) {
  ctx.db.query("DELETE FROM change_mergeability WHERE computed_at < ?").run(new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString());
}

export interface Facts {
  status: "mergeable" | "conflict" | "up_to_date" | "unrelated";
  conflicts: string[];
  /** The target is an ancestor of the head: the target can simply move to the head. */
  fastForward: boolean;
  /** Whether replaying the commits onto the target works; null when not computed. */
  rebase: "ok" | "conflict" | "too_many" | null;
}

interface CacheRow {
  status: Facts["status"];
  conflicts: string;
  fast_forward: number;
  rebase: Facts["rebase"];
}

/** The identity of the throwaway commits made while checking whether a rebase works. */
const DRY_RUN = { name: "git-mcp", email: "noreply@git-mcp.invalid" };

/**
 * The merge facts of two commits of the repository (both must exist in it). `wantRebase` also decides whether
 * replaying the commits works (costly: one merge per commit, so only when the repository enables the rebase method).
 */
export async function getFacts(ctx: AppContext, repo: RepoRow, targetSha: string, headSha: string, wantRebase: boolean): Promise<Facts> {
  const { db } = ctx;
  const r = repoGit(ctx.repos, repo.id);
  const cached = db.query("SELECT status, conflicts, fast_forward, rebase FROM change_mergeability WHERE repo_id = ? AND target_sha = ? AND head_sha = ?").get(repo.id, targetSha, headSha) as CacheRow | null;
  let facts: Facts;
  if (cached) facts = { status: cached.status, conflicts: JSON.parse(cached.conflicts) as string[], fastForward: !!cached.fast_forward, rebase: cached.rebase };
  else {
    facts = await computeFacts(r, targetSha, headSha);
    db.query(
      `INSERT INTO change_mergeability (repo_id, target_sha, head_sha, status, conflicts, fast_forward, rebase, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, target_sha, head_sha) DO UPDATE SET status = excluded.status, conflicts = excluded.conflicts, fast_forward = excluded.fast_forward, rebase = excluded.rebase, computed_at = excluded.computed_at`,
    ).run(repo.id, targetSha, headSha, facts.status, JSON.stringify(facts.conflicts), facts.fastForward ? 1 : 0, facts.rebase, new Date().toISOString());
  }
  if (wantRebase && facts.rebase === null && (facts.status === "mergeable" || facts.status === "conflict")) {
    const result = await replay(r, targetSha, headSha, DRY_RUN, REBASE_LIMIT);
    facts.rebase = result.ok ? "ok" : result.reason;
    db.query("UPDATE change_mergeability SET rebase = ? WHERE repo_id = ? AND target_sha = ? AND head_sha = ?").run(facts.rebase, repo.id, targetSha, headSha);
  }
  return facts;
}

async function computeFacts(r: ReturnType<typeof repoGit>, targetSha: string, headSha: string): Promise<Facts> {
  if (await isAncestor(r, headSha, targetSha)) return { status: "up_to_date", conflicts: [], fastForward: false, rebase: null };
  const fastForward = await isAncestor(r, targetSha, headSha);
  const merged = await mergeTree(r, targetSha, headSha);
  if (merged.kind === "clean") return { status: "mergeable", conflicts: [], fastForward, rebase: fastForward ? "ok" : null };
  if (merged.kind === "conflict") return { status: "conflict", conflicts: merged.conflicts, fastForward: false, rebase: null };
  return { status: "unrelated", conflicts: [], fastForward: false, rebase: null };
}

// ---------------------------------------------------------------------------------------------------------------

export type BlockerKind = "state" | "archived" | "role" | "draft" | "approvals" | "checks" | "source" | "target" | "nothing" | "conflict" | "method";

export interface Blocker {
  kind: BlockerKind;
  message: string;
}

export interface Analysis {
  /** The target branch's current commit, null when the branch is gone. */
  targetSha: string | null;
  /** The source branch's current commit, null when the branch or the fork is gone. */
  sourceSha: string | null;
  /** The repository holding the source branch, null when the fork was deleted. */
  sourceRepo: RepoRow | null;
  facts: Facts | null;
  /** Enabled methods that work now. */
  methods: MergeMethod[];
  blockers: Blocker[];
  verdicts: Verdicts;
  protection: ProtectionRow | null;
  mergeability: Mergeability;
}

export interface Caller {
  /** The caller's access level on the target repository (role, or read through visibility); null: none. */
  level: RepoRole | null;
  signedIn: boolean;
}

const list = (items: string[], max = 5) => (items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} and ${items.length - max} more`);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What keeps a required status check from passing, for the blocker message. */
function checkProblem(context: string, state: CommitStatusState | undefined): string {
  const name = JSON.stringify(context);
  switch (state) {
    case undefined:
      return `${name} has not reported`;
    case "pending":
      return `${name} is pending`;
    case "running":
      return `${name} is still running`;
    case "failure":
      return `${name} failed`;
    case "error":
      return `${name} reported an error`;
    case "cancelled":
      return `${name} was cancelled`;
    default:
      return `${name} has not succeeded`;
  }
}

/** Why the method cannot be used, or null when it can (callers have checked that the change is open). */
export function methodProblem(method: MergeMethod, repo: RepoRow, facts: Facts | null, kind: ChangeRow["kind"]): string | null {
  if (!allowedMethods(repo).includes(method)) return `The ${method.replace("_", "-")} merge method is not enabled for this repository (enabled: ${allowedMethods(repo).map((m) => m.replace("_", "-")).join(", ")}).`;
  if (!facts || facts.status === "up_to_date") return null;
  switch (method) {
    case "merge":
    case "squash":
      if (facts.status === "conflict") return `The branches conflict in ${list(facts.conflicts)}; resolve the conflicts locally and push.`;
      if (facts.status === "unrelated") return "The branches have no common history.";
      return null;
    case "fast_forward":
      return facts.fastForward ? null : `Fast-forward is not possible: the target branch has commits that the source branch lacks. Update the source branch first, or use another merge method.`;
    case "rebase":
      if (facts.rebase === "ok") return null;
      if (facts.rebase === "too_many") return `Rebasing is offered for up to ${REBASE_LIMIT} commits; use another merge method.`;
      if (facts.rebase === "conflict") return `The commits of this ${noun(kind)} cannot be rebased onto the target branch because of conflicts.`;
      return "Rebasing is not possible right now.";
  }
}

/**
 * Everything about the mergeability of a change for one caller. Does not change anything.
 * `change.head_sha` is the head used (its objects live in the target repository).
 */
export async function analyze(ctx: AppContext, repo: RepoRow, change: ChangeRow, caller: Caller): Promise<Analysis> {
  const { db } = ctx;
  const protection = protectionFor(db, repo.id, change.target_branch, listProtections(db, repo.id));
  const v = verdicts(db, repo, change.author_id, reviewsOf(db, change.id));
  const target = repoGit(ctx.repos, repo.id);
  const targetSha = await branchTip(target, change.target_branch);
  const sourceRepo = sourceRepoRow(db, repo, change);
  const sourceSha = sourceRepo && ctx.repos.exists(sourceRepo.id) ? await branchTip(repoGit(ctx.repos, sourceRepo.id), change.source_branch) : null;
  const open = change.state === "open";
  const methodsAllowed = allowedMethods(repo);

  let facts: Facts | null = null;
  if (change.state !== "merged" && targetSha) facts = await getFacts(ctx, repo, targetSha, change.head_sha, open && methodsAllowed.includes("rebase"));

  const methods: MergeMethod[] = [];
  if (open && facts && sourceSha && facts.status !== "up_to_date") for (const method of methodsAllowed) if (!methodProblem(method, repo, facts, change.kind)) methods.push(method);

  const blockers: Blocker[] = [];
  const add = (kind: BlockerKind, message: string) => blockers.push({ kind, message });
  const name = noun(change.kind);
  if (change.state === "merged") add("state", `This ${name} was already merged.`);
  else if (change.state === "closed") add("state", `This ${name} is closed; reopen it to merge it.`);
  if (repo.archived_at) add("archived", "The repository is archived and read-only.");
  const needed = effectiveMergeRole(protection);
  if (!caller.signedIn) add("role", "Sign in to merge.");
  else if (!atLeast(caller.level, needed)) add("role", `Merging into ${change.target_branch} requires the ${needed} role on this repository.`);
  if (change.draft && open) add("draft", `This ${name} is a draft. Mark it as ready for review before merging.`);
  const required = protection?.required_approvals ?? 0;
  if (open && required > v.approvedBy.length) add("approvals", `${change.target_branch} requires ${plural(required, "approval")} from people with write access; this ${name} has ${v.approvedBy.length}.`);
  // Required status checks: the current status of each context on the head commit, as reported in this (the target)
  // repository, must be success. Statuses reported to a fork never count.
  const requiredChecks = protection ? requiredChecksOf(protection) : [];
  if (open && requiredChecks.length) {
    const states = currentStates(db, repo.id, change.head_sha);
    const failing = requiredChecks.filter((context) => states.get(context) !== "success");
    if (failing.length)
      add(
        "checks",
        `${change.target_branch} requires the status ${requiredChecks.length === 1 ? "check" : "checks"} ${list(requiredChecks.map((context) => JSON.stringify(context)))} to succeed on the head commit; ${list(failing.map((context) => checkProblem(context, states.get(context))))}.`,
      );
  }
  if (open) {
    if (!sourceRepo) add("source", "The source repository was deleted.");
    else if (!sourceSha) add("source", `The source branch ${change.source_branch} no longer exists.`);
    if (!targetSha) add("target", `The target branch ${change.target_branch} no longer exists.`);
    if (facts?.status === "up_to_date") add("nothing", "There is nothing to merge: the target branch already contains every commit of the source branch.");
    if (facts && (facts.status === "mergeable" || facts.status === "conflict" || facts.status === "unrelated") && sourceSha && methods.length === 0) {
      if (facts.status === "conflict") add("conflict", `The source and target branches conflict in ${list(facts.conflicts) || "some files"}. Resolve the conflicts locally, push, and try again.`);
      else if (facts.status === "unrelated") add("conflict", "The source and target branches have no common history.");
      else add("method", methodsAllowed.length === 1 ? (methodProblem(methodsAllowed[0]!, repo, facts, change.kind) ?? "No merge method can be used right now.") : "None of the merge methods enabled for this repository can be used right now.");
    }
  }

  let status: MergeabilityStatus;
  if (change.state === "merged") status = "up_to_date";
  else if (!sourceSha) status = "source_missing";
  else if (!targetSha || !facts) status = "target_missing";
  else status = facts.status === "unrelated" ? "conflict" : facts.status;

  return {
    targetSha,
    sourceSha,
    sourceRepo,
    facts,
    methods,
    blockers,
    verdicts: v,
    protection,
    mergeability: {
      status,
      conflicts: status === "conflict" ? (facts?.conflicts ?? []) : [],
      methods,
      blockers: blockers.map((b) => b.message),
      targetSha,
      headSha: change.head_sha,
    },
  };
}
