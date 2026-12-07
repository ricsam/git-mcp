import type { Migration } from "./db";
import type { App, AppContext } from "./http";

/**
 * A server module owns a set of routes, migrations and background jobs. Modules are registered in server/app.ts:
 * auth (server/auth), repos (server/repos), browse (server/browse), git (server/git: smart HTTP and push hooks),
 * ssh (server/ssh), changes (server/changes: merge and pull requests) and mcp (server/mcp, with OAuth for MCP clients).
 */
export interface ServerModule {
  name: string;
  migrations?: Migration[];
  /** Registers routes and event subscriptions. Runs in tests too. */
  register(app: App, ctx: AppContext): void;
  /**
   * Starts background work (jobs, listeners such as the SSH server); returns a function that stops it.
   * Not called in tests unless a test asks for it.
   */
  start?(ctx: AppContext): (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
}
