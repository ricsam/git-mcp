# HTTP API contract

The contract between the server modules, the web app and the MCP tools. DTOs live in `shared/types/` (the source of
truth for shapes); this document lists routes, who may call them and behaviors. Module owners are in parentheses.
Keep this file, the DTOs and every consumer in step in the same change.

## Conventions

- JSON in and out, camelCase. Errors: `{ "error": { "code", "message", "details"? } }` with the codes in
  `shared/types/common.ts` (401 unauthorized, 403 forbidden, 404 not_found, 409 conflict, 400 invalid_request,
  412 precondition_failed, 413, 429, 503 setup_required, 500).
- **Authentication**: session cookie `gm_session` (browser), `Authorization: Bearer <token>` (API, MCP), or HTTP Basic
  with the token as password (git; accepted on API routes too). An invalid Authorization header is 401, never anonymous.
  **OAuth tokens (`gmo_`, issued to MCP clients) work only at `/mcp` and on the MCP tools' in-process calls** (binding
  `mcpTool`); anywhere else, including git, they are 403. Audit entries of actions taken with them carry
  `details.oauthClientId`.
- **Scopes**: GET needs `read`; mutations need `write`; `/api/admin/*` needs `admin` and an administrator. Sessions have
  every scope. `requireUser(c, scope)` / `requireAdmin(c)` in `server/http.ts`.
- **CSRF**: cookie-authenticated mutations need `Origin: BASE_URL` (`originCheck`).
- **Pagination**: `?cursor=&limit=` → `Page<T>` `{ items, nextCursor }` (limit default 30, max 100). Cursors are opaque.
- **Repositories** are addressed as `/api/repos/:owner/:repo` (case-insensitive, `.git` suffix ignored). Unknown and
  unreadable repositories are both 404 `Repository not found`. Readable but insufficient role: 403 (401 when
  anonymous). Write operations on archived repositories: 403. Use `assertRepoLevel` / `assertWritable` from
  `server/access.ts` and `findRepo` from `server/repos-core.ts`.
- **Refs in query strings**: `ref` accepts a branch, tag, full ref or (abbreviated) commit SHA (`resolveRef`); default:
  the default branch. Unknown ref: 404 `Ref not found`. Paths: `path` relative to the root, validated with `cleanPath`
  (invalid: 400).
- Every security-relevant mutation writes the audit log (`audit()` in `server/auth/audit.ts`), never with secrets.

## Public configuration and setup (auth)

| Route | Who | Notes |
| --- | --- | --- |
| `GET /api/config` | anyone | `PublicConfig`: product name, version, `baseUrl`, `needsSetup`, `oidc`, and the instance settings the UI needs (`groupCreation`, `allowPublicRepos`, `defaultBranch`). `ssh` from `config.ssh` (null when disabled) with host key fingerprints from `hostKeyFingerprints(ctx)` in `server/ssh/host-keys.ts`. |
| `GET /api/setup` | anyone | `SetupStatus` |
| `POST /api/setup` | anyone, while no user exists | `SetupRequest` → 201 `Me`; first user becomes administrator atomically (immediate transaction, re-check); `claimToken` required when `SETUP_TOKEN` is set (constant-time compare, rate-limited). Signs in. Second setup: 409. |
| `GET /api/auth/providers` | anyone | `AuthProviders` |
| `POST /api/auth/login` | anyone | `LoginRequest` (email or handle + password) → `Me`; one generic 401; rate limit per IP and per login. |
| `POST /api/auth/logout` | anyone | 204 |
| `GET /api/auth/oidc/login?returnTo=` | anyone | 302 to the provider (state, nonce, PKCE in an encrypted short-lived cookie; same-origin `returnTo` only). |
| `GET /api/auth/oidc/callback` | anyone | 302 to `returnTo` or `/login?error=<code>`: `oidc_failed`, `email_unverified`, `signup_disabled`, `domain_not_allowed`, `account_disabled`, `account_exists`. Identities bind to issuer+subject; an email never links an existing account except an `invited` one. New accounts get a handle derived from `preferred_username` or the email. Admin groups promote. |

Notes: `LoginRequest.login` is an email address or a handle (case-insensitive; a value containing `@` is an email). Failed
attempts are rate limited per client address (30) and per typed login (10) per 15 minutes: 429 with `Retry-After`. The
OIDC `displayName` is the provider's name: the sign-in button reads "Sign in with <displayName>". A new account's handle
is the provider's `preferred_username` when it is a valid free namespace, otherwise derived from the email.

## Me, tokens, users (auth)

| Route | Who | Notes |
| --- | --- | --- |
| `GET /api/me` | signed in | `Me` (with `pendingInvitations`; every entry of `groups` is a group the caller belongs to, so `myRole` is always set) |
| `PATCH /api/me` | signed in, write | `UpdateMeRequest`; `handle` renames the namespace (`namespaceProblem`, `isNamespaceTaken` → 409, `renameNamespace`, audited). |
| `POST /api/me/password` | session | `ChangePasswordRequest` → 204; ends other sessions. |
| `GET /api/me/tokens` | signed in | `ApiToken[]` (manual and OAuth) |
| `POST /api/me/tokens` | session only | `CreateTokenRequest` → 201 `CreatedApiToken` (shown once; `admin` only for administrators). |
| `DELETE /api/me/tokens/:id` | signed in | 204; own tokens only. |
| `GET /api/users?q=&limit=` | signed in | `DirectoryUser[]` matching name, handle or email (active and invited users). |
| `GET /api/admin/users?q=&status=&cursor=` | admin | `Page<User>` |
| `POST /api/admin/users` | admin | `AdminCreateUserRequest` → 201 `User` (creates the namespace; handle validation as above). |
| `PATCH /api/admin/users/:id` | admin | `AdminUpdateUserRequest` → `User`; last active admin cannot be demoted/disabled; admins cannot disable themselves; disabling ends sessions and revokes OAuth grants. |
| `POST /api/admin/users/:id/password` | admin | `AdminResetPasswordRequest` → 204 |
| `POST /api/admin/users/:id/sign-out` | admin | 204, ends all sessions |
| `GET/PUT /api/admin/oidc` | admin | `OidcSettings` / `OidcSettingsInput`; secret encrypted (AES-256-GCM, `SETTINGS_ENCRYPTION_KEY`). |
| `POST /api/admin/oidc/test` | admin | `OidcTestResult` (discovery only) |
| `GET/PUT /api/admin/settings` | admin | `InstanceSettings` (zod-validated; `defaultBranch` must pass `refNameProblem`). |
| `GET /api/admin/audit?action=&actorId=&cursor=` | admin | `Page<AuditEntry>` newest first; `action` matches that action and everything below it (`user` → `user.*`). |

Notes:

- **Forced password change.** A browser *session* of a user with `mustChangePassword` (an administrator chose their
  password) may only call `GET /api/me`, `POST /api/me/password`, `POST /api/auth/logout`, `GET /api/config`,
  `GET /api/setup` and `GET /api/auth/providers`. Every other `/api/*` request and `POST /oauth/authorize/decision` is 403
  with `details: { reason: "password_change_required" }`. Tokens are not affected.
- **Administrator powers need the `admin` scope on tokens** (`/api/admin/*`, and managing groups one is not an admin of);
  mutations additionally need `write`. A plain write token of an administrator is just a user.
- `PUT /api/admin/settings` takes a partial body (omitted settings keep their value; unknown ones are 400); a PUT that
  changes nothing is not audited. Settings changes take effect at once (`getInstanceSettings` is cache-invalidated).
- Disabling a user ends their sessions and revokes their OAuth grants and access tokens; revoking an OAuth access token
  with `DELETE /api/me/tokens/:id` revokes its whole grant family (the refresh token as well).

