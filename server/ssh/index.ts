import type { AppContext } from "../http";
import type { ServerModule } from "../module";
import { hostKeyFingerprints } from "./host-keys";
import { registerSshRoutes } from "./routes";
import { type RunningSshServer, startSshServer } from "./server";

export { hostKeyFingerprints, hostKeyInfo } from "./host-keys";
export type { RunningSshServer, SshServerOptions } from "./server";

/** The SSH servers started by sshModule.start, by context. */
const running = new WeakMap<AppContext, RunningSshServer>();

/**
 * Git over SSH, SSH keys and deploy keys. The contract is internal-docs/api.md (ssh): the routes live in routes.ts, the
 * server in server.ts, the commands it runs in exec.ts.
 */
export const sshModule: ServerModule = {
  name: "ssh",
  register(app, ctx) {
    registerSshRoutes(app, ctx);
  },
  async start(ctx) {
    if (!ctx.config.ssh) return () => {};
    const server = await startSshServer(ctx);
    running.set(ctx, server);
    if (process.env.NODE_ENV !== "test") {
      console.log(`Git over SSH listening on ${server.host}:${server.port}`);
      console.log(`SSH host keys: ${hostKeyFingerprints(ctx).join(", ")}`);
    }
    return async () => {
      running.delete(ctx);
      await server.stop();
    };
  },
};

/** The port the SSH server of this context listens on (tests start it on port 0), or null when it is not running. */
export function sshListenPort(ctx: AppContext): number | null {
  return running.get(ctx)?.port ?? null;
}
