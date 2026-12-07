/** Loading the repository a request addresses, with the access checks every changes route needs. */
import type { RepoRole } from "../../shared/types";
import { assertRepoLevel, assertWritable, type Principal, principal, type RepoAccess } from "../access";
import { actor, type AppC, type AppContext, fail, requireScope } from "../http";
import { findRepo, type RepoRow } from "../repos-core";
import type { UserRow } from "../users-core";

export interface Req {
  c: AppC;
  ctx: AppContext;
  p: Principal;
  repo: RepoRow;
  access: RepoAccess;
  /** The signed-in, active user; always set for mutations. */
  user: UserRow | null;
}

export interface LoadOptions {
  /** A state-changing request: needs the `write` token scope and a signed-in caller; archived repositories are refused. */
  mutation?: boolean;
  /** Needed level on the target repository (default read). */
  minimum?: RepoRole;
}

/**
 * The target repository of `:owner/:repo`, after the access checks, in this order: a token lacking the scope (403);
 * an unknown repository or one the caller cannot read (404, anonymous callers included); anonymous mutations (401);
 * a level below `minimum` (403); mutations on archived repositories (403).
 */
export function loadTarget(c: AppC, opts: LoadOptions = {}): Req {
  const ctx = c.get("ctx");
  requireScope(c, opts.mutation ? "write" : "read");
  const repo = findRepo(ctx.db, c.req.param("owner") ?? "", c.req.param("repo") ?? "");
  if (!repo) throw fail.notFound("Repository not found");
  const p = principal(c);
  assertRepoLevel(ctx.db, p, repo, "read");
  const current = actor(c);
  if (opts.mutation && current.kind !== "user") throw fail.unauthorized("Sign in to do this");
  const access = assertRepoLevel(ctx.db, p, repo, opts.minimum ?? "read");
  if (opts.mutation) assertWritable(repo);
  return { c, ctx, p, repo, access, user: current.kind === "user" && current.user.status === "active" ? current.user : null };
}
