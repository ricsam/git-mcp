import type { Group, GroupRole } from "../shared/types";
import { groupRoles, type Principal, readableReposSql } from "./access";
import { type DB, now } from "./db";
import { insertNamespace, uniqueNamespacePath } from "./namespaces-core";

export interface GroupRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export function getGroup(db: DB, id: string): GroupRow | null {
  return (db.query("SELECT * FROM groups WHERE id = ?").get(id) as GroupRow | null) ?? null;
}

export function getGroupBySlug(db: DB, slug: string): GroupRow | null {
  return (db.query("SELECT * FROM groups WHERE slug = ?").get(slug.toLowerCase()) as GroupRow | null) ?? null;
}

/** A free slug (namespace path) derived from the preferred value ("design-team", "design-team-2", …). */
export function uniqueSlug(db: DB, preferred: string): string {
  return uniqueNamespacePath(db, preferred, "group");
}

export interface CreateGroupInput {
  name: string;
  /** Validated and checked free by the caller (shared/names.ts slugProblem, isNamespaceTaken); derived when omitted. */
  slug?: string;
  description?: string;
  createdBy: string | null;
  /** Initial group admin (usually the creator). */
  adminUserId: string | null;
}

/** Creates a group, its namespace and the initial admin membership atomically. */
export function createGroup(db: DB, input: CreateGroupInput): GroupRow {
  const id = crypto.randomUUID();
  const at = now();
  db.transaction(() => {
    const slug = (input.slug ?? uniqueSlug(db, input.name)).toLowerCase();
    db.query("INSERT INTO groups (id, slug, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id,
      slug,
      input.name.trim(),
      input.description?.trim() ?? "",
      input.createdBy,
      at,
      at,
    );
    insertNamespace(db, { path: slug, kind: "group", groupId: id });
    if (input.adminUserId)
      db.query("INSERT INTO group_members (group_id, user_id, role, added_by, added_at) VALUES (?, ?, 'admin', ?, ?)").run(id, input.adminUserId, input.createdBy, at);
  })();
  return getGroup(db, id)!;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a string has the shape of a UUID (slugs cannot, so that /api/groups/:idOrSlug is unambiguous). */
export function looksLikeUuid(value: string): boolean {
  return UUID.test(value);
}

/** A group by ID or slug. */
export function findGroup(db: DB, idOrSlug: string): GroupRow | null {
  return looksLikeUuid(idOrSlug) ? getGroup(db, idOrSlug.toLowerCase()) : getGroupBySlug(db, idOrSlug);
}

export function memberRole(db: DB, groupId: string, userId: string): GroupRole | null {
  const row = db.query("SELECT role FROM group_members WHERE group_id = ? AND user_id = ?").get(groupId, userId) as { role: GroupRole } | null;
  return row?.role ?? null;
}

export function countGroupAdmins(db: DB, groupId: string): number {
  return (db.query("SELECT count(*) AS n FROM group_members WHERE group_id = ? AND role = 'admin'").get(groupId) as { n: number }).n;
}

/** Group DTOs for the viewer: member counts, repositories the viewer can see, and the viewer's own role. */
export function toGroups(db: DB, viewer: Principal, rows: GroupRow[]): Group[] {
  const readable = readableReposSql(db, viewer, "r");
  const roles = groupRoles(db, viewer);
  const members = db.query("SELECT count(*) AS n FROM group_members WHERE group_id = ?");
  const repos = db.query(`SELECT count(*) AS n FROM repositories r JOIN namespaces n ON n.id = r.namespace_id WHERE n.group_id = ? AND ${readable.sql}`);
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    memberCount: (members.get(row.id) as { n: number }).n,
    repoCount: (repos.get(row.id, ...readable.params) as { n: number }).n,
    myRole: roles.get(row.id) ?? null,
    createdAt: row.created_at,
  }));
}

export function toGroup(db: DB, viewer: Principal, row: GroupRow): Group {
  return toGroups(db, viewer, [row])[0]!;
}
