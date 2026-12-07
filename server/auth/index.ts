import type { ServerModule } from "../module";
import { registerAdminRoutes } from "./admin";
import { registerGroupRoutes } from "./groups";
import { passwordChangeGuard } from "./guards";
import { startPurgeJob } from "./jobs";
import { registerMeRoutes } from "./me";
import { registerOidcRoutes } from "./oidc-routes";
import { createRuntime } from "./runtime";
import { registerSessionRoutes } from "./session-routes";
import { registerTokenRoutes } from "./tokens";

/**
 * Auth module: public configuration and first-run setup, local and OIDC sign-in, sessions, /api/me, personal API
 * tokens, the user directory, user administration, instance settings, the audit log and groups with their members.
 * See internal-docs/api.md (auth) for the routes. Shared primitives (authentication middleware, sessions, token
 * issuing, CSRF check) live in ./core.ts and the audit helpers in ./audit.ts; both are used by the other modules.
 *
 * Files: session-routes (config, setup, login), me (+ password, directory), tokens, oidc-* (settings, client,
 * accounts, routes), admin (users, settings, audit), groups, guards, jobs, recover-admin (break-glass script).
 */
export const authModule: ServerModule = {
  name: "auth",
  register(app, ctx) {
    const rt = createRuntime(ctx);
    app.use("*", passwordChangeGuard());
    registerSessionRoutes(app, rt);
    registerMeRoutes(app, rt);
    registerTokenRoutes(app, rt);
    registerOidcRoutes(app, rt);
    registerAdminRoutes(app, rt);
    registerGroupRoutes(app, rt);
  },
  start: (ctx) => startPurgeJob(ctx.db),
};
