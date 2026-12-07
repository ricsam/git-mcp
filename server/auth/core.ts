import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { TokenScope } from "../../shared/types";
import { API_TOKEN_PREFIX, AUTH_REALM, OAUTH_TOKEN_PREFIX, SESSION_COOKIE } from "../../shared/brand";
import { type DB, now } from "../db";
import { isGitHttpPath } from "../git/paths";
import { type AppC, type AppContext, type AppEnv, ApiError, clientIp } from "../http";
import { getUser, type UserRow } from "../users-core";

export const ALL_SCOPES: TokenScope[] = ["read", "write", "admin"];
export const SESSION_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------------------------------------------
// Sessions (browser): an opaque random cookie; only its SHA-256 is stored.

/** A user keeps at most this many browser sessions; signing in beyond it drops the least recently used ones. */
export const MAX_SESSIONS_PER_USER = 50;

export function createSession(db: DB, userId: string, meta: { userAgent?: string | null; ip?: string | null } = {}) {
  const token = randomToken("", 32);
  const at = new Date();
  const expiresAt = new Date(at.getTime() + SESSION_DAYS * DAY).toISOString();
  db.query("INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    sha256Hex(token),
    userId,
    at.toISOString(),
    expiresAt,
    at.toISOString(),
    meta.userAgent?.slice(0, 500) ?? null,
    meta.ip ?? null,
  );
  // Housekeeping at sign-in: forget this user's expired sessions and cap how many live ones accumulate.
  db.query("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?").run(userId, at.toISOString());
  db.query(
    "DELETE FROM sessions WHERE user_id = ? AND id NOT IN (SELECT id FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC, created_at DESC LIMIT ?)",
  ).run(userId, userId, MAX_SESSIONS_PER_USER);
  return { token, expiresAt };
}

function setSessionCookie(c: AppC, token: string, expiresAt: string) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: new URL(c.get("ctx").config.baseUrl).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    expires: new Date(expiresAt),
  });
}

/**
 * Starts a browser session for the user: creates the session row and sets the cookie. A session the browser
 * already had is ended first, so a sign-in never leaves the previous session's token valid.
 */
export function signIn(c: AppC, userId: string) {
  const ctx = c.get("ctx");
  const previous = getCookie(c, SESSION_COOKIE);
  if (previous) ctx.db.query("DELETE FROM sessions WHERE id = ?").run(sha256Hex(previous));
  const { token, expiresAt } = createSession(ctx.db, userId, { userAgent: c.req.header("User-Agent"), ip: clientIp(c) });
  ctx.db.query("UPDATE users SET last_login_at = ? WHERE id = ?").run(now(), userId);
  setSessionCookie(c, token, expiresAt);
}

/** Ends the current browser session (if any) and clears the cookie. */
export function signOut(c: AppC) {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) c.get("ctx").db.query("DELETE FROM sessions WHERE id = ?").run(sha256Hex(token));
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

// ---------------------------------------------------------------------------------------------------------------
// API tokens: personal tokens (manual) and OAuth access tokens share one table.

export interface ApiTokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  prefix: string;
  scopes: string;
  source: "manual" | "oauth";
  oauth_client_id: string | null;
  oauth_grant_id: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreateTokenInput {
  userId: string;
  name: string;
  scopes: TokenScope[];
  source: "manual" | "oauth";
  /** null: never expires (manual tokens only). */
  expiresAt: string | null;
  oauthClientId?: string | null;
  oauthGrantId?: string | null;
}

