/**
 * What the server does when git's receive-pack hooks call back (see runtime.ts and hook.ts):
 * - pre-receive: every ref update is checked with refUpdateProblem (server/protections-core.ts), the single rule set
 *   shared with the commit API and merges; the first problem rejects the whole push.
 * - post-receive: the repository is marked pushed, the first push into a repository without its default branch
 *   chooses one, and a `push` event tells the other modules (merge/pull request synchronization).
 */
import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { branchOf, tagOf, ZERO_SHA } from "../../shared/refs";
import { type Principal, repoAccess } from "../access";
import { recordAudit } from "../auth/audit";
import type { RefUpdate } from "../events";
import type { AppContext } from "../http";
import { listProtections, refUpdateProblem } from "../protections-core";
import { getRepo, markPushed, type RepoRow, repoFullName } from "../repos-core";
import { getUser } from "../users-core";
import { type HookRequest, type HookResult, type PushContext, updateKey } from "./runtime";

const reject = (message: string): HookResult => ({ ok: false, message });

/**
 * The principal as it is now (the push may have started minutes ago): a user who was disabled, or a deploy key that was
 * removed or made read-only meanwhile, loses access at the next check. Null when the principal no longer exists.
 */
export function currentPrincipal(ctx: AppContext, principal: Principal): Principal | null {
  if (principal.kind === "user") {
    const user = getUser(ctx.db, principal.user.id);
    return user ? { kind: "user", user, scopes: principal.scopes } : null;
  }
  if (principal.kind === "deploy_key") {
    const row = ctx.db.query("SELECT read_only FROM deploy_keys WHERE id = ? AND repo_id = ?").get(principal.keyId, principal.repoId) as { read_only: number } | null;
    return row ? { ...principal, readOnly: !!row.read_only } : null;
  }
  return principal;
}

const QUARANTINE_NAME = /^(?:tmp_objdir-)?incoming-[A-Za-z0-9]+$/;

/**
 * The environment under which git sees the objects of a push that is still in quarantine, validated against the
 * repository: the quarantine must be a direct child of the repository's object directory, the only alternate its object
 * directory. Null when the hook sent anything else (it never does; this keeps the socket from being a way to point git
 * at other directories). An empty object when the push has no quarantine (its objects are already in the repository).
 */
export function quarantineEnv(gitDir: string, env: Record<string, string>): Record<string, string> | null {
  const quarantine = env.GIT_QUARANTINE_PATH ?? env.GIT_OBJECT_DIRECTORY;
  if (!quarantine && !env.GIT_ALTERNATE_OBJECT_DIRECTORIES) return {};
  if (!quarantine) return null;
  // git reports absolute paths with a "./" in them (".../repo.git/./objects/tmp_objdir-incoming-x"): normalize first. The
  // path of the repository as the server knows it, or with symbolic links resolved (what git sees after chdir).
  const candidates = new Set<string>([join(resolve(gitDir), "objects")]);
  try {
    candidates.add(join(realpathSync(gitDir), "objects"));
  } catch {
    return null;
  }
  const directory = resolve(quarantine);
  const parent = directory.slice(0, directory.lastIndexOf(sep));
  if (!candidates.has(parent) || !QUARANTINE_NAME.test(directory.slice(directory.lastIndexOf(sep) + 1))) return null;
  if (env.GIT_OBJECT_DIRECTORY && resolve(env.GIT_OBJECT_DIRECTORY) !== directory) return null;
  const alternates = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  if (alternates !== undefined && (alternates.includes(":") || !candidates.has(resolve(alternates)))) return null;
  return { GIT_OBJECT_DIRECTORY: directory, GIT_ALTERNATE_OBJECT_DIRECTORIES: parent, GIT_QUARANTINE_PATH: directory };
}

/** Runs the work for every item with at most `limit` in flight, keeping the order of the results. */
async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!);
      }
    }),
  );
  return results;
}

