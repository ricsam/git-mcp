/** Repository rows, lookups and DTO conversion shared by every module. */
import type { MergeMethod, RepoRef, RepoSettings, RepoSummary, Repository, Visibility } from "../shared/types";
import { EMAIL_PATTERN, repoNameKey, stripDotGit } from "../shared/names";
import { canRead, type Principal, readableReposSql, repoAccess, repoPermissions } from "./access";
import type { Config } from "./config";
import { type DB, now } from "./db";
import type { Identity } from "./git/store";
import { ApiError, type AppContext } from "./http";
import { getNamespace, getNamespaceByPath, type NamespaceRow, namespaceSummaries, toNamespaceSummary } from "./namespaces-core";
import type { UserRow } from "./users-core";

export interface RepoRow {
  id: string;
  namespace_id: string;
  name: string;
  name_key: string;
  description: string;
  visibility: Visibility;
  default_branch: string;
  fork_of_id: string | null;
  archived_at: string | null;
  allow_forking: number;
  merge_methods: string;
  default_merge_method: MergeMethod;
  delete_branch_on_merge: number;
  is_empty: number;
  next_change_number: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  pushed_at: string | null;
}

export function getRepo(db: DB, id: string): RepoRow | null {
  return (db.query("SELECT * FROM repositories WHERE id = ?").get(id) as RepoRow | null) ?? null;
}

/** By "<owner>" and "<name>" (case-insensitive; a trailing .git on the name is ignored). Does not check access. */
export function findRepo(db: DB, owner: string, name: string): RepoRow | null {
  const ns = getNamespaceByPath(db, owner);
  if (!ns) return null;
  return (db.query("SELECT * FROM repositories WHERE namespace_id = ? AND name_key = ?").get(ns.id, repoNameKey(stripDotGit(name))) as RepoRow | null) ?? null;
}

/** "<owner>/<name>" of a repository. */
export function repoFullName(db: DB, repo: Pick<RepoRow, "namespace_id" | "name">): string {
  const ns = getNamespace(db, repo.namespace_id);
  return `${ns?.path ?? "?"}/${repo.name}`;
}

export function toRepoRef(db: DB, repo: RepoRow): RepoRef {
  return { id: repo.id, fullName: repoFullName(db, repo) };
}

export function cloneUrls(config: Config, fullName: string): { https: string; ssh: string | null } {
  const https = `${config.baseUrl}/${fullName}.git`;
  if (!config.ssh) return { https, ssh: null };
  const { user, publicHost, publicPort } = config.ssh;
  const ssh = publicPort === 22 ? `${user}@${publicHost}:${fullName}.git` : `ssh://${user}@${publicHost}:${publicPort}/${fullName}.git`;
  return { https, ssh };
}

export function repoSettings(repo: RepoRow): RepoSettings {
  return {
    allowForking: !!repo.allow_forking,
    mergeMethods: JSON.parse(repo.merge_methods) as MergeMethod[],
    defaultMergeMethod: repo.default_merge_method,
    deleteBranchOnMerge: !!repo.delete_branch_on_merge,
  };
}

/** Summaries for listings; the parent is shown only when the principal can read it. Keeps the input order. */
export function toRepoSummaries(db: DB, p: Principal, rows: RepoRow[]): RepoSummary[] {
  if (!rows.length) return [];
  const namespaces = namespaceSummaries(db, rows.map((r) => r.namespace_id));
  const ids = rows.map((r) => r.id);
  const counts = new Map<string, { mr: number; pr: number }>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const result = db
      .query(
        `SELECT repo_id, sum(kind = 'merge_request') AS mr, sum(kind = 'pull_request') AS pr FROM change_requests
         WHERE state = 'open' AND repo_id IN (${chunk.map(() => "?").join(",")}) GROUP BY repo_id`,
      )
      .all(...chunk) as { repo_id: string; mr: number; pr: number }[];
    for (const row of result) counts.set(row.repo_id, { mr: row.mr, pr: row.pr });
  }
  const parents = new Map<string, RepoRef | null>();
  for (const row of rows) {
    if (!row.fork_of_id || parents.has(row.fork_of_id)) continue;
    const parent = getRepo(db, row.fork_of_id);
    parents.set(row.fork_of_id, parent && canRead(db, p, parent) ? toRepoRef(db, parent) : null);
  }
  return rows.map((row) => {
    const owner = namespaces.get(row.namespace_id)!;
    const count = counts.get(row.id);
    return {
      id: row.id,
      owner,
      name: row.name,
      fullName: `${owner.path}/${row.name}`,
      description: row.description,
      visibility: row.visibility,
      defaultBranch: row.default_branch,
      empty: !!row.is_empty,
      archived: !!row.archived_at,
      parent: row.fork_of_id ? (parents.get(row.fork_of_id) ?? null) : null,
      isFork: !!row.fork_of_id,
      openMergeRequests: count?.mr ?? 0,
      openPullRequests: count?.pr ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      pushedAt: row.pushed_at,
    };
  });
}

export function toRepoSummary(db: DB, p: Principal, row: RepoRow): RepoSummary {
  return toRepoSummaries(db, p, [row])[0]!;
}

/**
 * The full repository DTO. Branch and tag counts come from the caller (the browse module reads them from git);
 * pass 0 when unknown.
 */
