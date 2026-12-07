import type { ServerModule } from "../module";
import { registerGitHttp } from "./http";
import { gitRuntime } from "./runtime";

export { authorizeGitService, spawnGitService } from "./service";
export type { GitService, GitServiceAuthorization, GitServiceRequest, SpawnedGitService } from "./service";
export { GitBusyError, gitLimiter } from "./limits";
export { stopGitRuntime } from "./runtime";

/**
 * Git smart HTTP (clone, fetch, push) and the push hooks that enforce branch rules. The contract is
 * internal-docs/api.md (git); the transport-independent service runner (shared with SSH) is server/git/service.ts.
 */
export const gitModule: ServerModule = {
  name: "git",
  register(app, ctx) {
    registerGitHttp(app, ctx);
  },
  start(ctx) {
    // Write the hooks and open the hook socket now, so a problem with the data directory shows at startup.
    const runtime = gitRuntime(ctx);
    runtime.ensureStarted();
    return () => runtime.stop();
  },
};
