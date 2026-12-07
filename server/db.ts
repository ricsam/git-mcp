import { Database } from "bun:sqlite";

export type DB = Database;

/**
 * Migrations are identified by name and applied once, in order: the core schema first, then each module's
 * migrations in registration order (see registerMigrations). Before the first release a module may edit its own
 * migrations in place; after a release they are append-only.
 */
export interface Migration {
  name: string;
  up(db: Database): void;
}

const CORE: Migration[] = [
  {
    name: "core:001-initial",
    up(db) {
      db.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        -- People ------------------------------------------------------------------------------------------------

        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT,
          name TEXT NOT NULL,
          handle TEXT NOT NULL,               -- = namespaces.path of the user's namespace (kept in sync)
          role TEXT NOT NULL CHECK (role IN ('admin','user')),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','invited')),
          password_hash TEXT,
          must_change_password INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_login_at TEXT
        );
        CREATE UNIQUE INDEX users_email ON users(email) WHERE email IS NOT NULL;
        CREATE UNIQUE INDEX users_handle ON users(handle);

        CREATE TABLE oidc_identities (
          issuer TEXT NOT NULL,
          subject TEXT NOT NULL,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          email TEXT,
          created_at TEXT NOT NULL,
          last_login_at TEXT,
          PRIMARY KEY (issuer, subject)
        );
        CREATE INDEX oidc_identities_user ON oidc_identities(user_id);

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,                -- sha256(token) hex
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          user_agent TEXT,
          ip TEXT
        );
        CREATE INDEX sessions_user ON sessions(user_id);

        CREATE TABLE api_tokens (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,    -- sha256(token) hex
          prefix TEXT NOT NULL,
          scopes TEXT NOT NULL,               -- JSON array of TokenScope
          source TEXT NOT NULL CHECK (source IN ('manual','oauth')),
          oauth_client_id TEXT,
          oauth_grant_id TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT,
          last_used_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX api_tokens_user ON api_tokens(user_id);

        CREATE TABLE oauth_clients (
          id TEXT PRIMARY KEY,                -- client_id
          name TEXT NOT NULL,
          redirect_uris TEXT NOT NULL,        -- JSON array
          metadata TEXT NOT NULL,             -- JSON: sanitized registration metadata
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );

        CREATE TABLE oauth_codes (
          code_hash TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          redirect_uri TEXT NOT NULL,
          code_challenge TEXT NOT NULL,
          scopes TEXT NOT NULL,
          resource TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT
        );

        -- One row per refresh token; a refresh rotates to a new row in the same family.
        CREATE TABLE oauth_grants (
          id TEXT PRIMARY KEY,
          family_id TEXT NOT NULL,
          client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          refresh_token_hash TEXT NOT NULL UNIQUE,
          scopes TEXT NOT NULL,
          resource TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          rotated_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX oauth_grants_family ON oauth_grants(family_id);
        CREATE INDEX oauth_grants_user ON oauth_grants(user_id);

        CREATE TABLE ssh_keys (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          key_type TEXT NOT NULL,             -- e.g. ssh-ed25519
          public_key TEXT NOT NULL,           -- "<type> <base64>" (comment stripped)
          fingerprint TEXT NOT NULL UNIQUE,   -- SHA256:… ; also unique across deploy_keys (checked in code)
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE INDEX ssh_keys_user ON ssh_keys(user_id);

        -- Groups and namespaces ----------------------------------------------------------------------------------

        CREATE TABLE groups (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,          -- = namespaces.path of the group's namespace (kept in sync)
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE group_members (
          group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('read','write','maintain','admin')),
          added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          added_at TEXT NOT NULL,
          PRIMARY KEY (group_id, user_id)
        );
        CREATE INDEX group_members_user ON group_members(user_id);

        -- One namespace per user and per group; paths are unique across both (the first URL segment).
        CREATE TABLE namespaces (
          id TEXT PRIMARY KEY,
          path TEXT NOT NULL UNIQUE,          -- lowercase (shared/names.ts NAMESPACE_PATTERN)
          kind TEXT NOT NULL CHECK (kind IN ('user','group')),
          user_id TEXT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
          group_id TEXT UNIQUE REFERENCES groups(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          CHECK ((kind = 'user' AND user_id IS NOT NULL AND group_id IS NULL)
              OR (kind = 'group' AND group_id IS NOT NULL AND user_id IS NULL))
        );

        -- Repositories -------------------------------------------------------------------------------------------

        -- The bare repository lives at DATA_DIR/repos/<id[0:2]>/<id>.git, so renames and transfers never move it.
        CREATE TABLE repositories (
          id TEXT PRIMARY KEY,
          namespace_id TEXT NOT NULL REFERENCES namespaces(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          name_key TEXT NOT NULL,             -- lowercase name (lookups and uniqueness ignore case)
          description TEXT NOT NULL DEFAULT '',
          visibility TEXT NOT NULL CHECK (visibility IN ('private','internal','public')),
          default_branch TEXT NOT NULL,
          fork_of_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,
          archived_at TEXT,
          allow_forking INTEGER NOT NULL DEFAULT 1,
          merge_methods TEXT NOT NULL DEFAULT '["merge","squash","fast_forward","rebase"]', -- JSON array of MergeMethod
          default_merge_method TEXT NOT NULL DEFAULT 'merge',
          delete_branch_on_merge INTEGER NOT NULL DEFAULT 0,
          is_empty INTEGER NOT NULL DEFAULT 1,
          next_change_number INTEGER NOT NULL DEFAULT 1,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          pushed_at TEXT,
          UNIQUE (namespace_id, name_key)
        );
        CREATE INDEX repositories_visibility ON repositories(visibility) WHERE visibility != 'private';
        CREATE INDEX repositories_fork_of ON repositories(fork_of_id) WHERE fork_of_id IS NOT NULL;
        CREATE INDEX repositories_updated ON repositories(updated_at);

        -- Direct collaborators.
        CREATE TABLE repo_members (
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('read','write','maintain','admin')),
          added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          added_at TEXT NOT NULL,
          PRIMARY KEY (repo_id, user_id)
        );
        CREATE INDEX repo_members_user ON repo_members(user_id);

        -- A repository shared with a whole group (every member gets the role).
        CREATE TABLE repo_group_shares (
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('read','write','maintain','admin')),
          added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          added_at TEXT NOT NULL,
          PRIMARY KEY (repo_id, group_id)
        );
        CREATE INDEX repo_group_shares_group ON repo_group_shares(group_id);

        -- Pending invitations; accepting one creates a repo_members row and deletes the invitation.
        CREATE TABLE repo_invitations (
          id TEXT PRIMARY KEY,
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          invitee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          inviter_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          role TEXT NOT NULL CHECK (role IN ('read','write','maintain','admin')),
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          UNIQUE (repo_id, invitee_id)
        );
        CREATE INDEX repo_invitations_invitee ON repo_invitations(invitee_id);

        CREATE TABLE branch_protections (
          id TEXT PRIMARY KEY,
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          pattern TEXT NOT NULL,
          push_role TEXT NOT NULL CHECK (push_role IN ('read','write','maintain','admin','nobody')),
          merge_role TEXT NOT NULL CHECK (merge_role IN ('read','write','maintain','admin')),
          allow_force_push INTEGER NOT NULL DEFAULT 0,
          allow_deletion INTEGER NOT NULL DEFAULT 0,
          required_approvals INTEGER NOT NULL DEFAULT 0,
          dismiss_stale_approvals INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (repo_id, pattern)
        );

        CREATE TABLE deploy_keys (
          id TEXT PRIMARY KEY,
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          key_type TEXT NOT NULL,
          public_key TEXT NOT NULL,
          fingerprint TEXT NOT NULL UNIQUE,   -- also unique across ssh_keys (checked in code)
          read_only INTEGER NOT NULL DEFAULT 1,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE INDEX deploy_keys_repo ON deploy_keys(repo_id);

        -- Merge requests (same-repository source) and pull requests (fork source) --------------------------------

        CREATE TABLE change_requests (
          id TEXT PRIMARY KEY,
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,   -- target repository
          number INTEGER NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('merge_request','pull_request')),
          title TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          source_repo_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,    -- = repo_id for merge requests
          source_branch TEXT NOT NULL,
          target_branch TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          base_sha TEXT,                      -- merge base at the last update
          state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed','merged')),
          draft INTEGER NOT NULL DEFAULT 0,
          merge_commit_sha TEXT,
          merge_method TEXT,
          merged_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          merged_at TEXT,
          closed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          closed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (repo_id, number)
        );
        CREATE INDEX change_requests_list ON change_requests(repo_id, state, kind, updated_at);
        CREATE INDEX change_requests_source ON change_requests(source_repo_id, source_branch) WHERE state = 'open';
        CREATE INDEX change_requests_target ON change_requests(repo_id, target_branch) WHERE state = 'open';
        CREATE INDEX change_requests_author ON change_requests(author_id);

        CREATE TABLE change_reviews (
          id TEXT PRIMARY KEY,
          change_id TEXT NOT NULL REFERENCES change_requests(id) ON DELETE CASCADE,
          author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          state TEXT NOT NULL CHECK (state IN ('approved','changes_requested','commented')),
          body TEXT NOT NULL DEFAULT '',
          commit_sha TEXT NOT NULL,
          dismissed_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX change_reviews_change ON change_reviews(change_id);

        CREATE TABLE change_comments (
          id TEXT PRIMARY KEY,
          change_id TEXT NOT NULL REFERENCES change_requests(id) ON DELETE CASCADE,
          author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          body TEXT NOT NULL,
          in_reply_to_id TEXT REFERENCES change_comments(id) ON DELETE SET NULL,
          review_id TEXT REFERENCES change_reviews(id) ON DELETE CASCADE,
          -- Inline comments: the anchor in the diff between merge base and commit_sha.
          path TEXT,
          side TEXT CHECK (side IN ('old','new')),
          line INTEGER,
          commit_sha TEXT,
          diff_hunk TEXT,
          resolved_at TEXT,
          resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX change_comments_change ON change_comments(change_id, created_at);

        CREATE TABLE change_events (
          id TEXT PRIMARY KEY,
          change_id TEXT NOT NULL REFERENCES change_requests(id) ON DELETE CASCADE,
          actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          kind TEXT NOT NULL,
          data TEXT NOT NULL DEFAULT '{}',    -- JSON
          created_at TEXT NOT NULL
        );
        CREATE INDEX change_events_change ON change_events(change_id, created_at);

        -- Audit -------------------------------------------------------------------------------------------------

        CREATE TABLE audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at TEXT NOT NULL,
          actor_id TEXT,
          action TEXT NOT NULL,
          target_type TEXT,
          target_id TEXT,
          details TEXT,
          ip TEXT
        );
        CREATE INDEX audit_log_at ON audit_log(at);
      `);
    },
  },
  {
    name: "core:002-commit-statuses",
    up(db) {
      db.exec(`
        -- Results that CI/CD tools report on commits (POST /api/repos/:owner/:repo/statuses/:sha), one row per report. The
        -- newest row (highest seq) of a (repository, commit, context) is that context's current status; older rows are
        -- its history. See server/statuses-core.ts.
        CREATE TABLE commit_statuses (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL,
          repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          sha TEXT NOT NULL,                  -- full commit SHA, lowercase
          context TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending','running','success','failure','error','cancelled')),
          description TEXT,
          target_url TEXT,
          creator_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX commit_statuses_commit ON commit_statuses(repo_id, sha, context, seq);

        -- Contexts whose current status on the head commit must be success before merging (JSON array of strings).
        ALTER TABLE branch_protections ADD COLUMN required_status_checks TEXT NOT NULL DEFAULT '[]';
      `);
    },
  },
];

const moduleMigrations: Migration[] = [];

/** Modules add their own migrations (names must be unique, e.g. "repos:001-…"). Call before migrate(). */
export function registerMigrations(migrations: Migration[]) {
  for (const migration of migrations) {
    if ([...CORE, ...moduleMigrations].some((m) => m.name === migration.name)) continue;
    moduleMigrations.push(migration);
  }
}

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

export function migrate(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set((db.query("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name));
  for (const migration of [...CORE, ...moduleMigrations]) {
    if (applied.has(migration.name)) continue;
    db.transaction(() => {
      migration.up(db);
      db.query("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(migration.name, new Date().toISOString());
    }).immediate();
  }
}

export const now = () => new Date().toISOString();
