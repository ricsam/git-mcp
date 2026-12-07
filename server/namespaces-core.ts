import type { NamespaceKind, NamespaceSummary } from "../shared/types";
import { namespaceFrom } from "../shared/names";
import { type DB, now } from "./db";

/** One row per user and per group; `path` is the first URL segment and unique across both (lowercase). */
export interface NamespaceRow {
  id: string;
  path: string;
  kind: NamespaceKind;
  user_id: string | null;
  group_id: string | null;
  created_at: string;
}

export function getNamespace(db: DB, id: string): NamespaceRow | null {
  return (db.query("SELECT * FROM namespaces WHERE id = ?").get(id) as NamespaceRow | null) ?? null;
}

/** Lookup by path, ignoring case (URLs may arrive in any case). */
export function getNamespaceByPath(db: DB, path: string): NamespaceRow | null {
  return (db.query("SELECT * FROM namespaces WHERE path = ?").get(path.toLowerCase()) as NamespaceRow | null) ?? null;
}

export function namespaceOfUser(db: DB, userId: string): NamespaceRow {
  const row = db.query("SELECT * FROM namespaces WHERE user_id = ?").get(userId) as NamespaceRow | null;
  if (!row) throw new Error(`User ${userId} has no namespace`);
  return row;
}

export function namespaceOfGroup(db: DB, groupId: string): NamespaceRow {
  const row = db.query("SELECT * FROM namespaces WHERE group_id = ?").get(groupId) as NamespaceRow | null;
  if (!row) throw new Error(`Group ${groupId} has no namespace`);
  return row;
}

export function isNamespaceTaken(db: DB, path: string): boolean {
  return !!db.query("SELECT 1 FROM namespaces WHERE path = ?").get(path.toLowerCase());
}

/** A free namespace path derived from the preferred value ("jane", "jane-2", …). */
export function uniqueNamespacePath(db: DB, preferred: string, fallback: "user" | "group" = "user"): string {
  const base = namespaceFrom(preferred, fallback);
  if (!isNamespaceTaken(db, base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 39 - String(n).length - 1).replace(/[._-]+$/, "")}-${n}`;
    if (!isNamespaceTaken(db, candidate)) return candidate;
  }
}

/** Inserts a namespace row. The caller validates the path (shared/names.ts namespaceProblem) and checks it is free. */
export function insertNamespace(db: DB, input: { path: string; kind: NamespaceKind; userId?: string; groupId?: string }): NamespaceRow {
  const id = crypto.randomUUID();
  db.query("INSERT INTO namespaces (id, path, kind, user_id, group_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    input.path.toLowerCase(),
    input.kind,
    input.userId ?? null,
    input.groupId ?? null,
    now(),
  );
  return getNamespace(db, id)!;
}

/**
 * Renames a namespace and the user's handle or group's slug with it, atomically. Repository URLs change; the
 * repositories themselves stay where they are on disk. The caller validates the new path; a taken path throws
 * (UNIQUE constraint), so check isNamespaceTaken first for a friendly error.
 */
export function renameNamespace(db: DB, namespaceId: string, newPath: string) {
  const path = newPath.toLowerCase();
  db.transaction(() => {
    const ns = getNamespace(db, namespaceId);
    if (!ns) throw new Error("No such namespace");
    db.query("UPDATE namespaces SET path = ? WHERE id = ?").run(path, namespaceId);
    if (ns.kind === "user") db.query("UPDATE users SET handle = ?, updated_at = ? WHERE id = ?").run(path, now(), ns.user_id);
    else db.query("UPDATE groups SET slug = ?, updated_at = ? WHERE id = ?").run(path, now(), ns.group_id);
  })();
}

export function toNamespaceSummary(db: DB, row: NamespaceRow): NamespaceSummary {
  if (row.kind === "user") {
    const user = db.query("SELECT name FROM users WHERE id = ?").get(row.user_id) as { name: string } | null;
    return { kind: "user", path: row.path, name: user?.name ?? row.path, id: row.user_id! };
  }
  const group = db.query("SELECT name FROM groups WHERE id = ?").get(row.group_id) as { name: string } | null;
  return { kind: "group", path: row.path, name: group?.name ?? row.path, id: row.group_id! };
}

/** Summaries for many namespaces at once (repository listings). */
export function namespaceSummaries(db: DB, ids: Iterable<string>): Map<string, NamespaceSummary> {
  const unique = [...new Set(ids)];
  const result = new Map<string, NamespaceSummary>();
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = db
      .query(
        `SELECT n.id, n.path, n.kind, n.user_id, n.group_id, coalesce(u.name, g.name, n.path) AS name
         FROM namespaces n LEFT JOIN users u ON u.id = n.user_id LEFT JOIN groups g ON g.id = n.group_id
         WHERE n.id IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(...chunk) as (NamespaceRow & { name: string })[];
    for (const row of rows) result.set(row.id, { kind: row.kind, path: row.path, name: row.name, id: (row.user_id ?? row.group_id)! });
  }
  return result;
}
