import type { Migration } from "../db";

/** Schema owned by the MCP module (the OAuth tables themselves are in core:001). */
export const mcpMigrations: Migration[] = [
  {
    name: "mcp:001-oauth-requests",
    up(db) {
      db.exec(`
        -- Authorization requests waiting for the user's consent: created by GET /oauth/authorize for the signed-in user,
        -- consumed by POST /oauth/authorize/decision (or purged when they expire).
        CREATE TABLE oauth_requests (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          redirect_uri TEXT NOT NULL,
          state TEXT,
          code_challenge TEXT NOT NULL,
          scopes TEXT NOT NULL,               -- JSON array
          resource TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE INDEX oauth_requests_expires ON oauth_requests(expires_at);

        -- The grant family a code was exchanged into, so replaying the code can revoke what it produced.
        ALTER TABLE oauth_codes ADD COLUMN family_id TEXT;
        CREATE INDEX oauth_codes_expires ON oauth_codes(expires_at);

        -- The refresh token a grant was issued for (null for the first one): bounds how often a just-rotated token may be replayed.
        ALTER TABLE oauth_grants ADD COLUMN parent_id TEXT;
        CREATE INDEX oauth_grants_parent ON oauth_grants(parent_id) WHERE parent_id IS NOT NULL;

        CREATE INDEX oauth_grants_client ON oauth_grants(client_id);
        CREATE INDEX api_tokens_oauth_grant ON api_tokens(oauth_grant_id) WHERE oauth_grant_id IS NOT NULL;
        CREATE INDEX api_tokens_oauth_client ON api_tokens(oauth_client_id, user_id) WHERE oauth_client_id IS NOT NULL;
      `);
    },
  },
];
