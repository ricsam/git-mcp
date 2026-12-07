# Architecture

git-mcp is a self-hosted Git service with role-based access control: users and groups (with group admins) own
namespaces of repositories; repositories are private, internal or public; people are invited to private
repositories; members open **merge requests** from branches, anyone who can read a repository (every signed-in user
for public ones) opens **pull requests** from a fork; git works over HTTPS and SSH; an MCP server lets AI agents browse
the repositories their user can see and work with merge and pull requests. It is one Bun process with one SQLite
database and bare repositories on one volume, delivered as a container image and Helm chart.

## Components

| Path | What |
| --- | --- |
| `server/` | Bun + Hono server. `index.ts` (Bun.serve, routing of API/git/web paths, static web app), `app.ts` (context, middleware, modules), `config.ts`, `db.ts` (SQLite schema + migrations), `http.ts` (AppEnv, errors, helpers), `events.ts` (in-process events), `access.ts` (**the access engine**), `repos-core.ts`, `namespaces-core.ts`, `users-core.ts`, `groups-core.ts`, `settings-core.ts`, `protections-core.ts` (branch rules), `statuses-core.ts` (commit statuses), `auth/core.ts` (sessions, tokens, authentication, CSRF), `test-utils.ts`. |
| `server/git/` | `exec.ts` (safe git runner), `store.ts` (repositories on disk), `read.ts` (refs, commits, trees, blobs, diffs), `write.ts` (trees, commits, CAS ref updates, fetch between repositories), `paths.ts` (git URL shapes); the **git module**: smart HTTP and push hooks. |
| `server/auth/` | Auth module: setup, local and OIDC sign-in, `/api/me`, tokens, users admin, groups, settings, audit. |
| `server/repos/` | Repos module: namespaces, repository CRUD, forks, transfer, collaborators, invitations, branch protection. |
| `server/browse/` | Browse module: branches, tags, trees, blobs, raw files, history, commits, compare, blame, search, archives, the commit API, commit statuses. |
| `server/changes/` | Changes module: merge requests and pull requests, comments, reviews, merging, push synchronization. |
| `server/ssh/` | SSH module: the SSH server (ssh2), SSH keys and deploy keys. |
| `server/mcp/` | MCP module: `/mcp` tools and OAuth 2.1 for MCP clients. |
| `shared/` | Code shared by server and web: `types/` (API DTOs), `names.ts` (namespaces, repository names), `refs.ts` (ref names, protection patterns), `statuses.ts` (commit status states, limits, validation, combined state), `roles.ts`, `brand.ts`. |
| `src/` | React 19 + Vite + Tailwind 4 web app. |
| `charts/git-mcp/` | Helm chart. |
| `docs/` | Public user manual (Mintlify): installing and operating the chart, administration, git and MCP guides. |
| `internal-docs/` | Internal documentation: this file, `api.md` (the contract), releasing, Helm publishing, runbooks. |

## Naming

