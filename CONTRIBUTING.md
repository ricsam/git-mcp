# Contributing

Read [internal-docs/architecture.md](internal-docs/architecture.md) (model, access rules, git) and
[internal-docs/api.md](internal-docs/api.md) (the HTTP, git, SSH and MCP contract) first.

## Workflow

- Bun 1.4.5 and git ≥ 2.40: `bun install --frozen-lockfile`, `bun test`, `bun run typecheck`, `bun run build`.
- Keep the API contract in `internal-docs/api.md` and the DTOs in `shared/types/` in sync with the implementation, and
  change consumers (web app, MCP tools) in the same change.
- **All repository access goes through `server/access.ts`.** Never return or list a repository without
  `assertRepoLevel`/`canRead` or `readableReposSql`. Unreadable repositories are 404.
- **All git invocations go through `server/git/exec.ts`** (`ctx.repos.git`). Validate refs with `shared/refs.ts`,
  resolve them to SHAs with `resolveRef`, clean paths with `cleanPath`, and keep user input out of option positions.
- Ref updates made by the server (commit API, branches, merges) use `refUpdateProblem` and compare-and-swap
  `updateRef`, and emit a `push` event.
- Tests live next to the code (`*.test.ts`) and use `testApp()` from `server/test-utils.ts`, which gives each test file
  its own temporary `DATA_DIR` and helpers for users, groups, repositories and commits.
- Never log tokens, passwords, cookies, private keys or the encryption key. Only hashes of tokens are stored.

## Local run

```sh
cp .env.example .env
bun run dev        # API, git over HTTP on http://127.0.0.1:3000, SSH on 127.0.0.1:2222
bun run dev:web    # web app on http://127.0.0.1:5173 (proxies /api, /mcp, /oauth and git URLs)
```

Or build and serve everything from one port: `bun run build && BASE_URL=http://127.0.0.1:3000 bun start`.
