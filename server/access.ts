/**
 * The access engine: every route, git transport, SSH command and MCP tool decides repository access here.
 *
 * Effective role on a repository = the highest of
 *   1. instance administrator                         -> admin
 *   2. owner of the user namespace                    -> admin
 *   3. member of the group owning the namespace       -> the member's group role
 *   4. direct collaborator (repo_members)             -> the collaborator role
 *   5. member of a group the repository is shared with (repo_group_shares) -> the share's role
 *   6. a deploy key of the repository (SSH only)      -> read, or write when it is not read-only
 * Visibility adds read access without a role: public -> everyone (anonymous too), internal -> signed-in users.
 * With the instance setting allowPublicRepos off, public repositories behave as internal.
 * Disabled and invited users have no access at all. Archived repositories refuse every write (assertWritable).
 * Unknown repositories and repositories the caller cannot read are both "not found".
 */
import type { GroupRole, RepoPermissions, RepoRole, TokenScope } from "../shared/types";
import { atLeast, maxRole } from "../shared/roles";
import type { DB } from "./db";
import { type AppC, type Actor, ApiError, actor, fail } from "./http";
import type { NamespaceRow } from "./namespaces-core";
import type { RepoRow } from "./repos-core";
import { getInstanceSettings } from "./settings-core";
import { groupRolesOf, type UserRow } from "./users-core";

/** Who is asking: an HTTP caller, an SSH user, or a deploy key (SSH). */
export type Principal =
  | { kind: "anonymous" }
  | {
      kind: "user";
      user: UserRow;
      /** Token scopes; undefined means all (sessions, SSH keys). Scopes are enforced by callers, not here. */
      scopes?: TokenScope[];
      /** Cache of group memberships, filled on first use. */
      groupRoles?: Map<string, GroupRole>;
    }
  | { kind: "deploy_key"; keyId: string; repoId: string; readOnly: boolean };

export function principalOf(current: Actor): Principal {
  if (current.kind !== "user") return { kind: "anonymous" };
  // Share the actor's membership cache.
  const principal: Principal = { kind: "user", user: current.user, scopes: current.scopes };
  Object.defineProperty(principal, "groupRoles", {
    get: () => current.groupRoles,
    set: (value) => (current.groupRoles = value),
    enumerable: true,
  });
  return principal;
}

/** The principal of an HTTP request. */
export function principal(c: AppC): Principal {
  return principalOf(actor(c));
}

function activeUser(p: Principal): UserRow | null {
  return p.kind === "user" && p.user.status === "active" ? p.user : null;
}

export function isInstanceAdmin(p: Principal): boolean {
  return activeUser(p)?.role === "admin";
}

/** group id -> role, cached on the principal. */
export function groupRoles(db: DB, p: Principal): Map<string, GroupRole> {
  if (p.kind !== "user") return new Map();
  if (!p.groupRoles) p.groupRoles = groupRolesOf(db, p.user.id);
  return p.groupRoles;
}

export function publicReposAllowed(db: DB): boolean {
  return getInstanceSettings(db).allowPublicRepos;
}

/** The visibility a repository effectively has (public acts as internal when public repositories are off). */
export function effectiveVisibility(db: DB, visibility: RepoRow["visibility"]): RepoRow["visibility"] {
  return visibility === "public" && !publicReposAllowed(db) ? "internal" : visibility;
}

/** The principal's role on the repository from ownership, memberships, collaborators, shares or a deploy key. */
export function repoRole(db: DB, p: Principal, repo: RepoRow): RepoRole | null {
  if (p.kind === "deploy_key") return p.repoId === repo.id ? (p.readOnly ? "read" : "write") : null;
  const user = activeUser(p);
  if (!user) return null;
  if (user.role === "admin") return "admin";
  const ns = db.query("SELECT kind, user_id, group_id FROM namespaces WHERE id = ?").get(repo.namespace_id) as Pick<NamespaceRow, "kind" | "user_id" | "group_id"> | null;
  if (ns?.kind === "user" && ns.user_id === user.id) return "admin";
  const roles = groupRoles(db, p);
  let role: RepoRole | null = ns?.kind === "group" ? (roles.get(ns.group_id!) ?? null) : null;
  const member = db.query("SELECT role FROM repo_members WHERE repo_id = ? AND user_id = ?").get(repo.id, user.id) as { role: RepoRole } | null;
  role = maxRole(role, member?.role);
  if (roles.size) {
    const shares = db.query("SELECT group_id, role FROM repo_group_shares WHERE repo_id = ?").all(repo.id) as { group_id: string; role: RepoRole }[];
    for (const share of shares) if (roles.has(share.group_id)) role = maxRole(role, share.role);
  }
  return role;
}

/** Whether visibility alone lets the principal read the repository. */
export function visibleByVisibility(db: DB, p: Principal, repo: RepoRow): boolean {
  const visibility = effectiveVisibility(db, repo.visibility);
  if (visibility === "public") return true;
  if (visibility === "internal") return !!activeUser(p);
  return false;
}

export interface RepoAccess {
  /** Role from ownership, membership, collaboration, shares or a deploy key. */
  role: RepoRole | null;
  /** What the principal can do: role, or read when only visibility grants access; null when the repository is invisible. */
  level: RepoRole | null;
}

export function repoAccess(db: DB, p: Principal, repo: RepoRow): RepoAccess {
  const role = repoRole(db, p, repo);
  const level = role ?? (p.kind !== "deploy_key" && visibleByVisibility(db, p, repo) ? "read" : null);
  return { role, level };
}

