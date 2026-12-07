/**
 * Creating, reading, updating, deleting and transferring repositories.
 *
 * Roles (server/access.ts): reading needs read; settings need maintain; name, visibility, archiving, transfer and
 * deletion need admin. Transfers additionally need ownership of the source namespace (ownsNamespace). Archived
 * repositories are read-only: the only change they accept is un-archiving (on its own), and they can still be deleted.
 */
import { z } from "zod";
import { repoNameKey, repoNameProblem } from "../../shared/names";
import { HEADS, refNameProblem } from "../../shared/refs";
import { atLeast } from "../../shared/roles";
import type { MergeMethod } from "../../shared/types";
import { canCreateIn, ownsNamespace, principal, publicReposAllowed } from "../access";
import { audit } from "../auth/audit";
import { now } from "../db";
import { commitOf, countRefs, repoGit } from "../git/read";
import { type App, type AppContext, fail, requireUser } from "../http";
import { getNamespace, getNamespaceByPath, type NamespaceRow, namespaceOfUser } from "../namespaces-core";
import { createRepository, deleteRepository, getRepo, gitIdentityOf, type RepoRow, repoFullName, repoSettings } from "../repos-core";
import { getInstanceSettings } from "../settings-core";
import { loadRepo, repositoryDto } from "./guard";
import { descriptionField, isUniqueViolation, mergeMethodField, readBody, visibilityField } from "./util";

/** Merge methods are stored in this order, whatever order a client sends them in. */
const MERGE_METHOD_ORDER: MergeMethod[] = ["merge", "squash", "fast_forward", "rebase"];

const createSchema = z
  .object({
    namespace: z.string().trim().max(100).optional(),
    name: z.string().max(200),
    description: descriptionField.optional(),
    visibility: visibilityField,
    defaultBranch: z.string().trim().max(250).optional(),
    initReadme: z.boolean().optional(),
  })
  .strict();

const updateSchema = z
  .object({
    name: z.string().max(200).optional(),
    description: descriptionField.optional(),
    visibility: visibilityField.optional(),
    defaultBranch: z.string().trim().min(1).max(250).optional(),
    archived: z.boolean().optional(),
    allowForking: z.boolean().optional(),
    mergeMethods: z.array(mergeMethodField).min(1, "At least one merge method is needed").max(MERGE_METHOD_ORDER.length).optional(),
    defaultMergeMethod: mergeMethodField.optional(),
    deleteBranchOnMerge: z.boolean().optional(),
  })
  .strict();

const deleteSchema = z.object({ confirm: z.string().max(300) }).strict();
const transferSchema = z.object({ namespace: z.string().trim().min(1).max(100) }).strict();

/** Why the caller may not create repositories in a namespace, in plain language. */
function createDeniedMessage(ns: NamespaceRow, userId: string): string {
  // Someone's own namespace is only refused while the instance setting limits personal repositories to administrators.
  if (ns.kind === "user" && ns.user_id === userId) return "Only administrators can create repositories in personal namespaces on this server";
  if (ns.kind === "user") return "You can only create repositories in your own namespace, or in groups where you are a maintainer or admin";
  return `Creating repositories in ${ns.path} requires the maintain or admin role in the group`;
}

