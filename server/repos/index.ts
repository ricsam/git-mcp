import type { ServerModule } from "../module";
import { registerCollaboratorRoutes } from "./collaborators";
import { registerCrudRoutes } from "./crud";
import { registerForkRoutes } from "./forks";
import { registerInvitationRoutes, startInvitationPurge } from "./invitations";
import { registerListingRoutes } from "./listing";
import { registerProtectionRoutes } from "./protections";

/**
 * Namespaces, repositories, forks, collaborators, invitations and branch protection. The contract is
 * internal-docs/api.md (repos).
 *
 * Files: listing (namespaces, explore/mine/member, keyset pages), crud (create, read, update, delete, transfer), forks,
 * collaborators (people and group shares), invitations (+ the purge job), protections (branch rules), guard (loading a
 * repository for a request with the access checks), serialize (collaborator and invitation DTOs), util.
 * Shared repository rows and DTO conversion live in server/repos-core.ts; access decisions in server/access.ts.
 */
export const reposModule: ServerModule = {
  name: "repos",
  register(app, ctx) {
    registerListingRoutes(app, ctx);
    registerCrudRoutes(app, ctx);
    registerForkRoutes(app, ctx);
    registerCollaboratorRoutes(app, ctx);
    registerInvitationRoutes(app, ctx);
    registerProtectionRoutes(app, ctx);
  },
  start: (ctx) => startInvitationPurge(ctx.db),
};