export function canRead(db: DB, p: Principal, repo: RepoRow): boolean {
  return repoAccess(db, p, repo).level !== null;
}

/**
 * Throws not_found when the principal cannot read the repository, forbidden when they can read it but their level is
 * below `minimum` (unauthorized for anonymous callers, so clients know to sign in).
 */
export function assertRepoLevel(db: DB, p: Principal, repo: RepoRow, minimum: RepoRole): RepoAccess {
  const access = repoAccess(db, p, repo);
  if (!access.level) throw fail.notFound("Repository not found");
  if (!atLeast(access.level, minimum)) {
    if (p.kind === "anonymous") throw fail.unauthorized("Sign in to do this");
    throw fail.forbidden(`This requires the ${minimum} role on the repository`);
  }
  return access;
}

/** Archived repositories are read-only. */
export function assertWritable(repo: RepoRow) {
  if (repo.archived_at) throw new ApiError("forbidden", "This repository is archived and read-only");
}

/**
 * SQL condition (on repositories aliased `alias`) selecting the repositories the principal can read. Use it in every
 * listing and search; never list repositories without it.
 */
export function readableReposSql(db: DB, p: Principal, alias = "r"): { sql: string; params: string[] } {
  if (p.kind === "deploy_key") return { sql: `${alias}.id = ?`, params: [p.repoId] };
  const user = activeUser(p);
  const publicOk = publicReposAllowed(db);
  if (!user) return { sql: publicOk ? `${alias}.visibility = 'public'` : "0", params: [] };
  if (user.role === "admin") return { sql: "1", params: [] };
  return {
    sql: `(${alias}.visibility IN ('public','internal')
      OR ${alias}.namespace_id IN (SELECT n.id FROM namespaces n WHERE n.user_id = ?)
      OR ${alias}.namespace_id IN (SELECT n.id FROM namespaces n JOIN group_members gm ON gm.group_id = n.group_id WHERE gm.user_id = ?)
      OR ${alias}.id IN (SELECT rm.repo_id FROM repo_members rm WHERE rm.user_id = ?)
      OR ${alias}.id IN (SELECT s.repo_id FROM repo_group_shares s JOIN group_members gm ON gm.group_id = s.group_id WHERE gm.user_id = ?))`,
    params: [user.id, user.id, user.id, user.id],
  };
}

/** SQL condition selecting repositories where the principal has a role (owned, group member, collaborator, share). */
export function memberReposSql(p: Principal, alias = "r"): { sql: string; params: string[] } {
  const user = activeUser(p);
  if (!user) return { sql: "0", params: [] };
  return {
    sql: `(${alias}.namespace_id IN (SELECT n.id FROM namespaces n WHERE n.user_id = ?)
      OR ${alias}.namespace_id IN (SELECT n.id FROM namespaces n JOIN group_members gm ON gm.group_id = n.group_id WHERE gm.user_id = ?)
      OR ${alias}.id IN (SELECT rm.repo_id FROM repo_members rm WHERE rm.user_id = ?)
      OR ${alias}.id IN (SELECT s.repo_id FROM repo_group_shares s JOIN group_members gm ON gm.group_id = s.group_id WHERE gm.user_id = ?))`,
    params: [user.id, user.id, user.id, user.id],
  };
}

/**
 * Whether the principal may create repositories (and forks) in a namespace: their own personal namespace (when the
 * instance allows personal repositories), a group namespace where they have maintain or admin, or anywhere as an
 * instance administrator.
 */
export function canCreateIn(db: DB, p: Principal, ns: NamespaceRow): boolean {
  const user = activeUser(p);
  if (!user) return false;
  if (user.role === "admin") return true;
  if (ns.kind === "user") return ns.user_id === user.id && getInstanceSettings(db).personalRepoCreation === "everyone";
  return atLeast(groupRoles(db, p).get(ns.group_id!) ?? null, "maintain");
}

/** Group members and instance administrators may manage a group (members, settings) when they are group admins. */
export function canManageGroup(db: DB, p: Principal, groupId: string): boolean {
  const user = activeUser(p);
  if (!user) return false;
  return user.role === "admin" || groupRoles(db, p).get(groupId) === "admin";
}

/**
 * Whether the principal owns a namespace: the user of a personal namespace, an admin of a group namespace, or an
 * instance administrator. Only owners move repositories out of their namespace (transfers): the admin role on a
 * repository alone (e.g. an invited collaborator) is not enough to take it away from its owner.
 */
export function ownsNamespace(db: DB, p: Principal, ns: NamespaceRow): boolean {
  const user = activeUser(p);
  if (!user) return false;
  if (user.role === "admin") return true;
  if (ns.kind === "user") return ns.user_id === user.id;
  return groupRoles(db, p).get(ns.group_id!) === "admin";
}

/** The RepoPermissions DTO for the principal. */
export function repoPermissions(db: DB, p: Principal, repo: RepoRow, access = repoAccess(db, p, repo)): RepoPermissions {
  const level = access.level;
  const writable = !repo.archived_at;
  const signedIn = !!activeUser(p);
  return {
    role: access.role,
    read: level !== null,
    push: writable && atLeast(level, "write"),
    openMergeRequest: writable && atLeast(level, "write"),
    fork: signedIn && level !== null && !!repo.allow_forking,
    maintain: atLeast(level, "maintain"),
    admin: atLeast(level, "admin"),
  };
}
