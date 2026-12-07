/** Branch protection lookups shared by the push hooks (server/git), merging (server/changes) and the repos API. */
import type { BranchProtection, RepoRole } from "../shared/types";
import { branchOf, matchesPattern, patternSpecificity, refNameProblem, tagOf, ZERO_SHA } from "../shared/refs";
import { atLeast } from "../shared/roles";
import type { DB } from "./db";
import type { RepoRow } from "./repos-core";

export interface ProtectionRow {
  id: string;
  repo_id: string;
  pattern: string;
  push_role: RepoRole | "nobody";
  merge_role: RepoRole;
  allow_force_push: number;
  allow_deletion: number;
  required_approvals: number;
  dismiss_stale_approvals: number;
  /** JSON array of commit status contexts (see requiredChecksOf). */
  required_status_checks: string;
  created_at: string;
  updated_at: string;
}

export function listProtections(db: DB, repoId: string): ProtectionRow[] {
  return db.query("SELECT * FROM branch_protections WHERE repo_id = ? ORDER BY pattern").all(repoId) as ProtectionRow[];
}

/** The rule that applies to a branch: the most specific matching pattern (exact names beat wildcards), or null. */
export function protectionFor(db: DB, repoId: string, branch: string, rows = listProtections(db, repoId)): ProtectionRow | null {
  let best: ProtectionRow | null = null;
  for (const row of rows) {
    if (!matchesPattern(row.pattern, branch)) continue;
    if (!best || patternSpecificity(row.pattern) > patternSpecificity(best.pattern)) best = row;
  }
  return best;
}

/** The commit status contexts a rule requires to succeed before merging (an empty list when the stored value is odd). */
export function requiredChecksOf(row: Pick<ProtectionRow, "required_status_checks">): string[] {
  try {
    const value: unknown = JSON.parse(row.required_status_checks ?? "[]");
    return Array.isArray(value) ? value.filter((context): context is string => typeof context === "string") : [];
  } catch {
    return [];
  }
}

export function toBranchProtection(row: ProtectionRow): BranchProtection {
  return {
    id: row.id,
    pattern: row.pattern,
    pushRole: row.push_role,
    mergeRole: row.merge_role,
    allowForcePush: !!row.allow_force_push,
    allowDeletion: !!row.allow_deletion,
    requiredApprovals: row.required_approvals,
    dismissStaleApprovals: !!row.dismiss_stale_approvals,
    requiredStatusChecks: requiredChecksOf(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RefUpdateCheck {
  /** Full ref name. */
  ref: string;
  /** ZERO_SHA when the ref is created. */
  oldSha: string;
  /** ZERO_SHA when the ref is deleted. */
  newSha: string;
  /** The update is not a fast-forward (the caller computes this with isAncestor(oldSha, newSha)). */
  forced: boolean;
}

/**
 * Why someone with `level` on the repository may not make this ref update, or null when it is allowed. The single
 * rule set for git pushes (pre-receive hook), the commit and branch APIs, and merges (viaMerge: the merge role was
 * checked by the caller, so the branch's push role does not apply).
 * - Only branches and tags; refs/merge-requests/*, refs/pull/* and everything else are server-managed.
 * - write is needed for any update; archived repositories refuse all.
 * - The default branch cannot be deleted.
 * - Protected branches: push role ("nobody": only merges), no force pushes or deletions unless the rule allows them.
 * - Tags: write may create, maintain may move or delete.
 */
export function refUpdateProblem(db: DB, repo: RepoRow, level: RepoRole | null, update: RefUpdateCheck, opts: { viaMerge?: boolean; rules?: ProtectionRow[] } = {}): string | null {
  if (repo.archived_at) return "This repository is archived and read-only";
  const branch = branchOf(update.ref);
  const tag = tagOf(update.ref);
  if (branch === null && tag === null) return `${update.ref} cannot be pushed: only branches (refs/heads/*) and tags (refs/tags/*) can`;
  if (!atLeast(level, "write")) return "You need write access to this repository to push";
  const creating = update.oldSha === ZERO_SHA;
  const deleting = update.newSha === ZERO_SHA;
  if (branch !== null) {
    const problem = refNameProblem(branch);
    if (problem && !deleting) return `Invalid branch name ${JSON.stringify(branch)}: ${problem}`;
    if (deleting && branch === repo.default_branch) return `The default branch ${branch} cannot be deleted`;
    const rule = protectionFor(db, repo.id, branch, opts.rules);
    if (rule) {
      const label = rule.pattern === branch ? `Branch ${branch} is protected` : `Branch ${branch} is protected by ${rule.pattern}`;
      if (deleting && !rule.allow_deletion) return `${label}: it cannot be deleted`;
      if (!creating && !deleting && update.forced && !rule.allow_force_push) return `${label}: force pushes are not allowed`;
      if (!opts.viaMerge && !deleting) {
        if (rule.push_role === "nobody") return `${label}: changes must be merged through a merge or pull request`;
        if (!atLeast(level, rule.push_role)) return `${label}: pushing requires the ${rule.push_role} role`;
      }
      if (deleting && !atLeast(level, rule.push_role === "nobody" ? "admin" : rule.push_role)) return `${label}: deleting it requires a higher role`;
    }
    return null;
  }
  const problem = refNameProblem(tag!);
  if (problem && !deleting) return `Invalid tag name ${JSON.stringify(tag)}: ${problem}`;
  if (!creating && !atLeast(level, "maintain")) return "Only maintainers can move or delete tags";
  return null;
}