/**
 * Whether a branch update is a force push: the old commit is not an ancestor of the new one. `env` is the quarantine
 * environment while the pushed objects are not in the repository yet. Creations, deletions and tags are never forced.
 */
async function isForcedUpdate(ctx: AppContext, gitDir: string, update: RefUpdate, env: Record<string, string> = {}): Promise<boolean> {
  if (update.oldSha === ZERO_SHA || update.newSha === ZERO_SHA || branchOf(update.ref) === null) return false;
  return !(await ctx.repos.git.test(["merge-base", "--is-ancestor", "--end-of-options", update.oldSha, update.newSha], { gitDir, env }));
}

export async function preReceive(ctx: AppContext, push: PushContext, request: HookRequest): Promise<HookResult> {
  const { db } = ctx;
  const repo = getRepo(db, push.repoId);
  if (!repo) return reject("This repository no longer exists");
  const principal = currentPrincipal(ctx, push.principal);
  if (!principal) return reject("Your access to this repository was revoked");
  const level = repoAccess(db, principal, repo).level;
  if (level === null) return reject("You no longer have access to this repository");
  const gitDir = ctx.repos.path(repo.id);
  const env = quarantineEnv(gitDir, request.env);
  if (!env) return reject("The push could not be verified (unexpected object directory)");
  const rules = listProtections(db, repo.id);
  // A branch update is a force push unless the old commit is an ancestor of the new one. The new commits are still in
  // quarantine, so git has to look there too. (Tags have no such rule: only maintainers may move them.)
  const forced = await mapLimit(request.updates, 8, (update) => isForcedUpdate(ctx, gitDir, update, env));
  for (const [index, update] of request.updates.entries()) {
    const problem = refUpdateProblem(db, repo, level, { ref: update.ref, oldSha: update.oldSha, newSha: update.newSha, forced: forced[index]! }, { rules });
    if (problem) return reject(problem);
    // Remembered for post-receive, which audits force pushes.
    push.forced.set(updateKey(update), forced[index]!);
  }
  return { ok: true };
}

/**
 * When the repository has no default branch yet (the first push into an empty repository), the pushed branch becomes the
 * default: the configured default if it was pushed, else the first of main, master, trunk and develop that was pushed,
 * else the first branch pushed. Returns the new default branch, or null when nothing changed.
 */