export function createApiToken(db: DB, input: CreateTokenInput): { token: string; row: ApiTokenRow } {
  const token = randomToken(input.source === "oauth" ? OAUTH_TOKEN_PREFIX : API_TOKEN_PREFIX, 32);
  const id = crypto.randomUUID();
  const scopes = ALL_SCOPES.filter((s) => input.scopes.includes(s));
  db.query(
    `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, scopes, source, oauth_client_id, oauth_grant_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.userId, input.name, sha256Hex(token), token.slice(0, 12), JSON.stringify(scopes), input.source, input.oauthClientId ?? null, input.oauthGrantId ?? null, now(), input.expiresAt);
  return { token, row: db.query("SELECT * FROM api_tokens WHERE id = ?").get(id) as ApiTokenRow };
}

const TOKEN_SHAPE = new RegExp(`^(?:${API_TOKEN_PREFIX}|${OAUTH_TOKEN_PREFIX})[A-Za-z0-9_-]{43}$`);

/** The active token row and user for a bearer token, or null. */
export function verifyApiToken(db: DB, token: string): { row: ApiTokenRow; user: UserRow } | null {
  if (!TOKEN_SHAPE.test(token)) return null;
  const row = db.query("SELECT * FROM api_tokens WHERE token_hash = ?").get(sha256Hex(token)) as ApiTokenRow | null;
  if (!row || row.revoked_at || (row.expires_at && row.expires_at <= now())) return null;
  const user = getUser(db, row.user_id);
  if (!user || user.status !== "active") return null;
  return { row, user };
}

/**
 * The token in an Authorization header: "Bearer <token>", or HTTP Basic with the token as the password (git clients;
 * the user name is ignored). Returns undefined when the header has another scheme or is malformed.
 */
export function tokenFromAuthorization(header: string): { token: string; scheme: "bearer" | "basic" } | undefined {
  const bearer = /^Bearer\s+(\S+)$/i.exec(header);
  if (bearer) return { token: bearer[1]!, scheme: "bearer" };
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  if (basic) {
    const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return undefined;
    return { token: decoded.slice(colon + 1), scheme: "basic" };
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Middleware

/**
 * Resolves the caller: a valid token (Bearer, or Basic with the token as password), else a valid session cookie,
 * else anonymous. An Authorization header that is present but invalid is rejected with 401 (never treated as
 * anonymous), except on the OAuth wire endpoints and metadata documents, which never use it: clients that still attach
 * a stale token there are treated as anonymous instead of being locked out of refreshing it.
 * Git smart HTTP paths never use the session cookie (git clients authenticate with tokens; see server/git).
 */
export function authenticate(ctx: AppContext): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { db } = ctx;
    const ignoresAuthorization = c.req.path.startsWith("/.well-known/") || ["/oauth/token", "/oauth/register", "/oauth/revoke"].includes(c.req.path);
    const header = ignoresAuthorization ? undefined : c.req.header("Authorization");
    const gitPath = isGitHttpPath(c.req.path);
    if (header !== undefined) {
      const parsed = tokenFromAuthorization(header);
      const verified = parsed ? verifyApiToken(db, parsed.token) : null;
      if (!verified) {
        if (gitPath || parsed?.scheme === "basic") c.header("WWW-Authenticate", `Basic realm="${AUTH_REALM}"`);
        else {
          const metadata = new URL("/.well-known/oauth-protected-resource", ctx.config.baseUrl).href;
          c.header("WWW-Authenticate", `Bearer realm="${AUTH_REALM}", error="invalid_token", resource_metadata="${metadata}"`);
        }
        throw new ApiError("unauthorized", gitPath ? "Invalid credentials: use a personal access token as the password" : "Invalid or expired token");
      }
      const { row, user } = verified;
      // An OAuth token is issued to an MCP client for the MCP resource: it works at /mcp (and on the MCP tools'
      // in-process calls), never directly on the REST API or for git. A client app that a person connected to their
      // agent must not be able to do what no tool offers, such as deleting repositories or pushing.
      if (row.source === "oauth" && c.req.path !== "/mcp" && !c.env?.mcpTool)
        throw new ApiError("forbidden", "This token was issued to an MCP client and only works with the MCP endpoint (/mcp). Use a personal access token for the API and for git.");
      if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000)
        db.query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now(), row.id);
      c.set("actor", {
        kind: "user",
        user,
        via: "token",
        scopes: JSON.parse(row.scopes) as TokenScope[],
        sessionId: null,
        tokenId: row.id,
        oauthClientId: row.oauth_client_id,
      });
      return next();
    }
    const cookie = gitPath ? undefined : getCookie(c, SESSION_COOKIE);
    if (cookie) {
      const id = sha256Hex(cookie);
      const session = db.query("SELECT * FROM sessions WHERE id = ?").get(id) as { user_id: string; expires_at: string; last_seen_at: string } | null;
      const user = session && session.expires_at > now() ? getUser(db, session.user_id) : null;
      if (session && user && user.status === "active") {
        if (Date.now() - Date.parse(session.last_seen_at) > 60_000) {
          // Sliding expiry, refreshed at most once a minute; the cookie's own expiry slides along with it.
          const expiresAt = new Date(Date.now() + SESSION_DAYS * DAY).toISOString();
          db.query("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?").run(now(), expiresAt, id);
          setSessionCookie(c, cookie, expiresAt);
        }
        c.set("actor", { kind: "user", user, via: "session", scopes: [...ALL_SCOPES], sessionId: id, tokenId: null, oauthClientId: null });
        return next();
      }
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
    }
    c.set("actor", { kind: "anonymous" });
    return next();
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF protection for cookie-authenticated requests: state-changing requests must come from our own origin.
 * Token-authenticated requests carry no ambient credentials and are exempt, but a foreign Origin is still refused.
 * Git smart HTTP is exempt: it never uses cookies, so a cross-site request can only act anonymously.
 */
export function originCheck(ctx: AppContext): MiddlewareHandler<AppEnv> {
  const expected = new URL(ctx.config.baseUrl).origin;
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    if (isGitHttpPath(c.req.path)) return next();
    const origin = c.req.header("Origin");
    const current = c.get("actor");
    if (current?.kind === "user" && current.via === "token") {
      if (origin !== undefined && origin !== expected && origin !== "null") throw new ApiError("forbidden", "Invalid origin");
      return next();
    }
    // Cookie-authenticated or anonymous browser requests (login, setup, OAuth decisions).
    // Exempt: OAuth token/registration/revocation endpoints, which clients call cross-origin without cookies.
    if (c.req.path.startsWith("/oauth/") && c.req.path !== "/oauth/authorize/decision") return next();
    if (c.req.path.startsWith("/api/auth/oidc/")) return next();
    if (c.req.path === "/mcp") return next();
    if (origin !== expected) throw new ApiError("forbidden", "Invalid origin");
    return next();
  };
}
