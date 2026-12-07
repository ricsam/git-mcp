/** Helpers shared by the auth tests (not a test file itself). */
import { TEST_BASE_URL, type TestApp, type TestUser } from "../test-utils";

export const ORIGIN = { Origin: TEST_BASE_URL };

/** An anonymous browser-style JSON POST (same-origin, so it passes the CSRF check). */
export function post(t: TestApp, path: string, body?: unknown, headers: Record<string, string> = {}, method = "POST"): Promise<Response> {
  return t.request(path, { method, headers: { ...ORIGIN, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** A JSON request with a session cookie, as the web app would send it. */
export function asSession(t: TestApp, user: TestUser, path: string, body?: unknown, method?: string): Promise<Response> {
  return t.request(path, { method: method ?? (body === undefined ? "GET" : "POST"), headers: user.sessionHeaders(), body: body === undefined ? undefined : JSON.stringify(body) });
}

/** A request with the user's bearer token. */
export function asToken(user: TestUser, path: string, body?: unknown, method?: string): Promise<Response> {
  return user.request(path, { method: method ?? (body === undefined ? "GET" : "POST"), body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function readJson<T = any>(res: Response): Promise<T> {
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** The value of a cookie set by the response, or null (also null when it was cleared). */
export function setCookieValue(res: Response, name: string): string | null {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const [key, ...rest] = pair!.split("=");
    if (key!.trim() === name) return rest.join("=") || null;
  }
  return null;
}

/** The whole Set-Cookie line for a cookie, to inspect its attributes. */
export function setCookieLine(res: Response, name: string): string | null {
  return res.headers.getSetCookie().find((line) => line.startsWith(`${name}=`)) ?? null;
}

export function auditActions(t: TestApp): string[] {
  return (t.ctx.db.query("SELECT action FROM audit_log ORDER BY id").all() as { action: string }[]).map((row) => row.action);
}