The product, image (`ghcr.io/ricsam/git-mcp`) and chart (`git-mcp`, repository https://git-mcp-charts.r5d.app)
share the repository name. UI strings come from `shared/brand.ts`.

## Data model (server/db.ts)

- **users** (`role` admin|user, `status` active|disabled|invited, optional local password, `handle`), **oidc_identities**
  (issuer + subject), **sessions**, **api_tokens** (personal `gmp_…` and OAuth `gmo_…`; SHA-256 hashes only),
  **oauth_clients/codes/grants**, **ssh_keys**.
- **groups** and **group_members** (`role` read|write|maintain|admin).
- **namespaces**: one per user and per group; `path` is the user's handle or the group's slug and is unique across both
  (the first URL segment). `users.handle` / `groups.slug` mirror it (`renameNamespace` keeps them in sync).
- **repositories**: `namespace_id`, `name` (case preserved) / `name_key` (lowercase, unique per namespace),
  `visibility`, `default_branch`, `fork_of_id`, `archived_at`, merge settings, `is_empty`, `next_change_number`.
  The bare repository is `DATA_DIR/repos/<id[0:2]>/<id>.git` — renames and transfers never touch the disk.
- **repo_members** (direct collaborators), **repo_group_shares** (a repository shared with a group),
  **repo_invitations** (pending; accepting creates a repo_members row), **branch_protections** (with
  `required_status_checks`, a JSON array of contexts), **deploy_keys**.
- **commit_statuses**: one row per status a CI/CD tool reported on a commit (`repo_id`, `sha`, `context`, `state`,
  `description`, `target_url`, `creator_id`); the newest row (`seq`) of a (repository, commit, context) is its current
  status, the older rows its history; at most 1000 rows and 100 contexts per commit and repository.
- **change_requests** (`kind` merge_request|pull_request, per-repository `number`, source repository/branch, target
  branch, `head_sha`, `base_sha`, state open|closed|merged, merge result), **change_reviews**, **change_comments**
  (general, replies, inline with path/side/line/commit_sha/diff_hunk), **change_events** (timeline).
- **settings** (`instance` → `InstanceSettings`, `oidc` → OIDC settings with the client secret encrypted by
  `SETTINGS_ENCRYPTION_KEY`), **audit_log**.

Migrations: `core:*` in `server/db.ts`, then each module's `migrations` (unique names such as `repos:001-…`). Before
the first release modules may edit their own migrations in place; afterwards they are append-only.

## Access model (server/access.ts)

One ladder of roles for repositories and group memberships: **read < write < maintain < admin**.

| Role | Grants on a repository |
| --- | --- |
| read | browse, clone/fetch, fork (when allowed), comment and review, open pull requests from a fork |
| write | push branches and tags (subject to branch protection), open merge requests, merge (subject to protection), create tags, close others' merge/pull requests, report commit statuses |
| maintain | settings (description, default branch, merge methods, forking), branch protection, move/delete tags, edit others' merge/pull requests |
| admin | collaborators, invitations, group shares, deploy keys, visibility, rename, transfer, archive, delete |

Effective role = the highest of: instance administrator (admin on every repository), owner of the user namespace
(admin), the caller's role in the group owning the namespace, a direct collaborator role, the role of a group share
the caller is a member of, or a deploy key (read or write, SSH only). Visibility grants read without a role: `public`
to everyone including anonymous visitors, `internal` to every signed-in user; with the instance setting
`allowPublicRepos` off, public acts as internal. Disabled users have no access. Archived repositories are read-only.
A repository the caller cannot read is **404**, never 403. Listings and searches use `readableReposSql()`.

**Namespaces.** A user creates repositories in their own namespace (instance setting `personalRepoCreation`), group
members with maintain or admin in the group's namespace, administrators anywhere. Group admins manage the group and its
members; a group always keeps at least one admin.

**Instance roles.** The first account (created at `/setup`, protected by `SETUP_TOKEN` in the chart) is an
administrator. Administrators manage users, groups, OIDC, instance settings and the audit log, and have admin access
to every repository (moderation and recovery).

## Git

- **Smart HTTP** (`/<owner>/<repo>[.git]/info/refs`, `git-upload-pack`, `git-receive-pack`; protocol v2 supported):
  the server spawns `git upload-pack`/`receive-pack --stateless-rpc` with a sanitized environment. Clients
  authenticate with HTTP Basic using a personal access token as the password (the user name is ignored); anonymous
  clients may fetch public repositories. Session cookies are never used for git.
- **SSH** (ssh2, in-process, default port 2222): public-key authentication against users' SSH keys and repositories'
  deploy keys (any user name; `git` by convention); `git-upload-pack`, `git-receive-pack` and `git-upload-archive`.
- **Push rules** are enforced by a pre-receive hook that calls back into the server (over a Unix socket) with the push
  context; `refUpdateProblem()` in `protections-core.ts` is the single rule set, also used by the commit and branch APIs
  and merges. Only `refs/heads/*` and `refs/tags/*` can be pushed. After a push, the post-receive hook makes the server
  emit a `push` event (`server/events.ts`), which updates merge/pull requests.
- **Merge and pull requests** keep their head in `refs/merge-requests/<n>/head` / `refs/pull/<n>/head` of the target
  repository (fetched from the fork for pull requests). Merging uses `git merge-tree --write-tree` (no working tree;
  git ≥ 2.40 required), `commit-tree` and a compare-and-swap `update-ref`; methods: merge commit, squash, fast-forward,
  rebase.
- **Reading** (`server/git/read.ts`) uses plumbing commands with NUL-separated output; diffs come from
  `--raw --numstat -z` plus a patch for the files within limits.

## Security notes

- Every git invocation goes through `server/git/exec.ts`: no inherited `GIT_*` variables, no system/global config,
  literal pathspecs, timeouts and output caps. User input never reaches an option position (`--end-of-options`, `--`).
- Raw file responses are served with `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff` and
  `text/plain` (or attachment) for active types, so repository content never runs as part of the app.
- Sessions: random 32-byte cookie (`gm_session`, HttpOnly, SameSite=Lax, Secure on https), CSRF Origin check for
  cookie-authenticated mutations. Tokens: personal (`gmp_`, everywhere), OAuth (`gmo_`, 1 hour, rotating refresh tokens; only at `/mcp` and on the tools' in-process calls).
  Scopes `read`, `write`, `admin`.

## Development

```sh
bun install
bun run dev            # API (and git/SSH) on :3000 / :2222
bun run dev:web        # web app on :5173 (proxies /api, /mcp, /oauth and git URLs)
bun test               # all tests (bun:test); server tests use server/test-utils.ts
bun run typecheck
```
