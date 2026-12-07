import { z } from "zod";
import type { ApiToken, CreatedApiToken } from "../../shared/types";
import { type DB, now } from "../db";
import { type App, actor, fail, requireUser } from "../http";
import { audit } from "./audit";
import { type ApiTokenRow, createApiToken } from "./core";
import type { AuthRuntime } from "./runtime";
import { hasNoControlChars, normalizeScopes, readJson, requireSession, scopeField } from "./util";

const DAY = 24 * 60 * 60 * 1000;
/** Active personal tokens per user. */
export const MAX_ACTIVE_TOKENS = 100;

interface TokenListRow extends ApiTokenRow {
  client_name: string | null;
}

export function toApiToken(row: ApiTokenRow, clientName: string | null = null): ApiToken {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: JSON.parse(row.scopes),
    source: row.source,
    clientName,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
  };
}

/** The token as the DTO, resolving the OAuth client's name where there is one. */
export function apiTokenFor(db: DB, row: ApiTokenRow): ApiToken {
  const client = row.oauth_client_id ? (db.query("SELECT name FROM oauth_clients WHERE id = ?").get(row.oauth_client_id) as { name: string } | null) : null;
  return toApiToken(row, client?.name ?? null);
}

/** A user's active (not revoked, not expired) tokens, newest first: personal tokens and the ones issued to OAuth (MCP) clients. */
export function listActiveTokens(db: DB, userId: string): ApiToken[] {
  const rows = db
    .query(
      `SELECT t.*, c.name AS client_name
       FROM api_tokens t LEFT JOIN oauth_clients c ON c.id = t.oauth_client_id
       WHERE t.user_id = ? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)
       ORDER BY t.created_at DESC, t.id`,
    )
    .all(userId, now()) as TokenListRow[];
  return rows.map((row) => toApiToken(row, row.client_name));
}

/**
 * Revokes a token. An OAuth access token is only half of what an MCP client holds (its refresh token mints new ones),
 * so the grant family it came from is revoked with it: removing a token from the list ends that client's access.
 */
export function revokeToken(db: DB, row: ApiTokenRow): void {
  const at = now();
  db.transaction(() => {
    db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(at, row.id);
    if (row.source !== "oauth" || !row.oauth_grant_id) return;
    const grant = db.query("SELECT family_id FROM oauth_grants WHERE id = ?").get(row.oauth_grant_id) as { family_id: string } | null;
    if (!grant) return;
    db.query("UPDATE oauth_grants SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL").run(at, grant.family_id);
    db.query("UPDATE api_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND oauth_grant_id IN (SELECT id FROM oauth_grants WHERE family_id = ?)").run(at, grant.family_id);
  })();
}

const createSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(100, "Name is too long (100 characters at most)").refine(hasNoControlChars, "Name cannot contain control characters"),
    scopes: z.array(scopeField).min(1, "Choose at least one scope").max(3),
    expiresInDays: z.number().int().min(1).max(365).nullable(),
  })
  .strict();

export function registerTokenRoutes(app: App, rt: AuthRuntime) {
  const { db } = rt.ctx;

  app.get("/api/me/tokens", (c) => {
    const { user } = requireUser(c, "read");
    return c.json(listActiveTokens(db, user.id));
  });

  // Session only: a leaked token must not be able to mint a longer-lived one.
  app.post("/api/me/tokens", async (c) => {
    const current = requireSession(c);
    const input = await readJson(c, createSchema);
    if (input.scopes.includes("admin") && current.user.role !== "admin") throw fail.forbidden("Only administrators can create tokens with the admin scope");
    const active = db.query("SELECT count(*) AS n FROM api_tokens WHERE user_id = ? AND source = 'manual' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").get(current.user.id, now()) as { n: number };
    if (active.n >= MAX_ACTIVE_TOKENS) throw fail.conflict(`You have ${MAX_ACTIVE_TOKENS} active tokens; revoke one before creating another`);
    const scopes = normalizeScopes(input.scopes);
    const expiresAt = input.expiresInDays === null ? null : new Date(Date.now() + input.expiresInDays * DAY).toISOString();
    const { token, row } = createApiToken(db, { userId: current.user.id, name: input.name, scopes, source: "manual", expiresAt });
    audit(c, "token.create", { type: "token", id: row.id }, { name: input.name, scopes, expiresAt });
    return c.json({ token, apiToken: toApiToken(row) } satisfies CreatedApiToken, 201);
  });

  // A session may revoke any of the user's tokens; a token may revoke itself (any scope), or the user's other tokens
  // when it has the write scope.
  app.delete("/api/me/tokens/:id", (c) => {
    const current = actor(c);
    if (current.kind !== "user") throw fail.unauthorized();
    const id = c.req.param("id");
    const self = current.via === "token" && current.tokenId === id;
    if (current.via === "token" && !self && !current.scopes.includes("write")) throw fail.forbidden("This token lacks the write scope");
    const row = db.query("SELECT * FROM api_tokens WHERE id = ? AND user_id = ?").get(id, current.user.id) as ApiTokenRow | null;
    if (!row) throw fail.notFound("Token not found");
    if (!row.revoked_at) {
      revokeToken(db, row);
      audit(c, "token.revoke", { type: "token", id }, { name: row.name, source: row.source, self });
    }
    return c.body(null, 204);
  });
}
