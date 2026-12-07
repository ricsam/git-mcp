/**
 * Helpers shared by the browse routes: loading a repository for a request (access checks), resolving `ref` parameters,
 * linking commit authors to accounts, cursors, query parameters and push events.
 */
import { z } from "zod";
import { HEADS } from "../../shared/refs";
import type { Commit, GitPerson, RepoRole, ResolvedRef } from "../../shared/types";
import { assertRepoLevel, assertWritable, principal, type Principal, type RepoAccess } from "../access";
import { audit } from "../auth/audit";
import type { Config } from "../config";
import type { DB } from "../db";
import type { RefUpdate } from "../events";
import { GitError } from "../git/exec";
import { cleanPath, commitOf, countRefs, type RepoGit, repoGit, resolveRef } from "../git/read";
import type { Identity } from "../git/store";
import { ApiError, type AppC, type AppContext, fail, requireUser } from "../http";
import { findRepo, type RepoRow, repoFullName } from "../repos-core";
import { usersByEmails, type UserRow } from "../users-core";
import { gitIdentPart } from "./tag-object";

export interface RepoRequest {
  c: AppC;
  ctx: AppContext;
  p: Principal;
  repo: RepoRow;
  access: RepoAccess;
  git: RepoGit;
}

/**
 * The repository addressed by `:owner/:repo`, after the access checks: 404 when the caller cannot read it (also for
 * anonymous callers and for unknown repositories), 403 (401 anonymous) when their level is below `minimum`.
 * Mutations additionally need the `write` token scope and a repository that is not archived.
 */
export function loadRepo(c: AppC, minimum: RepoRole = "read", mutation = false): RepoRequest {
  const ctx = c.get("ctx");
  const repo = findRepo(ctx.db, c.req.param("owner") ?? "", c.req.param("repo") ?? "");
  if (!repo) throw fail.notFound("Repository not found");
  const p = principal(c);
  assertRepoLevel(ctx.db, p, repo, "read");
  if (mutation) requireUser(c, "write");
  const access = assertRepoLevel(ctx.db, p, repo, minimum);
  if (mutation) assertWritable(repo);
  return { c, ctx, p, repo, access, git: repoGit(ctx.repos, repo.id) };
}

/** The signed-in user of a mutation (loadRepo with mutation = true has checked the scope). */
export function actingUser(rq: RepoRequest) {
  return requireUser(rq.c, "write").user;
}

// ---------------------------------------------------------------------------------------------------------------
// Refs

/** Whether the repository has no branches and no tags (nothing to browse yet). */
export async function isEmptyRepo(rq: RepoRequest): Promise<boolean> {
  const { branches, tags } = await countRefs(rq.git);
  return branches + tags === 0;
}

/** 404 for a ref that does not resolve; empty repositories say so, so the web app can show push instructions. */
export async function refNotFound(rq: RepoRequest): Promise<ApiError> {
  if (await isEmptyRepo(rq)) return new ApiError("not_found", "This repository is empty", { empty: true });
  return fail.notFound("Ref not found");
}

/**
 * A `ref` query parameter: a branch, tag, full ref or (abbreviated) commit SHA. Missing, empty or "HEAD" mean the
 * default branch. Unknown refs are 404 (`details.empty` in empty repositories).
 */
export async function resolveParam(rq: RepoRequest, spec: string | undefined): Promise<ResolvedRef> {
  if (spec !== undefined) plainParam("The ref", spec);
  if (spec === undefined || spec === "" || spec === "HEAD") {
    const branch = rq.repo.default_branch;
    const sha = await commitOf(rq.git, HEADS + branch);
    if (!sha) throw await refNotFound(rq);
    return { spec: spec === "HEAD" ? "HEAD" : branch, kind: "branch", name: branch, sha };
  }
  const resolved = await resolveRef(rq.git, spec);
  if (!resolved) throw await refNotFound(rq);
  return resolved;
}

// ---------------------------------------------------------------------------------------------------------------
// Query parameters

/**
 * Control characters (C0 and DEL). Free text that reaches git (refs, paths, authors, search text) never has any: they are
 * never valid there, and git cannot even be started with a NUL byte in an argument. Such input is a 400, not a 500.
 */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
export const noControlChars = (value: string) => !CONTROL_CHARS.test(value);
export const NO_CONTROL_CHARS = "Cannot contain control characters";

/** A path parameter or other value taken from the URL path: 400 when it holds control characters. */
export function plainParam(name: string, value: string): string {
  if (CONTROL_CHARS.test(value)) throw fail.invalid(`${name} cannot contain control characters`);
  return value;
}

/** An optional string query parameter without control characters; the empty string counts as missing. */
export const optionalText = (max = 500) =>
  z
    .string()
    .max(max)
    .refine(noControlChars, NO_CONTROL_CHARS)
    .optional()
    .transform((value) => (value === undefined || value === "" ? undefined : value));

/** A repository-relative path query parameter, kept as typed (validated with cleanPathParam by the route). */
export const pathText = z.string().max(4096).refine(noControlChars, NO_CONTROL_CHARS).optional();

/** A ref in a JSON body (a branch, tag or SHA): no control characters. */
export const refText = z.string().max(400).refine(noControlChars, NO_CONTROL_CHARS);

