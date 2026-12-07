import { z } from "zod";
import type { Group, GroupDetail, GroupMember, GroupRole } from "../../shared/types";
import { principal } from "../access";
import { now } from "../db";
import { type GroupRow, countGroupAdmins, createGroup, findGroup, getGroup, memberRole, toGroup, toGroups } from "../groups-core";
import { type App, type AppC, type UserActor, actor, fail, queryParams, requireScope, requireUser } from "../http";
import { isNamespaceTaken, namespaceOfGroup, renameNamespace } from "../namespaces-core";
import { deleteRepository, type RepoRow } from "../repos-core";
import { getInstanceSettings } from "../settings-core";
import { getUser, getUserByHandle } from "../users-core";
import { audit } from "./audit";
import { deriveSlug } from "./handles";
import type { AuthRuntime } from "./runtime";
import { escapeLike, hasAdminPowers, isUniqueViolation, nameField, namespaceField, readJson } from "./util";

const roleSchema = z.enum(["read", "write", "maintain", "admin"]);

const descriptionField = z
  .string()
  .trim()
  .max(1000, "Description is too long (1000 characters at most)")
  .refine((value) => !value.includes("\u0000"), "Invalid description");

const createSchema = z.object({ name: nameField, slug: namespaceField.optional(), description: descriptionField.optional() }).strict();
const updateSchema = z.object({ name: nameField.optional(), slug: namespaceField.optional(), description: descriptionField.optional() }).strict();
const deleteSchema = z.object({ confirm: z.string().max(100) }).strict();
const memberSchema = z.object({ role: roleSchema }).strict();

