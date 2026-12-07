# git-mcp

Self-hosted Git service with role-based access control, built for people and AI agents.

- **Users, groups and namespaces:** every user and every group owns a namespace (`https://host/<namespace>/<repo>`). Groups have admins; group roles (read, write, maintain, admin) apply to all of a group's repositories.
- **Repositories:** private, internal (every signed-in user) or public (everyone). Invite people to private repositories, or share them with whole groups.
- **Git over HTTPS and SSH:** clone, fetch and push with personal access tokens or SSH keys; deploy keys for automation.
- **Merge requests and pull requests:** members open merge requests from branches; anyone who can read a repository (every signed-in user, for public ones) forks it and opens pull requests. Reviews, inline comments, approvals, branch protection, and merging by merge commit, squash, fast-forward or rebase.
- **Commit statuses:** CI/CD tools report build, test and deployment results on commits (a GitHub-style status API); branch protection can require them before merging.
- **MCP server:** AI agents browse the repositories their user can see, read code and history, and open, review and merge changes through `/mcp`, authorized with OAuth or personal tokens.
- **Administration:** the first account becomes the administrator, who configures OpenID Connect sign-in, users, groups and instance settings.
- **Delivered as a Helm chart** with a single container and one persistent volume.

**[`docs/`](docs/) is the public user manual**, published at **https://git-mcp.mintlify.site**: installing, operating, administering and using git-mcp. It is a [Mintlify](https://mintlify.com) site (`docs/docs.json`); pushes to `main` publish it, and `cd docs && npx mint dev` previews it locally. The Helm chart is published at https://git-mcp-charts.r5d.app.

For developers: [internal-docs/architecture.md](internal-docs/architecture.md) and [internal-docs/api.md](internal-docs/api.md). Development setup: [CONTRIBUTING.md](CONTRIBUTING.md).
