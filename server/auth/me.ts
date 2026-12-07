import { z } from "zod";
import type { DirectoryUser, GroupRole, Me, MyGroup } from "../../shared/types";
import type { Principal } from "../access";
import { type DB, now } from "../db";
import { type GroupRow, toGroups } from "../groups-core";
import { type App, fail, queryParams, requireUser } from "../http";
import { isNamespaceTaken, namespaceOfUser, renameNamespace } from "../namespaces-core";
import { deleteUserSessions, getUser, toDirectoryUser, toUser, type UserRow } from "../users-core";
import { audit } from "./audit";
import type { AuthRuntime } from "./runtime";
import { escapeLike, hashPassword, nameField, namespaceField, passwordField, readJson, requireSession, verifyPassword } from "./util";

/** The groups a user is a member of, by name, each with the user's role in it. */
export function groupRowsOfUser(db: DB, userId: string): (GroupRow & { my_role: GroupRole })[] {
  return db
    .query("SELECT g.*, m.role AS my_role FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY lower(g.name), g.id")
    .all(userId) as (GroupRow & { my_role: GroupRole })[];
}

/** Pending, unexpired repository invitations addressed to the user. */
export function countPendingInvitations(db: DB, userId: string): number {
  return (db.query("SELECT count(*) AS n FROM repo_invitations WHERE invitee_id = ? AND expires_at > ?").get(userId, now()) as { n: number }).n;
}

/**
 * The `Me` document for a user and how this request authenticated. Every group in it is one the user belongs to, so
 * `myRole` is always set: it is read from the membership itself, never from a cache.
 */
export function buildMe(db: DB, user: UserRow, auth: Me["auth"]): Me {
  const viewer: Principal = { kind: "user", user };
  const rows = groupRowsOfUser(db, user.id);
  const roles = new Map(rows.map((row) => [row.id, row.my_role]));
  const groups: MyGroup[] = toGroups(db, viewer, rows).map((group) => ({ ...group, myRole: roles.get(group.id)! }));
  return { user: toUser(db, user), groups, pendingInvitations: countPendingInvitations(db, user.id), auth };
}

const updateSchema = z.object({ name: nameField.optional(), handle: namespaceField.optional() }).strict();

const passwordSchema = z
  .object({
    currentPassword: z.string().max(1024).optional(),
    newPassword: passwordField,
  })
  .strict();

const directorySchema = z.object({
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export function registerMeRoutes(app: App, rt: AuthRuntime) {
  const { db } = rt.ctx;

  app.get("/api/me", (c) => {
    const current = requireUser(c, "read");
    return c.json(buildMe(db, current.user, { method: current.via, scopes: current.scopes, tokenId: current.tokenId }));
  });

  app.patch("/api/me", async (c) => {
    const current = requireUser(c, "write");
    const input = await readJson(c, updateSchema);
    const before = current.user;
    let handleFrom: string | null = null;
    db.transaction(() => {
      if (input.handle !== undefined && input.handle !== before.handle) {
        if (isNamespaceTaken(db, input.handle)) throw fail.conflict(`The handle "${input.handle}" is already taken`);
        renameNamespace(db, namespaceOfUser(db, before.id).id, input.handle);
        handleFrom = before.handle;
      }
      if (input.name !== undefined && input.name !== before.name) db.query("UPDATE users SET name = ?, updated_at = ? WHERE id = ?").run(input.name, now(), before.id);
    }).immediate();
    const after = getUser(db, before.id)!;
    const target = { type: "user", id: before.id };
    if (after.name !== before.name) audit(c, "user.update", target, { name: { from: before.name, to: after.name } });
    if (handleFrom !== null) audit(c, "user.handle", target, { from: handleFrom, to: after.handle });
    return c.json(buildMe(db, after, { method: current.via, scopes: current.scopes, tokenId: current.tokenId }));
  });

  app.post("/api/me/password", async (c) => {
    const current = requireSession(c);
    const input = await readJson(c, passwordSchema);
    const user = getUser(db, current.user.id)!;
    const hash = user.password_hash;
    if (hash && !user.must_change_password) {
      if (!input.currentPassword) throw fail.invalid("Enter your current password", [{ code: "custom", path: ["currentPassword"], message: "Required" }]);
      rt.limits.passwordChange.assertAllowed(user.id, c);
      if (!(await verifyPassword(input.currentPassword, hash))) {
        rt.limits.passwordChange.record(user.id);
        throw fail.forbidden("Current password is incorrect");
      }
    }
    if (hash && (await verifyPassword(input.newPassword, hash))) throw fail.invalid("Choose a password that is different from the current one");
    const newHash = await hashPassword(input.newPassword);
    db.transaction(() => {
      db.query("UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?").run(newHash, now(), user.id);
      deleteUserSessions(db, user.id, current.sessionId);
    })();
    rt.limits.passwordChange.clear(user.id);
    audit(c, "user.password_change", { type: "user", id: user.id });
    return c.body(null, 204);
  });

  // The directory: any signed-in user may find others by name, handle or email (pickers for members, collaborators and
  // invitations). Disabled users are not listed; invited ones are (they can be given roles before their first sign-in).
  app.get("/api/users", (c) => {
    requireUser(c, "read");
    const { q, limit } = queryParams(c, directorySchema);
    const contains = `%${escapeLike(q ?? "")}%`;
    const prefix = `${escapeLike(q ?? "")}%`;
    const rows = db
      .query(
        `SELECT id, name, handle, email FROM users
         WHERE status IN ('active', 'invited')
           AND (name LIKE ?1 ESCAPE '\\' OR handle LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\')
         ORDER BY (name LIKE ?2 ESCAPE '\\' OR handle LIKE ?2 ESCAPE '\\' OR email LIKE ?2 ESCAPE '\\') DESC, lower(name), id
         LIMIT ?3`,
      )
      .all(contains, prefix, limit) as UserRow[];
    return c.json(rows.map(toDirectoryUser) satisfies DirectoryUser[]);
  });
}
