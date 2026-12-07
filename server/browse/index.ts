import { rm } from "node:fs/promises";
import type { ServerModule } from "../module";
import { registerArchiveRoutes } from "./archive";
import { registerCommitRoutes } from "./commit-api";
import { compareScratchDir, registerHistoryRoutes } from "./history";
import { registerRefRoutes } from "./refs";
import { registerSearchRoutes } from "./search";
import { registerStatusRoutes } from "./statuses";
import { registerTreeRoutes } from "./tree";

/**
 * Code browsing: branches, tags, trees, blobs, raw files, history, commits, compare, blame, search, archives, the
 * commit API and commit statuses. The contract is internal-docs/api.md (browse).
 */
export const browseModule: ServerModule = {
  name: "browse",
  register(app, ctx) {
    registerRefRoutes(app, ctx);
    registerTreeRoutes(app);
    registerHistoryRoutes(app);
    registerArchiveRoutes(app);
    registerSearchRoutes(app, ctx);
    registerCommitRoutes(app);
    registerStatusRoutes(app);
  },
  async start(ctx) {
    // Throwaway repositories of comparisons with forks that a crash left behind.
    await rm(compareScratchDir(ctx.config.dataDir), { recursive: true, force: true });
    return () => {};
  },
};