## Groups (auth)

| Route | Who | Notes |
| --- | --- | --- |
| `GET /api/groups?scope=mine\|all&q=` | signed in | `Group[]`; `all` lists every group (names are not secret). |
| `POST /api/groups` | per `groupCreation` | `CreateGroupRequest` → 201 `Group`; the slug is a namespace (`slugProblem`, free across users and groups, 409); the creator becomes group admin. |
| `GET /api/groups/:idOrSlug` | anyone | `GroupDetail`; members listed for signed-in callers only. |
| `PATCH /api/groups/:idOrSlug` | group admin, administrator | `UpdateGroupRequest`; slug rename via `renameNamespace`. |
| `DELETE /api/groups/:idOrSlug` | group admin, administrator | `DeleteGroupRequest` (`confirm` = slug) → 204; deletes every repository in the namespace first (`deleteRepository`), then the group. |
| `PUT /api/groups/:idOrSlug/members/:userId` | group admin, administrator | `SetGroupMemberRequest` → `GroupMember`; adds or changes; cannot demote the last group admin (409). |
| `DELETE /api/groups/:idOrSlug/members/:userId` | group admin, administrator, or the member themself | 204; the last group admin cannot leave or be removed (409). |

Notes: `GET /api/groups` defaults to `scope=mine` (`limit` default 200). Slugs are lowercased and cannot look like a UUID
(groups are addressed by ID or slug). In `/members/:userId` the user may be given by ID or by handle. The last group admin
cannot be demoted, removed or leave, administrators included (409). `confirm` must equal the slug exactly. Group pages are
readable by anyone; only the member list needs a signed-in caller.

## Namespaces and repositories (repos)

