import type { DirectoryUser, GroupRole, SystemRole, User, UserStatus, UserSummary } from "../shared/types";
import { normalizeEmail } from "../shared/names";
import { type DB, now } from "./db";
import { insertNamespace, uniqueNamespacePath } from "./namespaces-core";

export interface UserRow {
  id: string;
  email: string | null;
  name: string;
  handle: string;
  role: SystemRole;
  status: UserStatus;
  password_hash: string | null;
  must_change_password: number;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
}

export function getUser(db: DB, id: string): UserRow | null {
  return (db.query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null) ?? null;
}

export function getUserByEmail(db: DB, email: string): UserRow | null {
  return (db.query("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email)) as UserRow | null) ?? null;
}

export function getUserByHandle(db: DB, handle: string): UserRow | null {
  return (db.query("SELECT * FROM users WHERE handle = ?").get(handle.toLowerCase()) as UserRow | null) ?? null;
}

/** A user by ID, handle or email (pickers and invitations accept any of them). */
export function findUser(db: DB, idHandleOrEmail: string): UserRow | null {
  const value = idHandleOrEmail.trim();
  if (value.includes("@")) return getUserByEmail(db, value);
  return getUser(db, value.toLowerCase()) ?? getUserByHandle(db, value);
}

export function countUsers(db: DB): number {
  return (db.query("SELECT count(*) AS n FROM users").get() as { n: number }).n;
}

/** A handle not used by any namespace (user or group), derived from the preferred value. */
export function uniqueHandle(db: DB, preferred: string): string {
  return uniqueNamespacePath(db, preferred, "user");
}

export interface CreateUserInput {
  email: string | null;
  name: string;
  /** Validated and checked free by the caller (shared/names.ts handleProblem, isNamespaceTaken); derived when omitted. */
  handle?: string;
  role: SystemRole;
  status?: UserStatus;
  passwordHash?: string | null;
  mustChangePassword?: boolean;
}

/** Creates a user and their namespace atomically. */
export function createUser(db: DB, input: CreateUserInput): UserRow {
  const id = crypto.randomUUID();
  const at = now();
  const email = input.email ? normalizeEmail(input.email) : null;
  db.transaction(() => {
    const handle = (input.handle ?? uniqueHandle(db, email ?? input.name)).toLowerCase();
    db.query(
      `INSERT INTO users (id, email, name, handle, role, status, password_hash, must_change_password, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, email, input.name.trim(), handle, input.role, input.status ?? "active", input.passwordHash ?? null, input.mustChangePassword ? 1 : 0, at, at);
    insertNamespace(db, { path: handle, kind: "user", userId: id });
  })();
  return getUser(db, id)!;
}

export function toUserSummary(row: Pick<UserRow, "id" | "name" | "handle">): UserSummary {
  return { id: row.id, name: row.name, handle: row.handle };
}

export function toDirectoryUser(row: Pick<UserRow, "id" | "name" | "handle" | "email">): DirectoryUser {
  return { id: row.id, name: row.name, handle: row.handle, email: row.email };
}

export function toUser(db: DB, row: UserRow): User {
  const oidc = db.query("SELECT 1 FROM oidc_identities WHERE user_id = ? LIMIT 1").get(row.id);
  return {
    ...toUserSummary(row),
    email: row.email,
    role: row.role,
    status: row.status,
    hasPassword: !!row.password_hash,
    oidcLinked: !!oidc,
    mustChangePassword: !!row.must_change_password,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

/** Summaries for authorship fields; missing (deleted) users map to nothing. */
export function userSummaries(db: DB, ids: Iterable<string | null | undefined>): Map<string, UserSummary> {
  const unique = [...new Set([...ids].filter((id): id is string => !!id))];
  const result = new Map<string, UserSummary>();
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = db.query(`SELECT id, name, handle FROM users WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as UserRow[];
    for (const row of rows) result.set(row.id, toUserSummary(row));
  }
  return result;
}

/** Accounts by email, for linking commit authors to users (lowercased emails -> summary). */
export function usersByEmails(db: DB, emails: Iterable<string>): Map<string, UserSummary> {
  const unique = [...new Set([...emails].map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const result = new Map<string, UserSummary>();
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = db
      .query(`SELECT id, name, handle, email FROM users WHERE status != 'invited' AND email IN (${chunk.map(() => "?").join(",")})`)
      .all(...chunk) as UserRow[];
    for (const row of rows) result.set(row.email!, toUserSummary(row));
  }
  return result;
}

/** group id -> role for the user's memberships. */
export function groupRolesOf(db: DB, userId: string): Map<string, GroupRole> {
  const rows = db.query("SELECT group_id, role FROM group_members WHERE user_id = ?").all(userId) as { group_id: string; role: GroupRole }[];
  return new Map(rows.map((r) => [r.group_id, r.role]));
}

/** Number of active administrators, optionally not counting one user (for "would this leave none?" checks). */
export function countActiveAdmins(db: DB, exceptUserId?: string): number {
  const row = db.query("SELECT count(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND id != ?").get(exceptUserId ?? "") as { n: number };
  return row.n;
}

export interface OidcIdentityRow {
  issuer: string;
  subject: string;
  user_id: string;
  email: string | null;
  created_at: string;
  last_login_at: string | null;
}

/** The identity bound to an OIDC issuer + subject pair (the only way an OIDC sign-in finds its account). */
export function getIdentity(db: DB, issuer: string, subject: string): OidcIdentityRow | null {
  return (db.query("SELECT * FROM oidc_identities WHERE issuer = ? AND subject = ?").get(issuer, subject) as OidcIdentityRow | null) ?? null;
}

/** Ends every browser session of a user, optionally keeping one (by session id). Returns how many were removed. */
export function deleteUserSessions(db: DB, userId: string, exceptSessionId?: string | null): number {
  return db.query("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(userId, exceptSessionId ?? "").changes;
}