/** A `path` parameter through cleanPath: "" is the repository root; invalid paths are 400. */
export function cleanPathParam(raw: string | undefined, required = false): string {
  const path = cleanPath(raw);
  if (path === null) throw fail.invalid("Invalid path");
  if (required && path === "") throw fail.invalid("A file path is required");
  return path;
}

/** "1"/"true" and "0"/"false" flags. */
export const flagParam = z
  .enum(["1", "true", "0", "false"])
  .optional()
  .transform((value) => value === "1" || value === "true");

/** A page size: an integer clamped to 1..max, `fallback` when missing. */
export const limitParam = (fallback = 30, max = 100) =>
  z
    .string()
    .regex(/^\d{1,9}$/, "Expected a positive integer")
    .optional()
    .transform((value) => (value === undefined ? fallback : Math.min(max, Math.max(1, Number(value)))));

export const cursorParam = z.string().max(2000).optional();

export function encodeCursor(data: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(data)).toString("base64url");
}

/** The fields of a cursor made by encodeCursor; 400 when it is not one. */
export function decodeCursor(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined || raw === "") return null;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw fail.invalid("Invalid cursor");
}

/** A non-negative integer field of a decoded cursor. */
export function cursorOffset(cursor: Record<string, unknown> | null, field = "o"): number {
  const value = cursor?.[field];
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1e9) throw fail.invalid("Invalid cursor");
  return value;
}

/** Splits `items` into the page starting at `offset` and the cursor of the next one. */
export function pageOf<T>(items: T[], offset: number, limit: number): { items: T[]; nextCursor: string | null } {
  const slice = items.slice(offset, offset + limit);
  return { items: slice, nextCursor: offset + limit < items.length ? encodeCursor({ o: offset + limit }) : null };
}

// ---------------------------------------------------------------------------------------------------------------
// People

/** Links the author and committer of the commits to accounts by (verified) email, in place. */
export function attachUsers<T extends Pick<Commit, "author" | "committer">>(db: DB, commits: T[]): T[] {
  const persons: GitPerson[] = [];
  for (const commit of commits) persons.push(commit.author, commit.committer);
  attachPersonUsers(db, persons);
  return commits;
}

export function attachPersonUsers(db: DB, persons: (GitPerson | null | undefined)[]): void {
  const present = persons.filter((person): person is GitPerson => !!person);
  if (!present.length) return;
  const users = usersByEmails(db, present.map((person) => person.email));
  for (const person of present) person.user = users.get(person.email.trim().toLowerCase()) ?? null;
}

/**
 * The identity commits and tags made on behalf of a user carry: their name and email, or
 * `<handle>@users.noreply.<host of BASE_URL>` when the account has no email.
 */
export function callerIdentity(config: Config, user: Pick<UserRow, "name" | "handle" | "email">): Identity {
  const name = gitIdentPart(user.name) || user.handle;
  const email = user.email ? gitIdentPart(user.email).replace(/\s/g, "") : "";
  if (email) return { name, email };
  const host = new URL(config.baseUrl).hostname.replace(/[[\]]/g, "").replace(/:/g, "-");
  return { name, email: `${user.handle}@users.noreply.${host}` };
}

// ---------------------------------------------------------------------------------------------------------------
// Events and errors

/**
 * Records a change made through the API in the audit log: the repository is the target (as in the repository module's
 * entries) and its full name leads the details. `audit` adds the person, the client address and, when an MCP client made
 * the request with its OAuth token, details.oauthClientId. Never put file contents or credentials in `details`.
 */
export function auditRepo(rq: RepoRequest, action: string, details: Record<string, unknown>): void {
  audit(rq.c, action, { type: "repo", id: rq.repo.id }, { fullName: repoFullName(rq.ctx.db, rq.repo), ...details });
}

/** Tells the other modules that refs changed through the API (merge/pull request synchronization listens). */
export async function emitPush(rq: RepoRequest, actorId: string | null, updates: RefUpdate[]): Promise<void> {
  await rq.ctx.events.emit("push", { repoId: rq.repo.id, actorId, updates, source: "api" });
}

/** git ran out of time or output: a clear API error instead of a stack trace. */
export function mapGitError(error: unknown): unknown {
  if (error instanceof GitError) {
    if (error.reason === "timeout") return new ApiError("internal", "This took too long to compute and was stopped");
    if (error.reason === "output_limit") return new ApiError("payload_too_large", "The result is too large to return");
  }
  return error;
}

/** Runs a route body, translating git limits into API errors. */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapGitError(error);
  }
}

/** Runs `fn` over `items` with at most `limit` running at once; keeps the order of the results. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * At most `max` holders at a time; further callers wait (at most `maxWaiting` of them, the rest get 429), so slow work such
 * as archives and searches cannot take the whole server down.
 */
export class Semaphore {
  private active = 0;
  private waiters: (() => void)[] = [];
  constructor(
    public max: number,
    public maxWaiting = Number.POSITIVE_INFINITY,
  ) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.max) this.active++;
    else {
      if (this.waiters.length >= this.maxWaiting) throw fail.rateLimited("The server is busy with similar requests; try again shortly");
      // The slot is handed over by release().
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    };
  }
}

/** Computations that walk history or diff big trees (blame, tree-commits, comparisons, commit diffs): a few at a time. */
export const heavySlots = new Semaphore(8, 64);

export async function heavy<T>(fn: () => Promise<T>): Promise<T> {
  const release = await heavySlots.acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}
