/**
 * Persistence and protocol rules of OAuth 2.1 for MCP clients: dynamically registered public clients, pending
 * authorization requests, single-use authorization codes (PKCE S256) and rotating refresh-token families.
 * Everything that must be atomic runs synchronously inside one SQLite transaction. Secrets (codes, refresh and access
 * tokens) are only ever stored as SHA-256 hashes.
 */
import { createHash } from "node:crypto";
import { REFRESH_TOKEN_PREFIX } from "../../shared/brand";
import type { AuthorizedApp, OAuthScope } from "../../shared/types";
import { recordAudit } from "../auth/audit";
import { createApiToken, randomToken, safeEqual, sha256Hex } from "../auth/core";
import { type DB, now } from "../db";
import { getUser } from "../users-core";

export const OAUTH_SCOPES: readonly OAuthScope[] = ["read", "write"];
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const CODE_TTL_MS = 60 * 1000;
export const REQUEST_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_PER_USER = 20;
const DAY = 24 * 60 * 60 * 1000;
/** A refresh token is valid this long after it was issued; every rotation issues a fresh one. */
export const REFRESH_TOKEN_TTL_MS = 30 * DAY;
/** …but never beyond this long after the user authorized the client: after that the user must consent again. */
export const FAMILY_MAX_AGE_MS = 180 * DAY;
/**
 * A refresh token that was just rotated may be presented again for this long without being treated as stolen: clients that
 * send several requests with an expired access token at once (parallel tool calls, a streaming GET next to a POST) refresh
 * with the same token each, and a lost response is retried the same way. Each such replay gets fresh tokens of its own.
 */
export const REFRESH_REPLAY_GRACE_MS = 30 * 1000;
/** At most this many tokens may be issued for one refresh token (the rotation itself and its replays). */
export const MAX_CHILDREN_PER_REFRESH_TOKEN = 4;

const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------------------------------------------
// Scopes

/** `write` brings `read` along: a token that can change files must be able to read them. `admin` never exists here. */
export function normalizeScopes(scopes: Iterable<string>): OAuthScope[] {
  const set = new Set(scopes);
  if (set.has("write")) set.add("read");
  return OAUTH_SCOPES.filter((scope) => set.has(scope));
}

/** The scopes of a `scope` request parameter (default: all), or null when it names anything but `read` and `write`. */
export function parseScopeParam(raw: string | null | undefined): OAuthScope[] | null {
  if (raw === null || raw === undefined || raw.trim() === "") return [...OAUTH_SCOPES];
  const parts = raw.split(/\s+/).filter(Boolean);
  if (!parts.every((part) => part === "read" || part === "write")) return null;
  return normalizeScopes(parts);
}

export const scopeString = (scopes: readonly string[]) => scopes.join(" ");

// ---------------------------------------------------------------------------------------------------------------
// Clients

interface ClientRow {
  id: string;
  name: string;
  redirect_uris: string;
  metadata: string;
  created_at: string;
  last_used_at: string | null;
}

export interface OAuthClientRecord {
  id: string;
  name: string;
  redirectUris: string[];
  metadata: Record<string, unknown>;
  createdAt: string;
}

function toClient(row: ClientRow): OAuthClientRecord {
  return { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris), metadata: JSON.parse(row.metadata), createdAt: row.created_at };
}

export function getClient(db: DB, id: string): OAuthClientRecord | null {
  const row = db.query("SELECT * FROM oauth_clients WHERE id = ?").get(id) as ClientRow | null;
  return row ? toClient(row) : null;
}

export function countClients(db: DB): number {
  return (db.query("SELECT count(*) AS n FROM oauth_clients").get() as { n: number }).n;
}

export function createClient(db: DB, input: { name: string; redirectUris: string[]; metadata: Record<string, unknown> }): OAuthClientRecord {
  const id = crypto.randomUUID();
  db.query("INSERT INTO oauth_clients (id, name, redirect_uris, metadata, created_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    input.name,
    JSON.stringify(input.redirectUris),
    JSON.stringify(input.metadata),
    now(),
  );
  return getClient(db, id)!;
}

// ---------------------------------------------------------------------------------------------------------------
// Pending authorization requests (between /oauth/authorize and the consent decision)

export interface PendingRequest {
  id: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: OAuthScope[];
  resource: string | null;
  createdAt: string;
  expiresAt: string;
}

interface RequestRow {
  id: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  scopes: string;
  resource: string | null;
  created_at: string;
  expires_at: string;
}

