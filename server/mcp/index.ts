import type { ServerModule } from "../module";
import { registerMcpEndpoint } from "./endpoint";
import { mcpMigrations } from "./migrations";
import { registerOAuth, startOAuthMaintenance } from "./oauth";

/**
 * MCP module: the Streamable HTTP MCP endpoint at /mcp and OAuth 2.1 authorization for MCP clients
 * (/.well-known metadata, /oauth/register, /oauth/authorize, /oauth/token, /oauth/revoke, /api/me/apps).
 * The contract is internal-docs/api.md (MCP and OAuth).
 */
export const mcpModule: ServerModule = {
  name: "mcp",
  migrations: mcpMigrations,
  register(app, ctx) {
    registerOAuth(app, ctx);
    registerMcpEndpoint(app, ctx);
  },
  start: startOAuthMaintenance,
};
