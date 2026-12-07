import type { RepoRole } from "./types";

/**
 * One ladder of roles for repositories and group memberships: read < write < maintain < admin.
 * A group member's role applies to every repository in the group's namespace.
 */
export const REPO_ROLES: readonly RepoRole[] = ["read", "write", "maintain", "admin"] as const;

const RANK: Record<RepoRole, number> = { read: 1, write: 2, maintain: 3, admin: 4 };

export function roleRank(role: RepoRole | null | undefined): number {
  return role ? RANK[role] : 0;
}

/** Whether `role` is at least `minimum` (null never is). */
export function atLeast(role: RepoRole | null | undefined, minimum: RepoRole): boolean {
  return roleRank(role) >= RANK[minimum];
}

/** The higher of two roles. */
export function maxRole(a: RepoRole | null | undefined, b: RepoRole | null | undefined): RepoRole | null {
  return roleRank(a) >= roleRank(b) ? (a ?? null) : (b ?? null);
}

export function isRepoRole(value: unknown): value is RepoRole {
  return typeof value === "string" && value in RANK;
}

export const ROLE_LABELS: Record<RepoRole, string> = { read: "Read", write: "Write", maintain: "Maintain", admin: "Admin" };

/** What each role may do, for help texts in the web UI and docs. */
export const ROLE_DESCRIPTIONS: Record<RepoRole, string> = {
  read: "Browse and clone, fork, comment, open pull requests from forks",
  write: "Push branches and tags, open and merge merge requests (subject to branch protection)",
  maintain: "Manage merge requests, branch protection and repository settings; push to protected branches when allowed",
  admin: "Everything, including collaborators, visibility, renaming, transferring and deleting",
};