export function toRepository(db: DB, config: Config, p: Principal, row: RepoRow, counts: { branches: number; tags: number } = { branches: 0, tags: 0 }): Repository {
  const summary = toRepoSummary(db, p, row);
  // Only forks the caller can read are counted: a private fork must not show up in anyone else's numbers.
  const readable = readableReposSql(db, p, "f");
  const forks = db.query(`SELECT count(*) AS n FROM repositories f WHERE f.fork_of_id = ? AND ${readable.sql}`).get(row.id, ...readable.params) as { n: number };
  const access = repoAccess(db, p, row);
  return {
    ...summary,
    cloneUrls: cloneUrls(config, summary.fullName),
    permissions: repoPermissions(db, p, row, access),
    settings: repoSettings(row),
    forkCount: forks.n,
    branchCount: counts.branches,
    tagCount: counts.tags,
  };
}

/** The namespace summary of a repository's owner. */
export function repoOwner(db: DB, row: RepoRow) {
  const ns = getNamespace(db, row.namespace_id)!;
  return toNamespaceSummary(db, ns);
}

/**
 * The git identity of a user for commits the server makes on their behalf (the initial README, the commit API): their
 * name and email, or `<handle>@users.noreply.<host of BASE_URL>` when they have no usable email. Characters git would
 * strip or refuse in an identity (angle brackets, control characters) are removed first, so that an unusual display name
 * can never make a commit fail.
 */
export function gitIdentityOf(config: Config, user: Pick<UserRow, "name" | "email" | "handle">): Identity {
  const cleaned = user.name.replace(/[<>\\\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  // git refuses a name made only of punctuation it strips from identities (. , : ; ' " < > \); use the handle then.
  const name = /[^\s.,:;'"<>\\]/.test(cleaned) ? cleaned : user.handle;
  const email = (user.email ?? "").replace(/[<>\s\u0000-\u001f\u007f]/g, "");
  if (email && EMAIL_PATTERN.test(email)) return { name, email };
  const host = new URL(config.baseUrl).hostname.replace(/[[\]]/g, "").replace(/:/g, "-"); // IPv6 hosts: [::1] -> --1
  return { name, email: `${user.handle}@users.noreply.${host}` };
}

export interface CreateRepositoryInput {
  namespace: NamespaceRow;
  /** Validated by the caller (shared/names.ts repoNameProblem). */
  name: string;
  description?: string;
  visibility: Visibility;
  /** Validated by the caller (shared/refs.ts refNameProblem). */
  defaultBranch: string;
  createdBy: string | null;
  /** Create a first commit with README.md, authored by this identity. */
  initReadme?: Identity | null;
  /** Make the new repository a fork of this one (its branches and tags are copied). */
  forkOf?: RepoRow | null;
}

/**
 * Creates a repository: the row, then the bare repository on disk (a copy of the parent for forks), then an optional
 * README commit; emits repo.created. Access checks, validation and auditing are the caller's job.
 * Throws ApiError conflict when the name is taken in the namespace.
 */
export async function createRepository(ctx: AppContext, input: CreateRepositoryInput): Promise<RepoRow> {
  const { db, repos } = ctx;
  const id = crypto.randomUUID();
  const at = now();
  const fork = input.forkOf ?? null;
  const defaultBranch = fork ? fork.default_branch : input.defaultBranch;
  try {
    db.query(
      `INSERT INTO repositories (id, namespace_id, name, name_key, description, visibility, default_branch, fork_of_id, is_empty, created_by, created_at, updated_at, pushed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.namespace.id,
      input.name,
      repoNameKey(input.name),
      (input.description ?? (fork ? fork.description : "")).trim(),
      input.visibility,
      defaultBranch,
      fork?.id ?? null,
      fork ? fork.is_empty : 1,
      input.createdBy,
      at,
      at,
      fork ? fork.pushed_at : null,
    );
  } catch (error) {
    if (String(error).includes("UNIQUE")) throw new ApiError("conflict", `A repository named ${input.name} already exists in ${input.namespace.path}`);
    throw error;
  }
  try {
    if (fork) await repos.fork(fork.id, id, defaultBranch);
    else await repos.init(id, defaultBranch);
    if (input.initReadme && !fork) {
      const content = `# ${input.name}\n${input.description?.trim() ? `\n${input.description.trim()}\n` : ""}`;
      await repos.writeInitialCommit(id, defaultBranch, [{ path: "README.md", content }], "Initial commit", input.initReadme);
      db.query("UPDATE repositories SET is_empty = 0, pushed_at = ? WHERE id = ?").run(now(), id);
    }
  } catch (error) {
    db.query("DELETE FROM repositories WHERE id = ?").run(id);
    await repos.remove(id).catch(() => {});
    throw error;
  }
  const row = getRepo(db, id)!;
  await ctx.events.emit("repo.created", { repoId: id, actorId: input.createdBy, forkOf: fork?.id ?? null });
  return row;
}

/**
 * Deletes a repository: emits repo.deleting, removes the row (cascading to collaborators, invitations, protections,
 * deploy keys and change requests targeting it; forks keep existing without a parent) and the directory.
 */
export async function deleteRepository(ctx: AppContext, repo: RepoRow, actorId: string | null): Promise<void> {
  await ctx.events.emit("repo.deleting", { repoId: repo.id, actorId });
  ctx.db.query("DELETE FROM repositories WHERE id = ?").run(repo.id);
  await ctx.repos.remove(repo.id);
}

/** Marks a repository as pushed to (not empty, pushed_at now). */
export function markPushed(db: DB, repoId: string) {
  const at = now();
  db.query("UPDATE repositories SET is_empty = 0, pushed_at = ?, updated_at = ? WHERE id = ?").run(at, at, repoId);
}
