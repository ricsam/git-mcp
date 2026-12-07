/**
 * Forks. A fork is a full copy of the repository's branches and tags in a namespace of the forker's choice
 * (server/git/store.ts `fork`), linked to its parent through `fork_of_id`. It keeps the parent's visibility and is a
 * repository in its own right afterwards: deleting the parent leaves it in place, without a parent.
 */
import { z } from "zod";
import { repoNameProblem } from "../../shared/names";
import { canCreateIn, effectiveVisibility } from "../access";
import { audit } from "../auth/audit";
import { type App, type AppContext, fail, requireUser } from "../http";
import { getNamespaceByPath, namespaceOfUser } from "../namespaces-core";
import { createRepository, repoFullName } from "../repos-core";
import { loadRepo, repositoryDto } from "./guard";
import { listRepos } from "./listing";
import { limitParam, readBody, readQuery } from "./util";

const forkSchema = z
  .object({
    namespace: z.string().trim().max(100).optional(),
    name: z.string().max(200).optional(),
  })
  .strict();

const forksQuery = z.object({
  sort: z.enum(["updated", "name", "created", "pushed"]).default("updated"),
  cursor: z.string().max(1000).optional(),
  limit: limitParam,
});

export function registerForkRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  /** The direct forks of a repository that the caller can read. */
  app.get("/api/repos/:owner/:repo/forks", (c) => {
    const rq = loadRepo(c, "read");
    return c.json(listRepos(ctx, rq.p, { ...readQuery(c, forksQuery), forkOfId: rq.repo.id }));
  });

  app.post("/api/repos/:owner/:repo/forks", async (c) => {
    // Forking only reads the source, so archived repositories can be forked too.
    const rq = loadRepo(c, "read", { mutation: true, allowArchived: true });
    const { repo: source } = rq;
    const current = requireUser(c, "write");
    if (!source.allow_forking) throw fail.forbidden("Forking is turned off for this repository");
    const input = await readBody(c, forkSchema, { emptyAs: {} });
    const ns = input.namespace ? getNamespaceByPath(db, input.namespace) : namespaceOfUser(db, current.user.id);
    if (!ns) throw fail.notFound("Namespace not found");
    if (!canCreateIn(db, rq.p, ns)) throw fail.forbidden(`You cannot create repositories in ${ns.path}, so you cannot fork there`);
    const name = input.name || source.name;
    const problem = repoNameProblem(name);
    if (problem) throw fail.invalid(problem);
    const fork = await createRepository(ctx, {
      namespace: ns,
      name,
      // The fork keeps the source's visibility (as it acts: a public repository on a server without public repositories is internal).
      visibility: effectiveVisibility(db, source.visibility),
      defaultBranch: source.default_branch,
      createdBy: current.user.id,
      forkOf: source,
    });
    const forkName = repoFullName(db, fork);
    audit(c, "repo.fork", { type: "repo", id: fork.id }, { fullName: forkName, source: repoFullName(db, source), sourceId: source.id, visibility: fork.visibility });
    return c.json(await repositoryDto(ctx, rq.p, fork), 201);
  });
}