| Route | Who | Notes |
| --- | --- | --- |
| `GET /api/namespaces/:path` | anyone | `NamespaceDetail` (404 when unknown; group namespaces are visible to everyone, user namespaces too, except users who have not signed in yet — status `invited` — whom anonymous callers do not see). `path` ignores case. |
| `GET /api/namespaces/:path/repos?q=&visibility=&sort=&cursor=&limit=` | anyone | `Page<RepoSummary>` readable by the caller. `sort`: `updated` (default), `name`, `created`, `pushed`. |
| `GET /api/repos?scope=&q=&visibility=&sort=&cursor=&limit=` | anyone | `Page<RepoSummary>`; `scope`: `explore` (default: everything readable), `mine` (the caller's namespace), `member` (where the caller has a role: owner, group member, collaborator, group share); `mine` and `member` are 401 for anonymous callers. `q` matches name, `owner/name` and description (case-insensitive, wildcards literal); `visibility` narrows by the stored visibility. |
| `POST /api/repos` | `canCreateIn` the namespace | `CreateRepoRequest` → 201 `Repository` (`namespace` defaults to the caller's own: 404 when unknown, 403 when `canCreateIn` says no; `repoNameProblem`, `refNameProblem` for `defaultBranch` (default: instance setting); 409 on a taken name; `public` refused (403) when public repositories are off; `initReadme` commits `README.md` as the caller, see `gitIdentityOf`). Uses `createRepository`. |
| `GET /api/repos/:owner/:repo` | read | `Repository` (branch/tag counts via `countRefs`; `forkCount` counts only forks the caller can read). |
| `PATCH /api/repos/:owner/:repo` | maintain; admin for name, visibility, archived | `UpdateRepoRequest` → `Repository`. Fields equal to the current value are no-ops and need no role. `defaultBranch` must be an existing branch (an empty repository accepts any valid name) and also updates the bare repository's HEAD. `mergeMethods` is stored in the order merge, squash, fast_forward, rebase without duplicates; `defaultMergeMethod` must be among the resulting methods (400). Rename: 409 when taken (ignoring case; a change of case only is fine); emits `repo.renamed` (`from`/`to` are `owner/name`). Visibility: `public` refused (403) when public repositories are off; emits `repo.visibility`. Archived repositories accept nothing but `{ archived: false }` on its own (403 otherwise). |
| `DELETE /api/repos/:owner/:repo` | admin | `DeleteRepoRequest` (`confirm` = full name, case-insensitive) → 204 (`deleteRepository`; also for archived repositories). |
| `POST /api/repos/:owner/:repo/transfer` | admin **and owner of the source namespace** (`ownsNamespace`: the user, a group admin, an instance administrator — an admin collaborator cannot take a repository away), and `canCreateIn` the target namespace | `TransferRepoRequest` → `Repository`; 409 when the name is taken there, 400 when it already belongs to the namespace; emits `repo.renamed`. Disk paths never change. |
| `GET /api/repos/:owner/:repo/forks?sort=&cursor=&limit=` | read | `Page<RepoSummary>` of the direct forks the caller can read. |
| `POST /api/repos/:owner/:repo/forks` | read + `allowForking` (for everyone, admins included) + `canCreateIn` target | `ForkRepoRequest` (the body may be empty) → 201 `Repository`. The fork keeps the source's effective visibility (a fork of a private repository stays private and gives the forker admin on it — they could already read the source; `public` becomes `internal` while public repositories are off). Archived and empty sources can be forked. 409 when the name is taken. A fork of a fork points at its direct parent; deleting the parent leaves the fork in place without one. |
| `GET /api/repos/:owner/:repo/collaborators` | maintain | `CollaboratorsResponse` (direct collaborators by name, then group shares, then pending unexpired invitations). |
| `PUT /api/repos/:owner/:repo/collaborators/users/:userId` | admin | `SetCollaboratorRequest` → `Collaborator`; changes the role of an existing collaborator (404 for anyone else: new people are invited). `:userId` is an ID or a handle. |
| `DELETE /api/repos/:owner/:repo/collaborators/users/:userId` | admin, or the collaborator themself | 204; 404 when not a collaborator. Allowed on archived repositories. |
| `PUT /api/repos/:owner/:repo/collaborators/groups/:groupIdOrSlug` | admin | `SetCollaboratorRequest` → `Collaborator`; shares the repository with a group directly (adds or changes, 200 either way). |
| `DELETE /api/repos/:owner/:repo/collaborators/groups/:groupIdOrSlug` | admin | 204; 404 when not shared. Allowed on archived repositories. |
| `POST /api/repos/:owner/:repo/invitations` | admin | `CreateInvitationRequest` (`user`: handle, email or ID) → 201 `RepoInvitation`; the invitee must exist and not be disabled (404 otherwise; people who have not signed in yet can be invited); 409 when an unexpired invitation is pending or the user already has that role or higher (any source: owner, group, collaborator, share, instance admin); expires after `invitationExpiryDays`. |
| `DELETE /api/repos/:owner/:repo/invitations/:id` | admin | 204 (cancel); allowed on archived repositories. |
| `GET /api/me/invitations` | signed in | `RepoInvitation[]` pending and unexpired, newest first (at most 200). |
| `POST /api/me/invitations/:id/accept` | the invitee | → `RepoSummary`; creates the collaborator row (upgrading only: never lowers an existing role) and deletes the invitation. 404 for anyone else, and when expired. |
| `POST /api/me/invitations/:id/decline` | the invitee | 204 |
| `GET /api/repos/:owner/:repo/protections` | write | `BranchProtection[]` by pattern |
| `POST /api/repos/:owner/:repo/protections` | maintain | `BranchProtectionInput` → 201 (`patternProblem`; 409 for a duplicate pattern; `requiredApprovals` 0–10; `requiredStatusChecks`: commit status contexts, checked like the `context` of a status (`statusContextProblem`), trimmed, duplicates dropped, at most 20 (400); only `pattern` is required: `pushRole` and `mergeRole` default to `write`, the flags to false except `dismissStaleApprovals` (true), `requiredStatusChecks` to `[]`; at most 100 rules per repository). |
| `PATCH /api/repos/:owner/:repo/protections/:id` | maintain | partial `BranchProtectionInput` → `BranchProtection`; 409 when the new pattern is taken; `requiredStatusChecks` replaces the whole list. |
| `DELETE /api/repos/:owner/:repo/protections/:id` | maintain | 204 |

Behaviors shared by these routes:

- Checks run in this order (`loadRepo` in `server/repos/guard.ts`): a token lacking the scope (403) → unknown or unreadable repository (404) → anonymous mutation (401) → role below the minimum (403, 401 anonymous) → archived (403).
- **Archived repositories** refuse every write. Exceptions: un-archiving (alone), deleting, revoking access (removing collaborators and group shares, cancelling invitations), forking, and answering invitations that were sent before.
- Request bodies are strict JSON (unknown fields are 400) of at most 64 KiB; descriptions are at most 1000 characters (line breaks are kept as `\n`, other control characters refused).
- Lists are keyset-paginated (`cursor` is opaque and bound to its `sort`; `limit` 1–100, default 30) and always filtered with `readableReposSql`.
- Audit actions: `repo.create`, `repo.fork`, `repo.delete`, `repo.update` (settings, with the changes), `repo.rename`, `repo.visibility`, `repo.transfer`, `repo.archive`, `repo.unarchive`, `repo.collaborator.update|remove`, `repo.group_share.add|update|remove`, `repo.invitation.create|accept|decline|cancel`, `repo.protection.create|update|delete`. Ref changes (branches, tags, commits) are audited by the browse routes and pushes by the git module: see their sections.

## Browsing and the commit API (browse)

All need read unless noted; mutations need the `write` token scope. Commit authors/committers get `GitPerson.user` from `usersByEmails`.
`ref` is a branch, tag, full ref or (abbreviated) commit SHA (default, also for `HEAD`: the default branch); `path` is relative to
the repository root (`""`, the default, is the root), through `cleanPath`. Empty repositories answer every ref-based route with
**404 `details: { empty: true }`** so the web app can show push instructions (the branch and tag listings are empty pages, searches find
nothing). Free text that reaches git (refs, paths, authors, dates, search text, JSON strings, path parameters) with control characters is
**400**, never 500; unknown refs are 404 `Ref not found`.

| Route | Notes |
| --- | --- |
| `GET /api/repos/:owner/:repo/branches?q=&cursor=&limit=&aheadBehind=1` | `Page<Branch>`; default branch first, then by most recent commit; `q` filters by name (case-insensitive); `protected` from `protectionFor`; `aheadBehind=1` counts commits ahead of/behind the default branch for the returned page only. |
| `POST /api/repos/:owner/:repo/branches` | write; `CreateBranchRequest` → 201 `Branch` (`from`: branch, tag or SHA; default: the default branch). `refUpdateProblem` (not forced) → 412 with its message; 409 when the branch exists or conflicts with another ref (`a` and `a/b`); emits `push` (source `api`); audited (`repo.branch.create`). |
| `DELETE /api/repos/:owner/:repo/branches/:branch{.+}` | write; 204; `refUpdateProblem` (default branch, protection rules) → 412; unknown → 404; compare-and-swap (409 when it moved meanwhile); emits `push`; audited (`repo.branch.delete`). |
| `GET /api/repos/:owner/:repo/tags?cursor=&limit=` | `Page<Tag>` newest commit first (same commit: version order, newest first); `commit` is the peeled commit; annotation messages are read up to 128 KiB. |
| `POST /api/repos/:owner/:repo/tags` | write; `CreateTagRequest` → 201 `Tag`: annotated (`git mktag`, tagger = caller) when `message` is not blank, lightweight otherwise; 409 when it exists; emits `push`; audited (`repo.tag.create`). |
| `DELETE /api/repos/:owner/:repo/tags/:tag{.+}` | maintain → 204; emits `push`; audited (`repo.tag.delete`). |
| `GET /api/repos/:owner/:repo/resolve?spec=` | `PathResolution`: the longest existing branch/tag prefix of `spec` (branch names may contain slashes; a branch wins over a tag of the same name), else a leading (abbreviated) SHA; the rest is the path, `type` is what it is at that ref (`null` when missing). `refs/heads/…`, `refs/tags/…`, `HEAD` and an empty spec (the default branch) are understood. |
| `GET /api/repos/:owner/:repo/tree?ref=&path=` | `TreeResponse` (directories first); 404 when the path is not a directory; `truncated: true` when the directory has more than 20,000 entries (only the first are listed). |
| `GET /api/repos/:owner/:repo/tree-commits?ref=&path=` | `{ entries: { path: string; commit: Commit }[] }` latest commit per entry, from one pass over the history; bounded (5,000 commits, 4 s): entries whose last change is further back are omitted. |
| `GET /api/repos/:owner/:repo/blob?ref=&path=` | `BlobResponse`: text up to 1 MiB; larger files `truncated: true, content: null`; `binary` (NUL in the first 8000 bytes or invalid UTF-8); `lfs` for Git LFS pointer files; `symlinkTarget` for symlinks. 404 for directories and submodules. |
| `GET /api/repos/:owner/:repo/raw?ref=&path=&download=1` | Raw bytes. `Content-Security-Policy: default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox`, `X-Content-Type-Options: nosniff`; inline only for images (not SVG), audio, video, PDF and plain text (HTML/SVG/XML/JS/CSS shown as `text/plain`); everything else, and `download=1`, `attachment` (active types as `application/octet-stream`); types come from the file name. PDFs get the policy without `sandbox` (PDF viewers cannot run in a sandboxed document). `ETag` = blob SHA with `If-None-Match` → 304 (after the access checks); `Range` (one range, `If-Range`); HEAD; `Content-Length` for files up to 2 MiB (bigger ones are streamed, chunked). Symlinks are served as their target text. |
| `GET /api/repos/:owner/:repo/readme?ref=&path=` | `BlobResponse` of the directory's README (README.md, README.markdown, README.rst, README.txt, README; any letter case, in that order of preference), 404 if none. |
| `GET /api/repos/:owner/:repo/commits?ref=&path=&author=&since=&until=&cursor=&limit=` | `Page<Commit>` newest first; `author` is a fixed string matched case-insensitively against name and email; `since`/`until` are ISO 8601 dates or unix seconds (400 otherwise); the cursor pins the starting commit, so pages stay consistent while the branch moves on. Subjects are cut at 2,000 and bodies at 64 KiB characters. |
| `GET /api/repos/:owner/:repo/commits/:sha?path=&w=1` | `CommitDetail` (`:sha`: SHA, abbreviation, branch or tag); diff against the first parent; `branches`: those containing it (default branch first, at most 50, bounded time); `path`: just that file with relaxed limits, following a rename from either side; `w=1`: ignore whitespace. |
| `GET /api/repos/:owner/:repo/compare?base=&head=&headRepo=&path=&w=1` | `CompareResult` (`base` and `head` default to the default branch): commits `base..head` oldest first (the newest 250), `diff` from the merge base to `head` (like `git diff base...head`). `headRepo` (`owner/name`, readable, in the same fork network: 404 when unreadable, 400 when outside) compares against a branch, tag or commit of a fork: it is fetched with `fetchFromRepo` into a throwaway repository that borrows this one's objects, so neither refs nor objects of the fork reach this repository, and nothing is left behind. `path`: the same answer, but `diff` holds just that file, with relaxed limits, following renames (the diff viewer's "Load diff" for files left without a patch), like `GET /commits/:sha?path=`. `w=1`: ignore whitespace. |
| `GET /api/repos/:owner/:repo/blame?ref=&path=` | `BlameResponse` (`git blame --porcelain`; consecutive lines of one commit form one range; the names and emails the commits carry, `.mailmap` is ignored). Only text files up to 1 MiB: 400 with `details.reason` `binary`, `too_large` or `not_a_file`. |
| `GET /api/repos/:owner/:repo/archive?ref=&format=zip\|tar.gz` | `git archive` stream (default `zip`; `tgz` is an alias), files under `<repo>-<ref>/` (`/` in refs becomes `-`, commits use 12 SHA characters), `Content-Disposition: attachment; filename="<repo>-<ref>.<ext>"`. The process is killed when the client goes away or takes nothing for 5 minutes; at most 4 run at once (429 beyond). A failed archive fails the download instead of looking complete. HEAD answers with the headers only. |
| `GET /api/repos/:owner/:repo/search?q=&ref=&path=&limit=` | `CodeSearchResult`: `git grep` fixed-string, case-insensitive, binary files skipped, on `ref` (default branch) restricted to `path`; `q` is 1–200 characters without line breaks (400); at most 200 hits (default 50), 50 per file, 8 MiB of output, 6 s; `truncated` when cut short; previews are trimmed and cut to a window around the match. |
| `GET /api/search/code?q=&limit=` | `CodeSearchResult` across the repositories the caller can read (anonymous callers: public ones), default branches only, most recently pushed first, at most 40 repositories and 12 s; `truncated` when cut short. |
| `POST /api/repos/:owner/:repo/commits` | write; `CommitFilesRequest` → 201 `CommitFilesResponse`: one commit on `branch`, created from `startFrom` (default: the default branch) when it does not exist; in an empty repository the first commit is a root commit and a first branch that is not the default branch becomes the default branch. Author and committer are the caller (name + email, or `<handle>@users.noreply.<host of BASE_URL>`); nothing the caller sends can change that. Actions are checked against the commit being built on: `create` (409 `exists`), `update` (409 `missing`; keeps the executable bit unless `executable` is given), `upsert`, `delete` (a file), `move` (`previousPath` → `path`; content and mode, symlinks included, are kept); 409 also for directories (`directory`), submodules (`submodule`) and a file where a directory is needed (`blocked`), each with `details: { path, reason }`. Paths: through `cleanPath`, each at most once per commit (400), no `.git` segment in any spelling (case, trailing dots/spaces, NTFS `git~1` and streams, HFS+ ignorable characters), no backslashes (400). `encoding: "base64"` for binary content; bytes are stored as sent (no line-ending conversion or filters). 400 for an empty commit (`details.reason: "empty"`), a blank message, NUL bytes, bad base64. `refUpdateProblem` as a push → 412 (protected branches); 409 on `expectedHeadSha` mismatch (`details.head`) or a concurrent update (compare-and-swap, nothing is lost). Marks the repository pushed and emits `push` (source `api`); audited (`repo.commit`). Total body limited by `MAX_API_BODY_BYTES` (413). |

Everything that reads or searches is bounded (`server/browse/limits.ts`), and expensive computations (blame, tree-commits, commit
diffs, comparisons) run at most 8 at a time (a few wait, the rest get 429).

**Audit** (`auditRepo` in `server/browse/common.ts` → `audit(c, …)`): every ref change made through these routes is one entry,
written after the change succeeded and never for a refused request: `repo.branch.create` (`branch`, `sha`, `from` as given),
`repo.branch.delete` (`branch`, `sha` it pointed to), `repo.tag.create` (`tag`, `sha` of the ref's object, `commit`, `annotated`),
`repo.tag.delete` (`tag`, `sha`), `repo.commit` (`branch`, `sha` of the new commit, `parent` it was built on or null, `created`,
`files` = number of actions, `actions` = count per kind, `defaultBranch` when the first commit of an empty repository made its
branch the default). Same shape as the repository module's entries: target `{ type: "repo", id }`, `details.fullName` first;
`audit()` adds the person, the client address and `details.oauthClientId` when an MCP client made the request with its OAuth
token (the MCP tools call these routes). Never file contents, paths or commit messages. Pushes are audited by the git module
(`repo.push.force`, `repo.ref.delete`).

## Commit statuses (browse)

Results that CI/CD tools report on commits, GitHub-style: each report names a `context` (what reported, such as
`ci/build` or `cd/review-app`) and a `state`. One row per report (`commit_statuses`, `server/statuses-core.ts`,
routes in `server/browse/statuses.ts`); the newest report (highest `seq`) of a (repository, commit, context) is that
context's **current** status, the older ones are its history. Statuses belong to the repository they were reported to (a
fork's are its own, even for the same commit) and are deleted with it. DTOs: `CommitStatus`, `CombinedStatus`,
`CreateCommitStatusRequest` (`shared/types/statuses.ts`); limits, validation and the combined state: `shared/statuses.ts`.

| Route | Who | Notes |
| --- | --- | --- |
| `POST /api/repos/:owner/:repo/statuses/:sha` | write, write scope | `CreateCommitStatusRequest` → 201 `CommitStatus` (`creator` is the caller). `:sha` is the full 40-character SHA (either case; 400 otherwise) of a commit of this repository (404 `Commit not found`, also for trees, blobs and tag objects). Strict body (unknown fields 400): `state` `pending\|running\|success\|failure\|error\|cancelled`; `context` 1–100 characters and `description` at most 300, both trimmed, on one line, without control, bidi or invisible formatting characters; `targetUrl` an absolute http or https URL of at most 2000 characters, without whitespace or credentials. Empty or null `description` and `targetUrl` mean none. A commit collects at most 1000 statuses (its history included) and 100 contexts per repository: 409 with `details: { reason: "too_many_statuses" \| "too_many_contexts", limit }`. Archived repositories: 403. Audited as `repo.status.create` (`fullName`, `sha`, `context`, `state`; never the description or the URL); emits `commit.status` (`server/events.ts`; no subscriber yet). |
| `GET /api/repos/:owner/:repo/commits/:ref/statuses?history=1&cursor=&limit=` | read | `Page<CommitStatus>`. Without `history`: the current status of each context, the most recently updated first; with `history=1`: every status, newest first. `:ref` as for `GET …/commits/:sha` (SHA, abbreviation, branch, tag, full ref; `HEAD` is the default branch; slashes URL-encoded); unknown: 404 `Ref not found` (`details.empty` in empty repositories). Keyset pages (`limit` 1–100, default 30); the cursor pins the commit, so a branch moving on between pages does not mix commits, and belongs to its mode (400 with the other). |
| `GET /api/repos/:owner/:repo/commits/:ref/status` | read | `CombinedStatus` `{ sha, state, totalCount, statuses }`: `statuses` are the current ones (as above, at most 100), `totalCount` their number, `state` the combined state: `failure` when any is failure, error or cancelled, else `pending` when any is pending or running, else `success` when there is at least one, else `none`. |
| `GET /api/repos/:owner/:repo/statuses?shas=<sha>,<sha>…` | read | `CombinedStatus[]` of 1–100 full SHAs (400 otherwise), in the order given, each once: the web app's commit and branch lists. Only the database is asked: a SHA that is no commit of this repository has state `none`. |

Merge and pull requests show the combined state of their head commit (`headStatus`), and branch protection can require
contexts to succeed before merging (`requiredStatusChecks`, see the changes module): both use the statuses of the
**target** repository, which holds the head as `refs/merge-requests/<n>/head` or `refs/pull/<n>/head`. Statuses reported
to a fork never count, so the author of a pull request cannot satisfy required checks from their fork. Everyone with write
access can report any context: required checks guard against merging untested commits, not against people with write
access.

## Git smart HTTP (git)

`GET /:owner/:repo[.git]/info/refs?service=git-upload-pack|git-receive-pack`, `POST /:owner/:repo[.git]/git-upload-pack`,
`POST /:owner/:repo[.git]/git-receive-pack` (shape: `server/git/paths.ts`; routed by `server/index.ts`, handled by
`server/git/http.ts`). No dumb HTTP protocol: `info/refs` without a known `service` is 403.

- Spawns `git upload-pack|receive-pack --stateless-rpc [--advertise-refs]` through `spawnGitService` (below), streaming
  bodies both ways with back-pressure; `Content-Encoding: gzip` request bodies are inflated; `Git-Protocol` →
  `GIT_PROTOCOL` (only values of git's own shape are passed on); responses `application/x-git-<service>-advertisement|result`,
  `Cache-Control: no-cache`. The advertisement starts with the `# service=…` pkt-line and a flush, except for
  `upload-pack` with protocol v2. Requests must be `application/x-git-<service>-request` (415), gzip or identity encoded.
- Access (`authorizeGitService`): fetch needs read and the `read` token scope (anonymous for public repositories);
  push needs write (a deploy key that is not read-only), the `write` token scope and a repository that is not
  archived. Anonymous callers who cannot read (or who push): 401 with `WWW-Authenticate: Basic realm="git-mcp"` so git
  asks for credentials, also for repositories that do not exist; authenticated callers who cannot read, or whose
  repository does not exist: 404 `Repository not found`; who can read but not push (read role, missing scope,
  archived): 403 with a message git shows as `remote: …`. Session cookies are ignored here. Every error on these paths
  is `text/plain` (also the middleware's 401 for invalid credentials, see `errorResponse` in `server/http.ts`), because
  git shows only plain-text bodies, and only for GET (the advertisement), so refusals happen there, before any upload.
  A request that is allowed but finds no process slot gets 503 (next bullet), after these checks: whoever may not
  read a repository never hears about load.
- Concurrency limits (`server/git/limits.ts`; `GIT_MAX_CONCURRENCY`, default 32, 1..1000, and
  `GIT_MAX_CONCURRENCY_PER_CLIENT`, default 8, in `server/config.ts`): every git transport process (upload-pack,
  receive-pack, upload-archive, advertisements included, HTTP and SSH together; not the hook callbacks, not the server's
  own git calls) takes a slot in `spawnGitService` until the process exits, taken before anything else is allocated.
  Refused immediately, never queued: HTTP 503 with `Retry-After: 5` and a plain-text message (git shows it as
  `remote: …` for the GET of a clone or push; for a POST it only says `RPC failed; HTTP 503`), SSH: the message on
  stderr and exit status 1 (the SSH module prints `authorizeGitService`'s refusal). Three limits, checked in this order:
  the client's own (`client`: a signed-in user or a deploy key, so tokens and keys of one person share it; anonymous
  requests per remote address, IPv6 by /64, the address from `clientIp`, so `TRUST_PROXY` matters), the server's
  (`server`), and what anonymous requests may use together, three quarters of the slots rounded down but never all of
  them (from 2 slots up at least one stays for signed-in users; `anonymous`). Refusals are
  logged with `console.warn` as `git: refused <service> over <transport> of repository <id> with 503: <numbers and the
  setting>`, once per kind every 10 s with the number of refusals in between. `authorizeGitService` answers
  `{ ok: false, status: 503, message, retryAfter }` (after the access checks, so callers that authorize right before
  spawning, as HTTP and SSH do, get the refusal there); `spawnGitService` throws `GitBusyError` (`scope`,
  `retryAfterSeconds`, a client-safe `message`) when something slipped in between.
- Request limits (`limits` in `server/git/http.ts`): upload-pack requests at most 64 MiB (counted after inflating);
  receive-pack requests `maxPushBytes + 4 MiB` (the pack itself is limited by git: `receive.maxInputSize` from
  `maxPushBytes`, which users see as `remote: fatal: pack exceeds maximum allowed size`). 413 when a body exceeds
  its limit (announced size, or counted as it streams), 400 for bodies that are not valid gzip or protocol data.
- Client disconnects: fetches are stopped. A push is not torn down: git's input is closed (an incomplete push fails by
  itself and changes nothing) and a push that was received completely finishes its ref updates and post-receive
  processing, so refs, database and merge requests stay consistent; it is killed only after a 10 minute grace period.
- Pushes: hooks via `-c core.hooksPath=<DATA_DIR/hooks>` (the hooks inside a repository never run). The hook scripts
  start `server/git/hook.ts` with the server's own `bun`; it sends the ref updates, the quarantine environment and a
  per-push context token (`GITMCP_PUSH_TOKEN`, random per push) to the server over the Unix socket
  `DATA_DIR/run/hooks.sock` (a short path under the temp directory when the data directory's path is too long for a
  socket address; mode 0600). Hooks and socket start lazily on the first push (also in tests; `gitModule.start` does it
  at startup). The hook fails closed: anything that goes wrong rejects the push.
  - pre-receive: the principal is re-read (a user disabled meanwhile or a deleted/read-only deploy key loses access
    at once), `forced` is computed with `merge-base --is-ancestor` inside the quarantine for branch updates (the
    quarantine directory is validated to be the repository's own), `refUpdateProblem` evaluates every update and the
    whole push is rejected with the first problem (`remote: git-mcp: <problem>`). While the server shuts down new
    pushes are refused here (`The server is shutting down; try again in a moment`).
  - post-receive: `markPushed`; on the first push into a repository whose default branch does not exist the pushed
    branch becomes the default (the configured default if pushed, else the first of main, master, trunk, develop that
    was pushed, else the first pushed branch; `symbolic-ref HEAD` and the row); then `push` is emitted (`source: "push"`,
    `actorId` null for deploy keys). git's own exit waits for this, so a client's `git push` returns after it.
  - Audit (post-receive, once per push and action, never per ref; `recordAudit`, `target` = the repository): `repo.push.force`
    for branches that did not fast-forward (pre-receive's `forced`, remembered in the push context) and moved tags,
    `repo.ref.delete` for deleted branches and tags; a push can leave one entry of each. `details`: `fullName`,
    `transport`, `actor` (`{ kind: "user", id, handle }` or `{ kind: "deploy_key", id, title? }`; `actor_id` is null for
    deploy keys), `credential` (`{ kind: "token" | "ssh_key", id }` when the transport passed `tokenId` / `sshKeyId` in
    the `GitServiceRequest`; HTTP passes the token, SSH the user's key, a deploy key has none), `refs` (`{ ref, oldSha, newSha, type: "branch" | "tag" }`, at most 50,
    then `total` and `truncated: true`); `ip` is the client address. Fast-forwards, new refs and refused pushes are not
    recorded; a failing audit write is logged and never fails the push.
  - Stopping the module (`stopGitRuntime`) lets pushes in progress finish (up to 30 s) before the socket closes.
- `refs/merge-requests/*` and `refs/pull/*` are advertised and can be fetched (`git fetch origin refs/pull/7/head`),
  never pushed (`refUpdateProblem`).
- The same service runner serves SSH (`server/git/service.ts`, used by `server/ssh/exec.ts`):
  `authorizeGitService(ctx, { repo, principal, service, transport, gitProtocol?, remoteAddress?, tokenId?, sshKeyId? })` and
  `spawnGitService(ctx, request, { statelessRpc, advertiseRefs? })` → `{ proc, done, kill }`; `done` resolves with git's
  exit code after post-receive processing; `kill()` is what to call when the client goes away (semantics above).
  Git can end while the client is still sending (a refused push): writes to `proc.stdin` then fail with EPIPE, as a
  thrown error or a rejected promise from `write()`/`flush()`/`end()`. Await each of them inside try/catch (see
  `pumpBody` in `server/git/http.ts`): a rejection nobody handles ends the whole Bun process.

## SSH (ssh)

**Server** (`server/ssh/`: `server.ts` the listener and connections, `exec.ts` commands, `identity.ts` who a key is,
`keys.ts` key parsing and tables, `routes.ts` the API, `host-keys.ts`):

- `ssh2` on `config.ssh.listenHost:listenPort`, started by `sshModule.start(ctx)` (fails loudly when it cannot listen or
  the host keys are unusable; a no-op when SSH is disabled). `sshListenPort(ctx)` returns the bound port (tests use port
  0 with `SSH_HOST=127.0.0.1`; `startSshServer(ctx, options)` takes limits). Identification string `SSH-2.0-git-mcp`.
- **Host keys**: an Ed25519 and a 3072-bit RSA key, generated once into `config.ssh.hostKeyDir` (a 0700 directory;
  `ssh_host_ed25519_key`, `ssh_host_rsa_key` and `.pub` files, mode 0600, OpenSSH format) and never replaced.
  `hostKeyFingerprints(ctx)` (`server/ssh/host-keys.ts`, cached, synchronous, never throws, `[]` when SSH is disabled)
  returns `["SHA256:… (ED25519)", "SHA256:… (RSA)"]`: OpenSSH's SHA-256 fingerprint of the key blob (base64, no padding)
  and the key type as OpenSSH labels it, for `PublicConfig.ssh.hostKeyFingerprints`. `hostKeyInfo(ctx)` returns
  `HostKeyInfo[]` (also the public key in known_hosts form).
- **Authentication**: public key only (none, password, keyboard-interactive and host-based are refused). The key is
  found by fingerprint in `ssh_keys` (its user must be `active`) or `deploy_keys`, the key data must equal the stored
  key and the signature must verify. RSA keys must sign with SHA-2 (`rsa-sha2-256`/`-512`); SHA-1 `ssh-rsa` signatures
  are refused. Any user name. `last_used_at` is written at most once a minute per key.
- **Commands**: `git-upload-pack`, `git-receive-pack`, `git-upload-archive` (also spelled `git upload-pack`…) with
  `'<owner>/<repo>[.git]'` or `'/<owner>/<repo>[.git]'`, quotes optional; anything else is refused (stderr
  `Unsupported command. …` or `Invalid repository path. …`, exit 1). The repository is found with `findRepo`, access
  decided by `authorizeGitService` and run by `spawnGitService` (`transport: "ssh"`, `statelessRpc: false`); a denial prints
  its message on stderr and exits 1, 404 always as `Repository not found.` (unknown, unreadable, or outside a deploy
  key's repository). The channel is piped to git with back-pressure in both directions, git's stderr to the channel's
  stderr (the server's directories are replaced by `<owner>/<repo>.git`), the exit status is git's, `kill()` runs when the
  client goes away. `env GIT_PROTOCOL` is passed on (git validates it); other `env` requests are ignored.
- **The principal is rebuilt from the database before every command** (`currentPrincipal`): a removed key, a disabled
  user, a demoted administrator or a deploy key made read-only applies to connections that are already open
  (`Permission denied: this SSH key can no longer be used.`).
- **Shell**: prints `Hi <handle>! You've successfully authenticated, but git-mcp does not provide shell access.` (for a
  deploy key `<owner>/<repo>` instead of the handle) on stderr and exits 1. Refused: pty, subsystems (sftp), TCP and
  Unix-socket forwarding, X11, agent forwarding.
- **Limits** (`SshServerOptions`): 30 s to sign in; 10 failed attempts per connection (`none` is free); 10 minutes
  without traffic on an authenticated connection; 200 connections, 50 that have not signed in, 20 of those per address;
  10 sessions per connection; 5 s of grace for running commands on shutdown. Log lines (`ssh: …`) name the user, the
  address and the command, never keys.

**API**. Lists are plain arrays. Creating needs the `write` scope and is refused for tokens issued to OAuth (MCP)
clients (403), so an agent cannot give itself a credential that outlives its grant; listing needs `read`.

| Route | Who | Notes |
| --- | --- | --- |
| `GET /api/me/ssh-keys` | signed in | `SshKey[]`, newest first |
| `POST /api/me/ssh-keys` | signed in, write (not OAuth tokens) | `AddSshKeyRequest` → 201 `SshKey`. Accepts Ed25519, ECDSA (P-256/384/521) and RSA 2048–16384 bits in authorized_keys format (stored as `type base64`, the comment becomes the default title, else the type); 400 with a reason for private keys (never echoed), DSA, `sk-` keys, certificates, options, malformed or weak keys; 409 when the fingerprint is registered anywhere (any user, any deploy key) and at 100 keys per user. Audited as `ssh_key.add` (fingerprint, never the key). |
| `DELETE /api/me/ssh-keys/:id` | owner, write | 204 (404 for other people's keys); audited as `ssh_key.remove`. |
| `GET /api/repos/:owner/:repo/deploy-keys` | repository admin | `DeployKey[]` (`readOnly`, `createdBy`) |
| `POST /api/repos/:owner/:repo/deploy-keys` | repository admin, write (not OAuth tokens) | `AddDeployKeyRequest` (`readOnly` defaults to true) → 201 `DeployKey`; same key rules, 409 also at 100 keys per repository; 403 on archived repositories. Audited as `deploy_key.add`. |
| `DELETE /api/repos/:owner/:repo/deploy-keys/:id` | repository admin | 204 (also when archived); audited as `deploy_key.remove`. |
| `GET /api/admin/users/:id/ssh-keys` | administrator | `SshKey[]`; `DELETE /api/admin/ssh-keys/:id` → 204, audited with `byAdmin` and `ownerId`. |

## Merge requests and pull requests (changes)

The kind follows from the source: no `sourceRepo` (or the target itself) → **merge request**, a fork → **pull request**.
One number sequence per target repository (`repositories.next_change_number`). The head lives in the target repository
as `refs/merge-requests/<n>/head` / `refs/pull/<n>/head` (server-managed: the push rules refuse them; kept after merging
or closing). Checks run in this order: token scope (403), repository unreadable (404), anonymous mutation (401), role
(403), archived (403). Unreadable repositories — also the source of a pull request — are 404.

| Route | Who | Notes |
| --- | --- | --- |
| `GET /api/repos/:owner/:repo/changes?kind=&state=open\|closed\|merged\|all&author=&q=&sourceBranch=&number=&sort=created\|updated&cursor=&limit=` | read | `Page<ChangeRequestSummary>`, newest (highest number) first; `sort=updated`: the most recently updated first (`updated_at DESC`, ties: highest number first; see the notes below the table). `state` defaults to `open`; `author` is a handle or user ID; `q` matches title and description, and `n`, `!n`, `#n` also match the number; `sourceBranch` is an exact source branch name (case-sensitive, of this repository or of a fork: combine with `kind`), so a tool finds the open change of a branch in one call. `number` (`number=12,15,40`, also repeated: `number=12&number=15`) narrows the list to those numbers: 1–100 positive numbers separated by commas, spaces around them ignored, duplicates counted once; anything else is 400 `invalid_request` (an empty list or item, `0`, negative numbers, non-digits, more than 100). It combines with every other filter, `state` included, which still defaults to `open`: pass `state=all` to get the changes whatever their state. Numbers that do not exist, or that the other filters exclude, are simply absent from `items`. Keyset pages (`limit` 1–100, default 30); the cursor belongs to its sort (400 `Invalid cursor` with the other). `sourceRepo` is null when the fork was deleted **or the caller cannot read it**. `headStatus` is the combined state of the head commit's statuses (see Commit statuses). |
| `POST /api/repos/:owner/:repo/changes` | see notes | `CreateChangeRequest` → 201 `ChangeRequest`. No `sourceRepo`: a **merge request**, needs write on this repository (403 otherwise). With `sourceRepo` (`owner/name`): a **pull request**, needs read on this repository and on the source (404 when unreadable or missing), which must be in the same fork network (root of `fork_of_id` chain; else 400). Branch names are validated and both branches must exist and differ (merge requests); 400 when the source has no commits the target lacks or the histories are unrelated; 409 (`details: { number, kind }`) when an open change with the same source repository, source branch and target branch exists. The head ref is written before the row (no row without a ref). |
| `GET /api/repos/:owner/:repo/changes/:number` | read | `ChangeRequest`. Mergeability is computed on demand (`git merge-tree --write-tree`), cached by (target SHA, head SHA) in `change_mergeability`. A stale head (the source branch moved without a push event reaching us) is repaired first. |
| `PATCH /api/repos/:owner/:repo/changes/:number` | title, body, targetBranch, draft: author or maintain; state: author or write | `UpdateChangeRequest` → `ChangeRequest`; events `title_changed`, `target_changed`, `draft`/`ready`, `closed`/`reopened`. Merged: only title and body (409 otherwise). Closed: no target or draft change (409). Reopening picks the source branch up as it is, and is a 409 when another open change has the same source and target. |
| `GET /api/repos/:owner/:repo/changes/:number/commits` | read | `Commit[]` oldest first (at most 500), commits the target lacks (merged: as merged), authors linked to accounts by email. |
| `GET /api/repos/:owner/:repo/changes/:number/diff?path=&w=1` | read | `DiffResult` merge base → head (merged: as it was merged); `path` gives just that file, following renames, with relaxed limits (404 when not part of the change). |
| `GET /api/repos/:owner/:repo/changes/:number/timeline` | read | `TimelineItem[]` oldest first: standalone comments with their replies, reviews with their inline comments (and replies to those), events. |
| `GET /api/repos/:owner/:repo/changes/:number/comments?path=` | read | `ChangeComment[]`: the inline comments (`position` set) of the change, optionally of one file, **with their replies** (replies have `position: null` and `inReplyToId`), oldest first. `position.outdated` and `position.line` follow the current head: a line that merely moved keeps its comment (with the new line number); one the new commits changed or removed, or whose file left the diff, is `outdated` (keeps its original line and `diffHunk`). |
| `POST /api/repos/:owner/:repo/changes/:number/comments` | signed in, read, write scope | `CreateCommentRequest` → 201 `ChangeComment`. A reply (`inReplyToId`) always points at the first comment of its thread and has no position of its own (400). Inline positions must lie on the diff (400: file not in the diff, line not in a hunk on that side); `commitSha`, when given, must be the current head (409, `details.headSha`); `diffHunk` (header + up to 3 lines + the commented line) is captured. |
| `PATCH /api/repos/:owner/:repo/changes/:number/comments/:id` | body: the author; `resolved`: the change author, the author of the comment or of its thread, or write | `{ body?, resolved? }` → `ChangeComment`. `resolved` belongs to the thread (stored on its first comment) and shows on every comment of it. |
| `DELETE /api/repos/:owner/:repo/changes/:number/comments/:id` | the author or maintain | 204; deleting the first comment of a thread deletes its replies. Audited when it is somebody else's. |
| `POST /api/repos/:owner/:repo/changes/:number/reviews` | signed in, read, write scope; not the author for approve/request changes (403) | `SubmitReviewRequest` → 201 `ChangeReview`; its inline comments are validated first (400, nothing created) and created with it. Only open changes (409); `commitSha` must be the current head (409). A `commented` review needs a body or inline comments. A reviewer's latest approved/changes_requested review decides; approvals count when the reviewer currently has write or higher and is not the author; `dismissed` approvals do not. |
| `POST /api/repos/:owner/:repo/changes/:number/merge` | merge role of the target's protection (never below write), write scope | `MergeChangeRequest` (the body may be omitted) → `ChangeRequest`. 403 below the merge role or archived; 409 when not open, when `expectedHeadSha` differs from the head (after catching up with the source branch), or when the target moved while merging (compare-and-swap); 412 with `details: { blockers, methods }` when blocked (draft, approvals, required status checks, conflicts, method not enabled or not possible, source or target missing, nothing to merge). `refUpdateProblem(…, { viaMerge: true })` on the target branch. Author of merge/squash commits: the merger; rebase keeps original authors (committer: the merger). Records `merged` (`data: { method, mergeCommitSha, sourceBranchDeleted? }`) and emits `push` (source `merge`). `deleteSourceBranch` (merge requests only) is best effort: skipped for the default branch, protected branches (`refUpdateProblem`) and branches other open merge requests use as their source; merge requests stacked on a deleted branch are retargeted to the merge target (`target_changed`). |

**Polling the list** (integrations such as Threadline's git-mcp plugin). `updated_at` (`updatedAt`) moves forward with
everything that happens to a change: opening it, its state (merged through the API or by a push to the target branch,
closed, reopened), draft flag, title, description, target branch (also when a merge retargets the merge requests
stacked on it), head (pushes to the source branch, a deleted source), comments and reviews. Every statement that changes
one of these columns sets `updated_at` with it (comments, reviews and a deleted source touch it when they are stored),
and merging sets `merged_at` and `updated_at` to the same time (closing likewise `closed_at`), so
**`merged_at <= updated_at` always holds** for merged changes. That is what makes stopping early safe: a poller that
pages `state=merged&sort=updated` can stop at the first change whose `updatedAt` is not newer than the newest
`updatedAt` its previous poll saw (or than a server time taken before that poll; never the poller's own clock), because
everything merged since was updated since and comes earlier in that order. A change updated while somebody pages moves
ahead of their cursor: later pages skip it and the next poll finds it. To refresh the state of known changes,
`number=…&state=all` returns up to 100 summaries in one request instead of a `GET …/changes/:number` each (which
computes mergeability and diff statistics). `sort=updated` reads the index
`change_requests_updated (repo_id, updated_at, number)` (migration `changes:002-list-by-update`) and `number` looks the
changes up by number, so no page sorts a whole repository.

`ChangeRequest.permissions` (for the caller): `merge` = signed in, writable, open, level ≥ max(merge role, write); `edit` = author
or maintain; `close` = not merged, author or write; `comment` = signed in and read; `review` = comment and open;
`pushToSource` = write on the repository that holds the source branch. `mergeability.blockers` lists in plain language
what stops *this caller* from merging now (empty when nothing does); `methods` the enabled merge methods that work now
(fast-forward only when the target is an ancestor of the head, rebase only when every commit replays cleanly, at most
100 commits; merge/squash only without conflicts). `reviewers.approved` lists the approvals that count, so its length is
`approvals`. `headStatus` (summaries and details) is the combined state of the commit statuses reported on `headSha` in
the target repository (`combinedStates` in `server/statuses-core.ts`); statuses reported to a fork never count.
`protection.requiredStatusChecks` lists the contexts the target branch's rule requires: while the change is open and the
current status of one of them on the head commit is not `success` (missing, pending, running, failure, error, cancelled),
`mergeability.blockers` carries one blocker (kind `checks`, e.g. `main requires the status checks "ci/build",
"deploy" to succeed on the head commit; "ci/build" failed, "deploy" has not reported.`) and merging is 412. New commits
start without statuses, so they need the checks again. Audit actions: `change.create`, `change.close`, `change.reopen`,
`change.review`, `change.merge`, `change.comment.delete` (somebody else's comment).

Push synchronization (subscribes to `push` and `repo.deleting`; everything under a per-target-repository lock, handlers
are idempotent): open changes whose source branch moved get a new head (pull requests: `fetchFromRepo` into
`refs/pull/<n>/head`; merge requests: `update-ref refs/merge-requests/<n>/head`), a recomputed `base_sha`, a `pushed`
event `{ before, after, commits, forced }`, and stale approvals dismissed (`review_dismissed`) when the protection of the
target branch says so; a deleted source branch adds `source_deleted` (once; the change stays open, mergeability
`source_missing`); when a push to the target branch makes the head reachable from it, the change becomes merged (merged
by the pusher, `merge_commit_sha` = the new target tip, `merge_method` null). `repo.deleting` for a fork adds
`source_deleted` to its open pull requests (the `source_repo_id` foreign key then clears and the head ref stays); a
deleted target removes its changes (cascade). Closed and merged changes are not synchronized.

## MCP and OAuth (mcp)

OAuth 2.1 for MCP clients (ported from file-mcp): `GET /.well-known/oauth-authorization-server`,
`GET /.well-known/oauth-protected-resource[/mcp]`, `POST /oauth/register` (dynamic client registration, public
clients), `GET /oauth/authorize` (anonymous → `/login?returnTo=…`, then the consent page `/oauth/consent?request=<id>`),
`GET /api/oauth/requests/:id` (`OAuthRequestInfo`), `POST /oauth/authorize/decision` (`OAuthDecisionRequest` →
`OAuthDecisionResponse`), `POST /oauth/token` (authorization_code with PKCE S256, refresh_token rotating),
`POST /oauth/revoke`, `GET /api/me/apps` (`AuthorizedAppsResponse`), `DELETE /api/me/apps/:clientId`. Scopes `read`,
`write` (never `admin`). Authorization codes are `gmc_…`, access tokens `gmo_…` (1 hour, `api_tokens` rows with source
`oauth`), refresh tokens `gmr_…` (rotating, 30 days since last use, 180 days since consent). A retired refresh token may
be presented again for 30 seconds after its rotation (at most 4 tokens per refresh token) and then gets tokens of its own
(`oauth.refresh_replay` in the audit log): clients that refresh from several requests at once would otherwise lose their
grant. After that grace period, presenting a retired token revokes the family (`oauth.refresh_reuse`). Everything else is
as in file-mcp (the tests in `server/mcp/oauth.test.ts` and `sdk.test.ts`, the latter with the official SDK client).

`POST /mcp`: stateless Streamable HTTP MCP endpoint (`GET`/`DELETE` answer 405), Bearer tokens only (OAuth or personal;
a session cookie never authenticates it; anonymous callers get 401 with `WWW-Authenticate: Bearer
resource_metadata="…"`). Tools call the REST API in-process with the caller's own token (`server/mcp/rest.ts`), so access
is exactly the API's. `tools/list` shows the read tools to every connection and the write tools only to tokens with the
`write` scope. Repositories are addressed as `owner/name` (also a link to the repository or one of its pages).

| Tool | Scope | REST routes it calls |
| --- | --- | --- |
| `whoami` | read | `GET /api/me` |
| `list_repositories` | read | `GET /api/repos`, `GET /api/namespaces/:path/repos` |
| `get_repository` | read | `GET /api/repos/:o/:r` |
| `list_groups`, `get_group` | read | `GET /api/groups`, `GET /api/groups/:idOrSlug` |
| `list_branches`, `list_tags` | read | `GET …/branches`, `GET …/tags` |
| `list_directory` | read | `GET …/tree` (several times for `depth` > 1) |
| `read_file` | read | `GET …/blob`; `GET …/raw` for images, files over the blob limit (first 4 MiB) and text that is not UTF-8 |
| `search_code` | read | `GET …/search`, `GET /api/search/code` |
| `list_commits`, `get_commit` | read | `GET …/commits`, `GET …/commits/:sha` |
| `get_commit_statuses` | read | `GET …/commits/:ref/status`; with `history`, `GET …/commits/:ref/statuses?history=1` |
| `blame` | read | `GET …/blame` |
| `compare` | read | `GET …/compare` |
| `list_changes`, `get_change`, `get_change_diff` | read | `GET …/changes`, `GET …/changes/:n` + `/commits` + `/timeline` (+ `GET …/commits/:headSha/status` when the head has statuses or the target branch requires checks), `GET …/changes/:n` + `/diff` |
| `fork_repository` | write | `POST …/forks` (on a name conflict also `GET /api/me`, `GET …/forks` for the hint) |
| `create_branch` | write | `POST …/branches` |
| `commit_files` | write | `POST …/commits`; the extra action `replace` (oldText → newText) reads the file with `GET …/blob` at the branch head (or `startFrom`) and sends an `update` pinned with `expectedHeadSha`; afterwards `GET /api/repos/:o/:r` for the next-step hint |
| `create_change` | write | `POST …/changes` (merge request without `sourceRepo`, pull request with it) |
| `comment_on_change`, `review_change` | write | `POST …/changes/:n/comments`, `POST …/changes/:n/reviews` |
| `resolve_comment` | write | `PATCH …/changes/:n/comments/:id` |
| `update_change`, `merge_change` | write | `PATCH …/changes/:n`, `POST …/changes/:n/merge` |
| `set_commit_status` | write | `POST …/statuses/:sha`, then `GET …/commits/:sha/status` for the combined state |

Results are plain text for the model plus a small `structuredContent` (ids, SHAs, cursors; never the bulky content).
Everything other people wrote (file contents, names, messages, descriptions, titles, comments, status contexts and
descriptions) is placed inside
`<untrusted-content-<12 random hex>>` blocks; the server instructions and the tool descriptions say it is data. Lists carry
`cursor` hints. `read_file` numbers lines (2000 lines or about 50 KB per call, `startLine`/`endLine`), diffs are rendered as
unified patches (about 60 KB per result, with notes on how to fetch the rest), `get_change_diff` numbers the lines the way
inline comments need them. Commit SHAs for compare-and-swap fields (`expectedHeadSha`, `commitSha`) must be full 40-character
SHAs (the routes insist). Merge requests are written `!12` and pull requests `#12`, as in the web app. Tool errors are
`isError` results in the form `Error (<code>): <message> <hint>`; unreadable repositories are reported exactly like missing
ones.

## Web app routes (web)

`/setup`, `/login`, `/oauth/consent`, `/` (dashboard or explore), `/explore`, `/new`, `/groups/new`, `/settings/*`
(profile, SSH keys, tokens, authorized apps, invitations), `/admin/*`, `/connect` (git credentials, SSH, MCP),
`/:owner` (user or group page), `/:owner/:repo` (code), `/:owner/:repo/tree/<ref>/<path>`,
`/:owner/:repo/blob/<ref>/<path>`, `/:owner/:repo/commits/<ref>`, `/:owner/:repo/commit/:sha`,
`/:owner/:repo/branches`, `/:owner/:repo/tags`, `/:owner/:repo/compare/<base>...<head>`,
`/:owner/:repo/merge-requests[/:n]`, `/:owner/:repo/pulls[/:n]`, `/:owner/:repo/forks`, `/:owner/:repo/settings/*`.
Reserved namespaces (`shared/names.ts`) keep these from colliding.