const toRequest = (row: RequestRow): PendingRequest => ({
  id: row.id,
  clientId: row.client_id,
  userId: row.user_id,
  redirectUri: row.redirect_uri,
  state: row.state,
  codeChallenge: row.code_challenge,
  scopes: JSON.parse(row.scopes),
  resource: row.resource,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export function createPendingRequest(db: DB, input: Omit<PendingRequest, "id" | "createdAt" | "expiresAt">): PendingRequest {
  const id = crypto.randomUUID();
  const at = Date.now();
  db.query(
    `INSERT INTO oauth_requests (id, client_id, user_id, redirect_uri, state, code_challenge, scopes, resource, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.clientId, input.userId, input.redirectUri, input.state, input.codeChallenge, JSON.stringify(input.scopes), input.resource, iso(at), iso(at + REQUEST_TTL_MS));
  // Bounded per user: starting authorizations over and over (a link that is opened repeatedly) cannot grow the table.
  db.query("DELETE FROM oauth_requests WHERE user_id = ? AND id NOT IN (SELECT id FROM oauth_requests WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)").run(
    input.userId,
    input.userId,
    MAX_PENDING_PER_USER,
  );
  return toRequest(db.query("SELECT * FROM oauth_requests WHERE id = ?").get(id) as RequestRow);
}

/** The user's own unexpired pending request, or null (requests of other users are indistinguishable from missing ones). */
export function getPendingRequest(db: DB, id: string, userId: string): PendingRequest | null {
  const row = db.query("SELECT * FROM oauth_requests WHERE id = ? AND user_id = ? AND expires_at > ?").get(id, userId, now()) as RequestRow | null;
  return row ? toRequest(row) : null;
}

/** Atomically consumes the user's pending request: a request can be decided once. */
export function takePendingRequest(db: DB, id: string, userId: string): PendingRequest | null {
  const row = db.query("DELETE FROM oauth_requests WHERE id = ? AND user_id = ? RETURNING *").get(id, userId) as RequestRow | null;
  if (!row || row.expires_at <= now()) return null;
  return toRequest(row);
}

/**
 * Approves a pending request: consumes it and returns a fresh single-use authorization code, null when the request is
 * gone, or "invalid_scopes" (nothing consumed, the user can try again) when the chosen scopes are not a subset of the requested ones.
 */
export function approveRequest(db: DB, id: string, userId: string, scopes: readonly OAuthScope[] | undefined): { request: PendingRequest; scopes: OAuthScope[]; code: string } | "invalid_scopes" | null {
  return db
    .transaction(() => {
      const pending = getPendingRequest(db, id, userId);
      if (!pending) return null;
      const granted = normalizeScopes(scopes ?? pending.scopes);
      // The user may narrow the request, never widen it.
      if (granted.length === 0 || !granted.every((scope) => pending.scopes.includes(scope))) return "invalid_scopes" as const;
      const request = takePendingRequest(db, id, userId);
      if (!request) return null;
      const code = randomToken("gmc_", 32);
      const at = Date.now();
      db.query(
        `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, resource, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(sha256Hex(code), request.clientId, userId, request.redirectUri, request.codeChallenge, JSON.stringify(granted), request.resource, iso(at), iso(at + CODE_TTL_MS));
      return { request, scopes: granted, code };
    })
    .immediate();
}

// ---------------------------------------------------------------------------------------------------------------
// Grants (refresh-token families) and access tokens

interface GrantRow {
  id: string;
  family_id: string;
  client_id: string;
  user_id: string;
  refresh_token_hash: string;
  scopes: string;
  resource: string | null;
  created_at: string;
  expires_at: string;
  rotated_at: string | null;
  revoked_at: string | null;
  parent_id: string | null;
}

interface CodeRow {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: string;
  resource: string | null;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  family_id: string | null;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scopes: OAuthScope[];
}

export type OAuthFailure = {
  ok: false;
  error: "invalid_request" | "invalid_grant" | "invalid_scope" | "invalid_target";
  description: string;
};
export type OAuthResult<T> = { ok: true; value: T } | OAuthFailure;
const failure = (error: OAuthFailure["error"], description: string): OAuthFailure => ({ ok: false, error, description });

/** Revokes every refresh token of a family and every access token issued from it. */
export function revokeFamily(db: DB, familyId: string, at = now()) {
  db.query("UPDATE oauth_grants SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL").run(at, familyId);
  db.query("UPDATE api_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND oauth_grant_id IN (SELECT id FROM oauth_grants WHERE family_id = ?)").run(at, familyId);
}

/** Inserts the next refresh token of a family and mints an access token that points at it. Call inside a transaction. */
function issueTokens(db: DB, p: { familyId: string; familyStartedAt: number; client: { id: string; name: string }; userId: string; scopes: OAuthScope[]; resource: string | null; parentId?: string }): IssuedTokens {
  const at = Date.now();
  const scopes = normalizeScopes(p.scopes); // never admin
  const refreshToken = randomToken(REFRESH_TOKEN_PREFIX, 32);
  const grantId = crypto.randomUUID();
  const refreshExpires = Math.min(at + REFRESH_TOKEN_TTL_MS, p.familyStartedAt + FAMILY_MAX_AGE_MS);
  db.query(
    `INSERT INTO oauth_grants (id, family_id, client_id, user_id, refresh_token_hash, scopes, resource, created_at, expires_at, parent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(grantId, p.familyId, p.client.id, p.userId, sha256Hex(refreshToken), JSON.stringify(scopes), p.resource, iso(at), iso(refreshExpires), p.parentId ?? null);
  const { token } = createApiToken(db, {
    userId: p.userId,
    name: p.client.name,
    scopes,
    source: "oauth",
    expiresAt: iso(at + ACCESS_TOKEN_TTL_SECONDS * 1000),
    oauthClientId: p.client.id,
    oauthGrantId: grantId,
  });
  db.query("UPDATE oauth_clients SET last_used_at = ? WHERE id = ?").run(iso(at), p.client.id);
  return { accessToken: token, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, scopes };
}

export const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
/** The S256 challenge is the base64url (unpadded) SHA-256 of the verifier: always 43 characters. */
export const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export interface CodeExchange {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  /** RFC 8707 `resource` of the token request, when sent. */
  resource: string | null;
  ip: string | null;
}

/**
 * Authorization-code grant. A code is burned by the first attempt that finds it, whether or not that attempt is valid
 * (a thief who lacks the PKCE verifier must not get further tries); a second presentation of a code that did produce
 * tokens revokes them.
 */
export function exchangeCode(db: DB, input: CodeExchange): OAuthResult<IssuedTokens> {
  return db
    .transaction((): OAuthResult<IssuedTokens> => {
      const row = db.query("SELECT * FROM oauth_codes WHERE code_hash = ?").get(sha256Hex(input.code)) as CodeRow | null;
      if (!row) return failure("invalid_grant", "Unknown or expired authorization code");
      const at = now();
      if (row.consumed_at) {
        if (row.family_id) revokeFamily(db, row.family_id, at);
        recordAudit(db, { actorId: row.user_id, action: "oauth.code_reuse", targetType: "oauth_client", targetId: row.client_id, details: { revoked: !!row.family_id }, ip: input.ip });
        return failure("invalid_grant", "Authorization code already used");
      }
      db.query("UPDATE oauth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL").run(at, row.code_hash);
      if (row.expires_at <= at) return failure("invalid_grant", "Authorization code expired");
      if (row.client_id !== input.clientId) return failure("invalid_grant", "Authorization code was issued to a different client");
      if (row.redirect_uri !== input.redirectUri) return failure("invalid_grant", "redirect_uri does not match the authorization request");
      if (!safeEqual(pkceChallenge(input.codeVerifier), row.code_challenge)) return failure("invalid_grant", "PKCE verification failed");
      if (input.resource !== null && input.resource !== row.resource) return failure("invalid_target", "resource does not match the authorization request");
      const user = getUser(db, row.user_id);
      if (!user || user.status !== "active") return failure("invalid_grant", "The user can no longer sign in");
      const client = getClient(db, row.client_id);
      if (!client) return failure("invalid_grant", "Unknown client");
      const familyId = crypto.randomUUID();
      const tokens = issueTokens(db, { familyId, familyStartedAt: Date.parse(at), client, userId: user.id, scopes: JSON.parse(row.scopes), resource: row.resource });
      db.query("UPDATE oauth_codes SET family_id = ? WHERE code_hash = ?").run(familyId, row.code_hash);
      return { ok: true, value: tokens };
    })
    .immediate();
}

export interface RefreshExchange {
  refreshToken: string;
  clientId: string;
  /** Requested scopes (a subset of the grant's), or null for all of them. */
  scopes: OAuthScope[] | null;
  resource: string | null;
  ip: string | null;
}

/**
 * Refresh-token grant with rotation: the presented token is retired and a new one issued in the same family.
 * Presenting a retired token means two parties hold it (a leak or a replay): the whole family is revoked, except for a
 * short grace period after the rotation (REFRESH_REPLAY_GRACE_MS), in which a client that refreshes twice at once, or
 * retries after a lost response, simply gets tokens of its own.
 */
export function refreshTokens(db: DB, input: RefreshExchange): OAuthResult<IssuedTokens> {
  return db
    .transaction((): OAuthResult<IssuedTokens> => {
      const row = db.query("SELECT * FROM oauth_grants WHERE refresh_token_hash = ?").get(sha256Hex(input.refreshToken)) as GrantRow | null;
      if (!row || row.client_id !== input.clientId) return failure("invalid_grant", "Unknown refresh token");
      const at = now();
      if (row.revoked_at) return failure("invalid_grant", "The authorization was revoked");
      let replay = false;
      if (row.rotated_at) {
        const children = (db.query("SELECT count(*) AS n FROM oauth_grants WHERE parent_id = ?").get(row.id) as { n: number }).n;
        if (Date.parse(at) - Date.parse(row.rotated_at) > REFRESH_REPLAY_GRACE_MS || children >= MAX_CHILDREN_PER_REFRESH_TOKEN) {
          revokeFamily(db, row.family_id, at);
          recordAudit(db, { actorId: row.user_id, action: "oauth.refresh_reuse", targetType: "oauth_client", targetId: row.client_id, details: { familyId: row.family_id }, ip: input.ip });
          return failure("invalid_grant", "Refresh token already used; the authorization was revoked, sign in again");
        }
        replay = true;
      }
      if (row.expires_at <= at) return failure("invalid_grant", "Refresh token expired");
      const user = getUser(db, row.user_id);
      if (!user || user.status !== "active") return failure("invalid_grant", "The user can no longer sign in");
      if (input.resource !== null && input.resource !== row.resource) return failure("invalid_target", "resource does not match the authorization");
      const granted = JSON.parse(row.scopes) as OAuthScope[];
      const scopes = input.scopes ? normalizeScopes(input.scopes) : granted;
      if (!scopes.every((scope) => granted.includes(scope))) return failure("invalid_scope", "Requested scope exceeds the authorized scope");
      const client = getClient(db, row.client_id);
      if (!client) return failure("invalid_grant", "Unknown client");
      if (replay) recordAudit(db, { actorId: row.user_id, action: "oauth.refresh_replay", targetType: "oauth_client", targetId: row.client_id, details: { familyId: row.family_id }, ip: input.ip });
      else {
        const rotated = db.query("UPDATE oauth_grants SET rotated_at = ? WHERE id = ? AND rotated_at IS NULL AND revoked_at IS NULL").run(at, row.id);
        if (rotated.changes !== 1) return failure("invalid_grant", "Refresh token already used");
      }
      const started = (db.query("SELECT MIN(created_at) AS at FROM oauth_grants WHERE family_id = ?").get(row.family_id) as { at: string }).at;
      return { ok: true, value: issueTokens(db, { familyId: row.family_id, familyStartedAt: Date.parse(started), client, userId: user.id, scopes, resource: row.resource, parentId: row.id }) };
    })
    .immediate();
}

/**
 * RFC 7009: revokes the token when it belongs to the client. A refresh token takes its whole family (and the access
 * tokens issued from it) along; an access token revokes only itself. Unknown or foreign tokens are ignored silently.
 */
export function revokeToken(db: DB, input: { token: string; clientId: string; ip: string | null }): void {
  db.transaction(() => {
    const hash = sha256Hex(input.token);
    const grant = db.query("SELECT * FROM oauth_grants WHERE refresh_token_hash = ?").get(hash) as GrantRow | null;
    if (grant && grant.client_id === input.clientId) {
      revokeFamily(db, grant.family_id);
      recordAudit(db, { actorId: grant.user_id, action: "oauth.token_revoke", targetType: "oauth_client", targetId: grant.client_id, details: { type: "refresh_token" }, ip: input.ip });
      return;
    }
    const access = db.query("SELECT id, user_id FROM api_tokens WHERE token_hash = ? AND oauth_client_id = ? AND revoked_at IS NULL").get(hash, input.clientId) as { id: string; user_id: string } | null;
    if (access) {
      db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(now(), access.id);
      recordAudit(db, { actorId: access.user_id, action: "oauth.token_revoke", targetType: "oauth_client", targetId: input.clientId, details: { type: "access_token" }, ip: input.ip });
    }
  }).immediate();
}

// ---------------------------------------------------------------------------------------------------------------
// Authorized apps (what the user sees under Settings → Authorized apps)

export function listApps(db: DB, userId: string): AuthorizedApp[] {
  const rows = db
    .query(
      `SELECT g.client_id, c.name, g.scopes,
              (SELECT MIN(f.created_at) FROM oauth_grants f WHERE f.family_id = g.family_id) AS authorized_at
         FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
        WHERE g.user_id = ? AND g.revoked_at IS NULL AND g.rotated_at IS NULL AND g.expires_at > ?`,
    )
    .all(userId, now()) as { client_id: string; name: string; scopes: string; authorized_at: string }[];
  const apps = new Map<string, AuthorizedApp>();
  const lastUsed = db.query("SELECT MAX(last_used_at) AS at FROM api_tokens WHERE user_id = ? AND oauth_client_id = ?");
  for (const row of rows) {
    const scopes = normalizeScopes(JSON.parse(row.scopes));
    const existing = apps.get(row.client_id);
    if (existing) {
      existing.scopes = normalizeScopes([...existing.scopes, ...scopes]);
      if (row.authorized_at < existing.authorizedAt) existing.authorizedAt = row.authorized_at;
      continue;
    }
    apps.set(row.client_id, {
      clientId: row.client_id,
      clientName: row.name,
      scopes,
      authorizedAt: row.authorized_at,
      lastUsedAt: (lastUsed.get(userId, row.client_id) as { at: string | null }).at,
    });
  }
  return [...apps.values()].sort((a, b) => (a.authorizedAt < b.authorizedAt ? 1 : a.authorizedAt > b.authorizedAt ? -1 : 0));
}

/** Revokes everything a client holds for the user: refresh tokens, access tokens, open codes and pending requests. Returns what changed. */
export function revokeApp(db: DB, userId: string, clientId: string): number {
  return db
    .transaction(() => {
      const at = now();
      const grants = db.query("UPDATE oauth_grants SET revoked_at = ? WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL").run(at, userId, clientId).changes;
      const tokens = db.query("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND oauth_client_id = ? AND revoked_at IS NULL").run(at, userId, clientId).changes;
      const codes = db.query("UPDATE oauth_codes SET consumed_at = ? WHERE user_id = ? AND client_id = ? AND consumed_at IS NULL").run(at, userId, clientId).changes;
      const requests = db.query("DELETE FROM oauth_requests WHERE user_id = ? AND client_id = ?").run(userId, clientId).changes;
      return grants + tokens + codes + requests;
    })
    .immediate();
}

// ---------------------------------------------------------------------------------------------------------------
// Housekeeping

/** Deletes what can no longer matter: expired requests and codes, long-dead grants and tokens, clients nobody used. */
export function purgeOAuth(db: DB, at = Date.now()) {
  db.transaction(() => {
    db.query("DELETE FROM oauth_requests WHERE expires_at <= ?").run(iso(at));
    // Spent codes stay a day so a late replay is still recognised (and revokes what the code produced).
    db.query("DELETE FROM oauth_codes WHERE expires_at <= ?").run(iso(at - DAY));
    // Retired refresh tokens stay until they would have expired anyway (reuse detection), plus a week.
    db.query("DELETE FROM oauth_grants WHERE expires_at <= ?").run(iso(at - 7 * DAY));
    db.query("DELETE FROM oauth_grants WHERE revoked_at IS NOT NULL AND revoked_at <= ?").run(iso(at - 7 * DAY));
    db.query("DELETE FROM api_tokens WHERE source = 'oauth' AND (expires_at <= ? OR revoked_at <= ?)").run(iso(at - 7 * DAY), iso(at - 7 * DAY));
    const unused = `NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)
                AND NOT EXISTS (SELECT 1 FROM oauth_requests r WHERE r.client_id = oauth_clients.id)
                AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.client_id = oauth_clients.id)`;
    // Registered but never used (dynamic registration is open to anyone), or idle for half a year.
    db.query(`DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at <= ? AND ${unused}`).run(iso(at - 7 * DAY));
    db.query(`DELETE FROM oauth_clients WHERE last_used_at IS NOT NULL AND last_used_at <= ? AND ${unused}`).run(iso(at - 180 * DAY));
  }).immediate();
}