const listSchema = z.object({
  scope: z.enum(["mine", "all"]).default("mine"),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

const ROLE_ORDER = "CASE m.role WHEN 'admin' THEN 0 WHEN 'maintain' THEN 1 WHEN 'write' THEN 2 ELSE 3 END";

export function registerGroupRoutes(app: App, rt: AuthRuntime) {
  const { ctx } = rt;
  const { db } = ctx;

  const groupOr404 = (c: AppC): GroupRow => {
    const row = findGroup(db, c.req.param("idOrSlug") ?? "");
    if (!row) throw fail.notFound("Group not found");
    return row;
  };

  /** The viewer for DTOs: the caller, with their memberships read afresh (they may have just changed). */
  const viewerOf = (c: AppC) => {
    const current = actor(c);
    if (current.kind === "user") current.groupRoles = undefined;
    return principal(c);
  };

  /** Group admins and administrators (with the admin scope) manage a group; returns the caller's own role. */
  const callerRole = (current: UserActor, group: GroupRow): { role: GroupRole | null; manager: boolean; instanceAdmin: boolean } => {
    const role = memberRole(db, group.id, current.user.id);
    const instanceAdmin = hasAdminPowers(current);
    return { role, instanceAdmin, manager: role === "admin" || instanceAdmin };
  };

  const members = (groupId: string): GroupMember[] =>
    (
      db
        .query(
          `SELECT m.role, m.added_at, u.id, u.name, u.handle FROM group_members m JOIN users u ON u.id = m.user_id
           WHERE m.group_id = ? ORDER BY ${ROLE_ORDER}, lower(u.name), u.id`,
        )
        .all(groupId) as { role: GroupRole; added_at: string; id: string; name: string; handle: string }[]
    ).map((row) => ({ user: { id: row.id, name: row.name, handle: row.handle }, role: row.role, addedAt: row.added_at }));

  const memberOf = (groupId: string, userId: string): GroupMember => members(groupId).find((m) => m.user.id === userId)!;

  /** The target of a membership route: a user ID, or a handle. */
  const targetUser = (value: string) => getUser(db, value.toLowerCase()) ?? getUserByHandle(db, value);

  // ---------------------------------------------------------------------------------------------------------------

  app.get("/api/groups", (c) => {
    const current = requireUser(c, "read");
    const { scope, q, limit } = queryParams(c, listSchema);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (scope === "mine") {
      where.push("g.id IN (SELECT group_id FROM group_members WHERE user_id = ?)");
      params.push(current.user.id);
    }
    if (q) {
      where.push("(g.name LIKE ? ESCAPE '\\' OR g.slug LIKE ? ESCAPE '\\')");
      params.push(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`);
    }
    const rows = db
      .query(`SELECT g.* FROM groups g ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY lower(g.name), g.id LIMIT ?`)
      .all(...params, limit) as GroupRow[];
    return c.json(toGroups(db, viewerOf(c), rows) satisfies Group[]);
  });

  app.post("/api/groups", async (c) => {
    const current = requireUser(c, "write");
    if (getInstanceSettings(db).groupCreation === "admins" && !hasAdminPowers(current)) throw fail.forbidden("Only administrators can create groups");
    const input = await readJson(c, createSchema);
    if (input.slug && isNamespaceTaken(db, input.slug)) throw fail.conflict(`The name "${input.slug}" is already taken by a user or a group`);
    let row: GroupRow;
    try {
      row = db
        .transaction(() => {
          if (input.slug && isNamespaceTaken(db, input.slug)) throw fail.conflict(`The name "${input.slug}" is already taken by a user or a group`);
          return createGroup(db, { name: input.name, slug: input.slug ?? deriveSlug(db, input.name), description: input.description, createdBy: current.user.id, adminUserId: current.user.id });
        })
        .immediate();
    } catch (error) {
      if (isUniqueViolation(error)) throw fail.conflict("That name is already taken by a user or a group");
      throw error;
    }
    audit(c, "group.create", { type: "group", id: row.id }, { slug: row.slug, name: row.name });
    return c.json(toGroup(db, viewerOf(c), row) satisfies Group, 201);
  });

  // Groups and their namespaces are visible to everyone; only their member lists are limited to signed-in callers.
  app.get("/api/groups/:idOrSlug", (c) => {
    requireScope(c, "read");
    const row = groupOr404(c);
    const signedIn = actor(c).kind === "user";
    return c.json({ group: toGroup(db, viewerOf(c), row), members: signedIn ? members(row.id) : [] } satisfies GroupDetail);
  });

  app.patch("/api/groups/:idOrSlug", async (c) => {
    const current = requireUser(c, "write");
    const row = groupOr404(c);
    if (!callerRole(current, row).manager) throw fail.forbidden("Only group admins can change the group");
    const input = await readJson(c, updateSchema);
    try {
      db.transaction(() => {
        if (input.slug !== undefined && input.slug !== row.slug) {
          if (isNamespaceTaken(db, input.slug)) throw fail.conflict(`The name "${input.slug}" is already taken by a user or a group`);
          renameNamespace(db, namespaceOfGroup(db, row.id).id, input.slug);
        }
        db.query("UPDATE groups SET name = ?, description = ?, updated_at = ? WHERE id = ?").run(input.name ?? row.name, input.description ?? row.description, now(), row.id);
      }).immediate();
    } catch (error) {
      if (isUniqueViolation(error)) throw fail.conflict("That name is already taken by a user or a group");
      throw error;
    }
    const updated = getGroup(db, row.id)!;
    const changes: Record<string, { from: string; to: string }> = {};
    for (const key of ["name", "slug", "description"] as const) if (updated[key] !== row[key]) changes[key] = { from: row[key], to: updated[key] };
    if (Object.keys(changes).length > 0) audit(c, "group.update", { type: "group", id: row.id }, { changes });
    return c.json(toGroup(db, viewerOf(c), updated) satisfies Group);
  });

  app.delete("/api/groups/:idOrSlug", async (c) => {
    const current = requireUser(c, "write");
    const row = groupOr404(c);
    if (!callerRole(current, row).manager) throw fail.forbidden("Only group admins can delete the group");
    const input = await readJson(c, deleteSchema);
    if (input.confirm !== row.slug) throw fail.invalid(`Type the group's slug ("${row.slug}") to confirm the deletion`);
    // The group's repositories go first (the namespace cannot disappear while it still owns repositories).
    const deleted: string[] = [];
    for (let pass = 0; pass < 3; pass++) {
      const repos = db.query("SELECT r.* FROM repositories r JOIN namespaces n ON n.id = r.namespace_id WHERE n.group_id = ?").all(row.id) as RepoRow[];
      if (repos.length === 0) break;
      for (const repo of repos) {
        await deleteRepository(ctx, repo, current.user.id);
        deleted.push(repo.name);
      }
    }
    try {
      db.query("DELETE FROM groups WHERE id = ?").run(row.id);
    } catch (error) {
      if (error instanceof Error && /FOREIGN KEY/i.test(error.message)) throw fail.conflict("A repository was created in the group while it was being deleted; try again");
      throw error;
    }
    audit(c, "group.delete", { type: "group", id: row.id }, { slug: row.slug, name: row.name, repositories: deleted.length, repositoryNames: deleted.slice(0, 100) });
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Members

  app.put("/api/groups/:idOrSlug/members/:userId", async (c) => {
    const current = requireUser(c, "write");
    const row = groupOr404(c);
    if (!callerRole(current, row).manager) throw fail.forbidden("Only group admins can manage members");
    const { role } = await readJson(c, memberSchema);
    const target = targetUser(c.req.param("userId"));
    if (!target) throw fail.notFound("User not found");
    if (target.status === "disabled") throw fail.conflict("Disabled users cannot be added to groups");
    const previous = db
      .transaction(() => {
        const existing = memberRole(db, row.id, target.id);
        if (existing === "admin" && role !== "admin" && countGroupAdmins(db, row.id) <= 1) throw fail.conflict("A group needs at least one admin: make someone else an admin first");
        db.query(
          `INSERT INTO group_members (group_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(group_id, user_id) DO UPDATE SET role = excluded.role`,
        ).run(row.id, target.id, role, current.user.id, now());
        return existing;
      })
      .immediate();
    if (previous === null) audit(c, "group.member.add", { type: "group", id: row.id }, { userId: target.id, role });
    else if (previous !== role) audit(c, "group.member.update", { type: "group", id: row.id }, { userId: target.id, from: previous, to: role });
    return c.json(memberOf(row.id, target.id) satisfies GroupMember);
  });

  app.delete("/api/groups/:idOrSlug/members/:userId", (c) => {
    const current = requireUser(c, "write");
    const row = groupOr404(c);
    const target = targetUser(c.req.param("userId"));
    const self = target?.id === current.user.id;
    if (!self && !callerRole(current, row).manager) throw fail.forbidden("Only group admins can remove members");
    if (!target) throw fail.notFound("This user is not a member of the group");
    const removed = db
      .transaction(() => {
        const existing = memberRole(db, row.id, target.id);
        if (!existing) throw fail.notFound("This user is not a member of the group");
        if (existing === "admin" && countGroupAdmins(db, row.id) <= 1) throw fail.conflict("A group needs at least one admin: make someone else an admin first");
        db.query("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").run(row.id, target.id);
        return existing;
      })
      .immediate();
    audit(c, "group.member.remove", { type: "group", id: row.id }, { userId: target.id, role: removed, self });
    return c.body(null, 204);
  });
}
