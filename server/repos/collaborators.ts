/**
 * Collaborators: people with a direct role on a repository (repo_members) and groups it is shared with
 * (repo_group_shares). New people get in through invitations (./invitations.ts); here their role can be changed and
 * they (or a group) can be removed. Revoking access stays possible on archived repositories.
 */
import { z } from "zod";
import type { CollaboratorsResponse } from "../../shared/types";
import { assertRepoLevel } from "../access";
import { audit } from "../auth/audit";
import { now } from "../db";
import { findGroup } from "../groups-core";
import { type App, type AppContext, fail, requireUser } from "../http";
import { getUser, getUserByHandle, type UserRow } from "../users-core";
import { loadRepo } from "./guard";
import { collaboratorsOf, groupCollaboratorOf, pendingInvitationsOf, userCollaboratorOf } from "./serialize";
import { readBody, roleField } from "./util";

const roleSchema = z.object({ role: roleField }).strict();

/** A user addressed in a path: by ID or handle (email addresses do not belong in URLs). */
function userParam(ctx: AppContext, raw: string): UserRow | null {
  const value = raw.trim();
  if (!value || value.includes("@")) return null;
  return getUser(ctx.db, value.toLowerCase()) ?? getUserByHandle(ctx.db, value);
}

export function registerCollaboratorRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.get("/api/repos/:owner/:repo/collaborators", (c) => {
    const rq = loadRepo(c, "maintain");
    const response: CollaboratorsResponse = { collaborators: collaboratorsOf(db, rq.repo.id), invitations: pendingInvitationsOf(db, rq.repo.id) };
    return c.json(response);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // People

  app.put("/api/repos/:owner/:repo/collaborators/users/:userId", async (c) => {
    const rq = loadRepo(c, "admin", { mutation: true });
    const { role } = await readBody(c, roleSchema);
    const target = userParam(ctx, c.req.param("userId"));
    const existing = target ? userCollaboratorOf(db, rq.repo.id, target.id) : null;
    if (!target || !existing) throw fail.notFound("This person is not a collaborator on the repository; invite them to give them access");
    if (existing.role !== role) {
      db.query("UPDATE repo_members SET role = ? WHERE repo_id = ? AND user_id = ?").run(role, rq.repo.id, target.id);
      audit(c, "repo.collaborator.update", { type: "repo", id: rq.repo.id }, { userId: target.id, handle: target.handle, from: existing.role, to: role });
    }
    return c.json(userCollaboratorOf(db, rq.repo.id, target.id));
  });

  app.delete("/api/repos/:owner/:repo/collaborators/users/:userId", (c) => {
    // Administrators remove anyone; collaborators can always remove themselves. Archived repositories allow both.
    const rq = loadRepo(c, "read", { mutation: true, allowArchived: true });
    const current = requireUser(c, "write");
    const target = userParam(ctx, c.req.param("userId"));
    const self = !!target && target.id === current.user.id;
    if (!self) assertRepoLevel(db, rq.p, rq.repo, "admin");
    const existing = target ? userCollaboratorOf(db, rq.repo.id, target.id) : null;
    if (!target || !existing) throw fail.notFound("This person is not a collaborator on the repository");
    db.query("DELETE FROM repo_members WHERE repo_id = ? AND user_id = ?").run(rq.repo.id, target.id);
    audit(c, "repo.collaborator.remove", { type: "repo", id: rq.repo.id }, { userId: target.id, handle: target.handle, role: existing.role, self });
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Groups

  app.put("/api/repos/:owner/:repo/collaborators/groups/:groupIdOrSlug", async (c) => {
    const rq = loadRepo(c, "admin", { mutation: true });
    const { role } = await readBody(c, roleSchema);
    const group = findGroup(db, c.req.param("groupIdOrSlug"));
    if (!group) throw fail.notFound("Group not found");
    const existing = groupCollaboratorOf(db, rq.repo.id, group.id);
    if (!existing) {
      db.query("INSERT INTO repo_group_shares (repo_id, group_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)").run(rq.repo.id, group.id, role, requireUser(c, "write").user.id, now());
      audit(c, "repo.group_share.add", { type: "repo", id: rq.repo.id }, { groupId: group.id, slug: group.slug, role });
    } else if (existing.role !== role) {
      db.query("UPDATE repo_group_shares SET role = ? WHERE repo_id = ? AND group_id = ?").run(role, rq.repo.id, group.id);
      audit(c, "repo.group_share.update", { type: "repo", id: rq.repo.id }, { groupId: group.id, slug: group.slug, from: existing.role, to: role });
    }
    return c.json(groupCollaboratorOf(db, rq.repo.id, group.id));
  });

  app.delete("/api/repos/:owner/:repo/collaborators/groups/:groupIdOrSlug", (c) => {
    const rq = loadRepo(c, "admin", { mutation: true, allowArchived: true });
    const group = findGroup(db, c.req.param("groupIdOrSlug"));
    const existing = group ? groupCollaboratorOf(db, rq.repo.id, group.id) : null;
    if (!group || !existing) throw fail.notFound("The repository is not shared with this group");
    db.query("DELETE FROM repo_group_shares WHERE repo_id = ? AND group_id = ?").run(rq.repo.id, group.id);
    audit(c, "repo.group_share.remove", { type: "repo", id: rq.repo.id }, { groupId: group.id, slug: group.slug, role: existing.role });
    return c.body(null, 204);
  });
}
