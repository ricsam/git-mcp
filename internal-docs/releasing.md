# Releasing

git-mcp ships two artifacts. Each has its own version.

| Artifact | Version source | Published by | Where |
| --- | --- | --- | --- |
| Container image | `package.json` `version`, git tag `vX.Y.Z` | `.github/workflows/ci.yml` (`publish-image`) | `ghcr.io/ricsam/git-mcp` (public) |
| Helm chart | `charts/git-mcp/Chart.yaml` `version` (and `appVersion`) | `.github/workflows/chart.yml` | https://git-mcp-charts.r5d.app (see [helm-publishing.md](helm-publishing.md)) |

git-mcp has no CLI of its own: people use `git` (HTTPS with personal access tokens, or SSH keys) and MCP clients.

## Public manual

The Mintlify GitHub connection publishes `docs/` from `main` to **https://git-mcp.mintlify.site** (also `git-mcp.mintlify.app`) on every push, live since 2026-11-18; there is no workflow of ours involved. Check the page you changed on the site after pushing. `internal-docs/` lives outside `docs/` and is never published. The chart README (from chart 0.1.1), the chart's `home` and the Helm landing page (`scripts/helm-repository.html`) link to the site.

## Container images

Every push to `main` that touches the application builds and pushes `main` and `sha-<short sha>`. Pushing a tag `vX.Y.Z` builds and pushes `X.Y.Z`, `X.Y` and `latest`. Builds carry provenance and an SBOM. The package is public: anything in the image (including the server source) is world-readable, so never bake secrets or data into it. The runtime image installs Alpine's `git` (merges need git ≥ 2.40; the server refuses to start with an older one).

## Helm chart

- Bump `version` for **any** change under `charts/`; publishing refuses a changed chart under an existing version.
- `appVersion` is the image tag the chart uses by default (`image.tag` empty). Only point it at an image tag that already exists.
- Keep the chart README (`helm show readme`) self-contained so operators can read it directly from the Helm repository.

## Release checklist

1. Update `package.json` `version`, the public [release notes](../docs/releases.mdx), and version numbers in the public manual's examples.
2. `bun install --frozen-lockfile && bun run typecheck && bun test && bun run build`.
3. Commit and push to `main`, wait for CI, then tag: `git tag -a vX.Y.Z -m "git-mcp X.Y.Z" && git push origin vX.Y.Z`. Wait until CI has pushed the `X.Y.Z` image.
4. Set `appVersion: "X.Y.Z"` and bump the chart `version` in `charts/git-mcp/Chart.yaml`, update the chart README and the [published versions](helm-publishing.md#published-versions) table, and push. The chart workflow publishes it; verify as described in [helm-publishing.md](helm-publishing.md#verification-after-a-publication).

Database migrations run automatically at startup and are forward-only. A release with a migration must say so in the release notes, together with the rule that a rollback means restoring the backup taken before the upgrade, never just the previous image.
