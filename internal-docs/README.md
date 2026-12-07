# Internal documentation

Documentation for the people who build, release and run git-mcp itself. It is **not** part of the public manual and is
never published.

| Audience | Where |
| --- | --- |
| People who install, operate, administer or use git-mcp | [`docs/`](../docs/): the public user manual, a Mintlify site (`docs/docs.json`) |
| Developers and maintainers | this folder, [`CONTRIBUTING.md`](../CONTRIBUTING.md) and module READMEs next to the code |

## Contents

| Document | What |
| --- | --- |
| [architecture.md](architecture.md) | Components, data model, access model, git transport and security design |
| [api.md](api.md) | The HTTP, git, SSH and MCP contract between the server modules, the web app and the MCP tools |

## What goes where

- **Public (`docs/`)**: anything an operator or user needs: installing and configuring the Helm chart, upgrades,
  backups, troubleshooting, administration, git and MCP guides, release notes. Write it for someone outside the
  project. Never mention internal infrastructure, accounts, credentials, secret names or internal hostnames other than
  the public chart repository and image.
- **Internal (`internal-docs/`)**: architecture, API contracts, and publishing and release mechanics.
