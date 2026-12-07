/** Helpers for the repos tests: callers (signed in or anonymous), JSON requests and fixtures. */
import type { GroupRole, RepoRole } from "../../shared/types";
import { TEST_BASE_URL, type TestApp, type TestUser } from "../test-utils";

export interface Caller {
  request(path: string, init?: RequestInit): Promise<Response>;
}

/** An anonymous caller. Mutations carry the site's own Origin, so that refusals come from the routes and not from the CSRF check. */
export function anonymousCaller(t: TestApp): Caller {
  return {
    request(path, init = {}) {
      const headers = new Headers(init.headers);
      headers.set("Origin", TEST_BASE_URL);
      if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      return t.request(path, { ...init, headers });
    },
  };
}

const withBody = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const get = (who: Caller, path: string) => who.request(path);
export const post = (who: Caller, path: string, body?: unknown) => who.request(path, withBody("POST", body));
export const put = (who: Caller, path: string, body?: unknown) => who.request(path, withBody("PUT", body));
export const patch = (who: Caller, path: string, body?: unknown) => who.request(path, withBody("PATCH", body));
export const del = (who: Caller, path: string, body?: unknown) => who.request(path, withBody("DELETE", body));

/** Parses the JSON body of a response (null when empty). */
export async function read<T = any>(res: Response): Promise<T> {
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** The status of a response, with its error code and message in a failure message of the test. */
export async function statusOf(res: Response): Promise<number> {
  return res.status;
}

/** Makes a user a member of a group with a role. */
export function member(t: TestApp, group: Parameters<TestApp["addMember"]>[0], user: TestUser, role: GroupRole) {
  t.addMember(group, user, role);
}

export const ROLES: RepoRole[] = ["read", "write", "maintain", "admin"];

/** Disables a user the way an administrator would (their existing tokens stop working). */
export function disable(t: TestApp, user: TestUser) {
  t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(user.user.id);
}

/** The audit entries recorded with this action (newest first). */
export function auditEntries(t: TestApp, action: string): { actor_id: string | null; target_type: string | null; target_id: string | null; details: Record<string, any> | null }[] {
  const rows = t.ctx.db.query("SELECT actor_id, target_type, target_id, details FROM audit_log WHERE action = ? ORDER BY id DESC").all(action) as {
    actor_id: string | null;
    target_type: string | null;
    target_id: string | null;
    details: string | null;
  }[];
  return rows.map((row) => ({ ...row, details: row.details ? JSON.parse(row.details) : null }));
}
