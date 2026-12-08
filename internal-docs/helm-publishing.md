# Helm publishing on Cloudflare R2

Public Helm repository: **https://git-mcp-charts.r5d.app** (landing page: `/index.html`). Operators install from it as described in the public manual ([installation](../docs/installation.mdx)); this page is about publishing it. It is served from a Cloudflare R2 bucket through a custom domain attached directly to the bucket (the `r2.dev` development URL is not used). Only chart archives, `index.yaml` and the landing page are published there. The container image `ghcr.io/ricsam/git-mcp` is public on GHCR.

## Consumers

```sh
helm repo add git-mcp https://git-mcp-charts.r5d.app
helm repo update
helm search repo git-mcp --versions
helm install git-mcp git-mcp/git-mcp --version 0.3.0 --namespace git-mcp --create-namespace -f values.yaml
```

## Publishing

`.github/workflows/chart.yml` runs on GitHub-hosted `ubuntu-24.04` on main-branch changes to `charts/**`, these scripts or the workflow (or manual dispatch). One publisher runs at a time and a publication is never cancelled halfway.

1. `scripts/publish-helm.sh` restores every published chart from the GitHub Releases tagged `helm-git-mcp-<version>`, which are the durable archive. When the chart version is new, it packages the chart and creates its release; when the version exists, a changed chart fails the run. **Bump `version` in `charts/git-mcp/Chart.yaml` for any chart change** (and `appVersion` with a new image).
2. `scripts/upload-helm-r2.py` uploads to R2 with AWS CLI v2. It never deletes objects, compares already published archives byte for byte, creates new ones with `If-None-Match: *`, verifies every archive's SHA-256 over public HTTPS, then publishes `index.html` and, last, `index.yaml`. Archives are cached as immutable and the indexes must revalidate. A failed run can be rerun: completed uploads are reconciled, not replaced.

Repository variables: `CLOUDFLARE_ACCOUNT_ID`, `R2_CHART_BUCKET` (`git-mcp-charts`), `R2_CHART_PUBLIC_URL` (`https://git-mcp-charts.r5d.app`). Repository secrets: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.

The credentials belong to a Cloudflare R2 API token scoped to Object Read & Write on the chart bucket only, so it cannot touch other buckets, DNS or account settings. Never put the values in Git, command arguments or logs. To rotate, create a new token scoped the same way, update the GitHub secrets, run the workflow, then revoke the old token.

## Verification after a publication

Check anonymous access to `index.yaml`, `helm repo update`, `helm pull git-mcp/git-mcp --version <version>`, and the SHA-256 of the pulled archive against `index.yaml` and the release asset. Publishing a chart never redeploys an instance.

## Published versions

| Chart | App | Date | Notes |
| --- | --- | --- | --- |
| 0.1.0 | 0.1.0 | 2026-11-17 | First release. |
| 0.1.1 | 0.1.0 | 2026-11-18 | The chart README links to the public manual and `home` is the manual. The generated Secret is computed once per render, so the pod's `checksum/secret` matches it from the install on (0.1.0 rendered it twice with different random values, and the first upgrade restarted the pod); upgrading from 0.1.0 restarts the pod once. |
| 0.1.2 | 0.1.1 | 2026-11-19 | Security update: runs application 0.1.1 (Bun 1.4.4: CVE-2026-111497 in the bundled brotli decoder, distrusted eMudhra intermediate CAs) by default. No template change. |
| 0.1.3 | 0.1.2 | 2026-11-23 | Security update: runs application 0.1.2 (Bun 1.4.5: BoringSSL, c-ares, llhttp, HTTP/3 and SQLite 3.54 updates) by default. No template change. |
| 0.2.0 | 0.2.0 | 2026-12-07 | Runs application 0.2.0 (commit statuses, required status checks) by default, which migrates the database (`core:002-commit-statuses`): back up before upgrading, a rollback is a restore. No template change. |
| 0.3.0 | 0.3.0 | 2026-12-08 | Runs application 0.3.0 (list options `sort=updated` and `number=` for integrations such as Threadline's git-mcp plugin) by default, which migrates the database (`changes:002-list-by-update`, an index): back up before upgrading, a rollback is a restore. No template change. |

Keep the public [release notes](../docs/releases.mdx) in step with this table.