export async function chooseDefaultBranch(ctx: AppContext, repo: RepoRow, updates: RefUpdate[]): Promise<string | null> {
  const gitDir = ctx.repos.path(repo.id);
  const exists = await ctx.repos.git.test(["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${repo.default_branch}^{commit}`], { gitDir });
  if (exists) return null;
  const pushed: string[] = [];
  for (const update of updates) {
    const branch = branchOf(update.ref);
    if (branch !== null && update.newSha !== ZERO_SHA && !pushed.includes(branch)) pushed.push(branch);
  }
  if (!pushed.length) return null;
  const preferred = [repo.default_branch, "main", "master", "trunk", "develop"];
  const choice = preferred.find((name) => pushed.includes(name)) ?? pushed[0]!;
  await ctx.repos.git.run(["symbolic-ref", "HEAD", `refs/heads/${choice}`], { gitDir });
  ctx.db.query("UPDATE repositories SET default_branch = ? WHERE id = ?").run(choice, repo.id);
  return choice;
}

/** The most refs one audit entry lists; a push of thousands of refs (a mirror) is recorded with its total. */
export const AUDIT_REF_LIMIT = 50;

interface AuditedRef {
  ref: string;
  oldSha: string;
  newSha: string;
  type: "branch" | "tag";
}

/** Who pushed, for the audit log: the user, or the deploy key (with its title while it still exists). */
function actorDetails(ctx: AppContext, push: PushContext): Record<string, unknown> {
  const principal = push.principal;
  if (principal.kind === "user") return { kind: "user", id: principal.user.id, handle: getUser(ctx.db, principal.user.id)?.handle ?? principal.user.handle };
  if (principal.kind === "deploy_key") {
    const row = ctx.db.query("SELECT title FROM deploy_keys WHERE id = ?").get(principal.keyId) as { title: string } | null;
    return { kind: "deploy_key", id: principal.keyId, ...(row ? { title: row.title } : {}) };
  }
  return { kind: "anonymous" };
}

/**
 * Records the pushes that rewrite or remove history, once per push and action (never per ref): `repo.push.force` for
 * branches that did not fast-forward and tags that were moved, `repo.ref.delete` for deleted branches and tags. The
 * entry lists the refs with their old and new commits and says which transport, user or deploy key (and which access
 * token or SSH key) did it. Plain fast-forward pushes, new branches and new tags are not recorded.
 */
export async function auditRiskyUpdates(ctx: AppContext, push: PushContext, repo: RepoRow, updates: RefUpdate[]): Promise<void> {
  const gitDir = ctx.repos.path(repo.id);
  const forced: AuditedRef[] = [];
  const deleted: AuditedRef[] = [];
  for (const update of updates) {
    const type = branchOf(update.ref) !== null ? "branch" : tagOf(update.ref) !== null ? "tag" : null;
    if (!type) continue;
    const entry: AuditedRef = { ref: update.ref, oldSha: update.oldSha, newSha: update.newSha, type };
    if (update.newSha === ZERO_SHA) deleted.push(entry);
    else if (update.oldSha !== ZERO_SHA && update.oldSha !== update.newSha) {
      // A moved tag, or a branch pre-receive found not to fast-forward (looked at again only if pre-receive did not see it).
      if (type === "tag" || (push.forced.get(updateKey(update)) ?? (await isForcedUpdate(ctx, gitDir, update)))) forced.push(entry);
    }
  }
  if (!forced.length && !deleted.length) return;
  const common = {
    fullName: repoFullName(ctx.db, repo),
    transport: push.transport,
    actor: actorDetails(ctx, push),
    ...(push.tokenId ? { credential: { kind: "token", id: push.tokenId } } : push.sshKeyId ? { credential: { kind: "ssh_key", id: push.sshKeyId } } : {}),
  };
  const record = (action: string, refs: AuditedRef[]) =>
    recordAudit(ctx.db, {
      actorId: push.principal.kind === "user" ? push.principal.user.id : null,
      action,
      targetType: "repo",
      targetId: repo.id,
      details: { ...common, refs: refs.slice(0, AUDIT_REF_LIMIT), ...(refs.length > AUDIT_REF_LIMIT ? { total: refs.length, truncated: true } : {}) },
      ip: push.remoteAddress,
    });
  if (forced.length) record("repo.push.force", forced);
  if (deleted.length) record("repo.ref.delete", deleted);
}

export async function postReceive(ctx: AppContext, push: PushContext, request: HookRequest): Promise<HookResult> {
  const repo = getRepo(ctx.db, push.repoId);
  if (!repo || !request.updates.length) return { ok: true };
  const updates: RefUpdate[] = request.updates.map(({ ref, oldSha, newSha }) => ({ ref, oldSha, newSha }));
  markPushed(ctx.db, repo.id);
  try {
    await chooseDefaultBranch(ctx, repo, updates);
  } catch (error) {
    console.error(`Could not choose the default branch of repository ${repo.id}`, error);
  }
  try {
    await auditRiskyUpdates(ctx, push, repo, updates);
  } catch (error) {
    // The push itself succeeded; losing its audit entry must not turn that into an error.
    console.error(`Could not record the audit entry of a push to repository ${repo.id}`, error);
  }
  await ctx.events.emit("push", { repoId: repo.id, actorId: push.principal.kind === "user" ? push.principal.user.id : null, updates, source: "push" });
  return { ok: true };
}