export function registerCrudRoutes(app: App, ctx: AppContext) {
  const { db, repos, config } = ctx;

  // ---------------------------------------------------------------------------------------------------------------
  // Create

  app.post("/api/repos", async (c) => {
    const current = requireUser(c, "write");
    const input = await readBody(c, createSchema);
    const ns = input.namespace ? getNamespaceByPath(db, input.namespace) : namespaceOfUser(db, current.user.id);
    if (!ns) throw fail.notFound("Namespace not found");
    const p = principal(c);
    if (!canCreateIn(db, p, ns)) throw fail.forbidden(createDeniedMessage(ns, current.user.id));
    const nameProblem = repoNameProblem(input.name);
    if (nameProblem) throw fail.invalid(nameProblem);
    const defaultBranch = input.defaultBranch || getInstanceSettings(db).defaultBranch;
    const branchProblem = refNameProblem(defaultBranch);
    if (branchProblem) throw fail.invalid(`Invalid default branch: ${branchProblem}`);
    if (input.visibility === "public" && !publicReposAllowed(db)) throw fail.forbidden("Public repositories are turned off on this server");
    const repo = await createRepository(ctx, {
      namespace: ns,
      name: input.name,
      description: input.description,
      visibility: input.visibility,
      defaultBranch,
      createdBy: current.user.id,
      initReadme: input.initReadme ? gitIdentityOf(config, current.user) : null,
    });
    audit(c, "repo.create", { type: "repo", id: repo.id }, { fullName: repoFullName(db, repo), visibility: repo.visibility, initReadme: !!input.initReadme });
    return c.json(await repositoryDto(ctx, p, repo), 201);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Read

  app.get("/api/repos/:owner/:repo", async (c) => {
    const rq = loadRepo(c, "read");
    return c.json(await repositoryDto(ctx, rq.p, rq.repo));
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Update

  app.patch("/api/repos/:owner/:repo", async (c) => {
    // maintain is the minimum for every field; name, visibility and archived need admin (checked below).
    const rq = loadRepo(c, "maintain", { mutation: true, allowArchived: true });
    const { repo } = rq;
    const actorId = requireUser(c, "write").user.id;
    const input = await readBody(c, updateSchema);
    const admin = atLeast(rq.access.level, "admin");
    const settings = repoSettings(repo);
    const methods = input.mergeMethods ? MERGE_METHOD_ORDER.filter((method) => input.mergeMethods!.includes(method)) : settings.mergeMethods;
    const defaultMethod = input.defaultMergeMethod ?? settings.defaultMergeMethod;

    // 1. What would change. Values equal to the current ones are no-ops: they need no role and are fine on archived repositories.
    const wants = {
      name: input.name !== undefined && input.name !== repo.name,
      visibility: input.visibility !== undefined && input.visibility !== repo.visibility,
      archived: input.archived !== undefined && input.archived !== !!repo.archived_at,
      description: input.description !== undefined && input.description !== repo.description,
      defaultBranch: input.defaultBranch !== undefined && input.defaultBranch !== repo.default_branch,
      allowForking: input.allowForking !== undefined && input.allowForking !== !!repo.allow_forking,
      deleteBranchOnMerge: input.deleteBranchOnMerge !== undefined && input.deleteBranchOnMerge !== !!repo.delete_branch_on_merge,
      mergeMethods: input.mergeMethods !== undefined && methods.join() !== settings.mergeMethods.join(),
      defaultMergeMethod: input.defaultMergeMethod !== undefined && defaultMethod !== settings.defaultMergeMethod,
    };
    const requested = Object.entries(wants).filter(([, changed]) => changed).map(([field]) => field);
    if (requested.length === 0) return c.json(await repositoryDto(ctx, rq.p, repo));

    // 2. Roles and the archived state.
    for (const field of ["name", "visibility", "archived"] as const)
      if (wants[field] && !admin) throw fail.forbidden(`Changing the ${field === "archived" ? "archived state" : field} requires the admin role on the repository`);
    if (repo.archived_at && (requested.length > 1 || !wants.archived)) throw fail.forbidden("This repository is archived and read-only; un-archive it first");

    // 3. Validation.
    if (wants.name) {
      const problem = repoNameProblem(input.name!);
      if (problem) throw fail.invalid(problem);
      if (db.query("SELECT 1 FROM repositories WHERE namespace_id = ? AND name_key = ? AND id != ?").get(repo.namespace_id, repoNameKey(input.name!), repo.id))
        throw fail.conflict(`A repository named ${input.name} already exists in this namespace`);
    }
    if (wants.visibility && input.visibility === "public" && !publicReposAllowed(db)) throw fail.forbidden("Public repositories are turned off on this server");
    if ((wants.mergeMethods || wants.defaultMergeMethod) && !methods.includes(defaultMethod))
      throw fail.invalid(`The default merge method (${defaultMethod}) must be one of the allowed merge methods (${methods.join(", ")}); send defaultMergeMethod as well`);
    if (wants.defaultBranch) {
      const problem = refNameProblem(input.defaultBranch!);
      if (problem) throw fail.invalid(`Invalid default branch: ${problem}`);
      // The default branch must exist; an empty repository has no branches yet and accepts any valid name.
      const git = repoGit(repos, repo.id);
      if (!(await commitOf(git, HEADS + input.defaultBranch!)) && (await countRefs(git)).branches > 0)
        throw fail.invalid(`The branch ${input.defaultBranch} does not exist: the default branch must be an existing branch`);
    }

    // 4. Apply: git's HEAD first (the only asynchronous part), then the database in one synchronous step.
    if (wants.defaultBranch) await repos.git.run(["symbolic-ref", "HEAD", HEADS + input.defaultBranch!], { gitDir: repos.path(repo.id) });
    const columns: Record<string, string | number | null> = {};
    if (wants.name) Object.assign(columns, { name: input.name!, name_key: repoNameKey(input.name!) });
    if (wants.visibility) columns.visibility = input.visibility!;
    if (wants.archived) columns.archived_at = input.archived ? now() : null;
    if (wants.description) columns.description = input.description!;
    if (wants.defaultBranch) columns.default_branch = input.defaultBranch!;
    if (wants.allowForking) columns.allow_forking = input.allowForking ? 1 : 0;
    if (wants.deleteBranchOnMerge) columns.delete_branch_on_merge = input.deleteBranchOnMerge ? 1 : 0;
    if (wants.mergeMethods) columns.merge_methods = JSON.stringify(methods);
    if (wants.defaultMergeMethod) columns.default_merge_method = defaultMethod;
    const names = Object.keys(columns);
    try {
      const result = db.query(`UPDATE repositories SET ${names.map((name) => `${name} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...names.map((name) => columns[name]!), now(), repo.id);
      if (result.changes === 0) throw fail.notFound("Repository not found");
    } catch (error) {
      if (isUniqueViolation(error)) throw fail.conflict(`A repository named ${input.name} already exists in this namespace`);
      throw error;
    }

    // 5. Audit and events.
    const updated = getRepo(db, repo.id)!;
    const target = { type: "repo", id: repo.id };
    const fullName = repoFullName(db, updated);
    if (wants.name) {
      const from = repoFullName(db, repo); // the row loaded before the update still has the old name
      audit(c, "repo.rename", target, { from, to: fullName });
      await ctx.events.emit("repo.renamed", { repoId: repo.id, actorId, from, to: fullName });
    }
    if (wants.visibility) {
      audit(c, "repo.visibility", target, { fullName, from: repo.visibility, to: updated.visibility });
      await ctx.events.emit("repo.visibility", { repoId: repo.id, actorId, from: repo.visibility, to: updated.visibility });
    }
    if (wants.archived) audit(c, updated.archived_at ? "repo.archive" : "repo.unarchive", target, { fullName });
    const after = repoSettings(updated);
    const settingsChanges: Record<string, { from: unknown; to: unknown }> = {};
    if (wants.description) settingsChanges.description = { from: repo.description, to: updated.description };
    if (wants.defaultBranch) settingsChanges.defaultBranch = { from: repo.default_branch, to: updated.default_branch };
    if (wants.allowForking) settingsChanges.allowForking = { from: settings.allowForking, to: after.allowForking };
    if (wants.deleteBranchOnMerge) settingsChanges.deleteBranchOnMerge = { from: settings.deleteBranchOnMerge, to: after.deleteBranchOnMerge };
    if (wants.mergeMethods) settingsChanges.mergeMethods = { from: settings.mergeMethods, to: after.mergeMethods };
    if (wants.defaultMergeMethod) settingsChanges.defaultMergeMethod = { from: settings.defaultMergeMethod, to: after.defaultMergeMethod };
    if (Object.keys(settingsChanges).length > 0) audit(c, "repo.update", target, { fullName, changes: settingsChanges });
    return c.json(await repositoryDto(ctx, rq.p, updated));
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Delete

  app.delete("/api/repos/:owner/:repo", async (c) => {
    const rq = loadRepo(c, "admin", { mutation: true, allowArchived: true });
    const input = await readBody(c, deleteSchema);
    const fullName = repoFullName(db, rq.repo);
    if (input.confirm.trim().toLowerCase() !== fullName.toLowerCase()) throw fail.invalid(`Type the repository's full name (${fullName}) to confirm the deletion`);
    await deleteRepository(ctx, rq.repo, requireUser(c, "write").user.id);
    audit(c, "repo.delete", { type: "repo", id: rq.repo.id }, { fullName, visibility: rq.repo.visibility, fork: !!rq.repo.fork_of_id });
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Transfer

  app.post("/api/repos/:owner/:repo/transfer", async (c) => {
    const rq = loadRepo(c, "admin", { mutation: true });
    const repo: RepoRow = rq.repo;
    // Moving a repository out of a namespace is its owner's decision (the user, a group admin, an instance administrator);
    // the admin role on the repository alone, e.g. an invited collaborator's, is not enough.
    const source = getNamespace(db, repo.namespace_id)!;
    if (!ownsNamespace(db, rq.p, source))
      throw fail.forbidden(source.kind === "user" ? `Only ${source.path} can transfer this repository` : `Only admins of ${source.path} can transfer its repositories`);
    const input = await readBody(c, transferSchema);
    const target = getNamespaceByPath(db, input.namespace);
    if (!target) throw fail.notFound("Namespace not found");
    if (target.id === repo.namespace_id) throw fail.invalid("The repository already belongs to that namespace");
    if (!canCreateIn(db, rq.p, target)) throw fail.forbidden(`You cannot create repositories in ${target.path}, so you cannot transfer a repository there`);
    const taken = () => fail.conflict(`A repository named ${repo.name} already exists in ${target.path}`);
    if (db.query("SELECT 1 FROM repositories WHERE namespace_id = ? AND name_key = ?").get(target.id, repo.name_key)) throw taken();
    const from = repoFullName(db, repo);
    try {
      db.query("UPDATE repositories SET namespace_id = ?, updated_at = ? WHERE id = ?").run(target.id, now(), repo.id);
    } catch (error) {
      if (isUniqueViolation(error)) throw taken();
      throw error;
    }
    const updated = getRepo(db, repo.id)!;
    const to = repoFullName(db, updated);
    audit(c, "repo.transfer", { type: "repo", id: repo.id }, { from, to });
    await ctx.events.emit("repo.renamed", { repoId: repo.id, actorId: requireUser(c, "write").user.id, from, to });
    return c.json(await repositoryDto(ctx, rq.p, updated));
  });
}
