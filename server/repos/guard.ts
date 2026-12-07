/** Loading the repository a request addresses, with the access checks every repos route needs. */
import type { Repository, RepoRole } from "../../shared/types";
import { assertRepoLevel, assertWritable, type Principal, principal, type RepoAccess } from "../access";
import { actor, type AppC, type AppContext, fail, requireScope } from "../http";
import { countRefs, repoGit } from "../git/read";
import { findRepo, type RepoRow, toRepository } from "../repos-core";

export interface RepoRequest {
  c: AppC;
  ctx: AppContext;
  p: Principal;
  repo: RepoRow;
  access: RepoAccess;
}

export interface LoadOptions {
  /** A state-changing request: needs the `write` token scope and a signed-in caller. Refuses archived repositories. */
  mutation?: boolean;
  /** With `mutation`: also accept archived repositories (un-archiving, revoking access, deleting). */
  allowArchived?: boolean;
}

/**
 * The repository addressed by `:owner/:repo`, after the access checks, in this order:
 * 1. a token lacking the needed scope (`read`, or `write` for mutations): 403, whatever the repository;
 * 2. unknown repository, or one the caller cannot read (anonymous callers included): 404;
 * 3. mutations by anonymous callers: 401;
 * 4. the caller's level is below `minimum`: 403;
 * 5. mutations on archived repositories: 403 (unless `allowArchived`).
 */
export function loadRepo(c: AppC, minimum: RepoRole = "read", opts: LoadOptions = {}): RepoRequest {
  const ctx = c.get("ctx");
  requireScope(c, opts.mutation ? "write" : "read");
  const repo = findRepo(ctx.db, c.req.param("owner") ?? "", c.req.param("repo") ?? "");
  if (!repo) throw fail.notFound("Repository not found");
  const p = principal(c);
  assertRepoLevel(ctx.db, p, repo, "read");
  if (opts.mutation && actor(c).kind !== "user") throw fail.unauthorized("Sign in to do this");
  const access = assertRepoLevel(ctx.db, p, repo, minimum);
  if (opts.mutation && !opts.allowArchived) assertWritable(repo);
  return { c, ctx, p, repo, access };
}

/** The Repository DTO with branch and tag counts read from git (zeros when the repository cannot be read). */
export async function repositoryDto(ctx: AppContext, p: Principal, row: RepoRow): Promise<Repository> {
  let counts = { branches: 0, tags: 0 };
  try {
    counts = await countRefs(repoGit(ctx.repos, row.id));
  } catch (error) {
    console.warn(`Could not count the refs of repository ${row.id}`, error);
  }
  return toRepository(ctx.db, ctx.config, p, row, counts);
}
