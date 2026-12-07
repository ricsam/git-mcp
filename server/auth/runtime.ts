import type { AppContext } from "../http";
import { OidcClient } from "./oidc-client";
import { RateLimiter } from "./rate-limit";

const MINUTE = 60_000;

/** Per-app state shared by the auth routes: the OIDC client (with its discovery cache) and the abuse limiters. */
export interface AuthRuntime {
  ctx: AppContext;
  oidc: OidcClient;
  limits: {
    /** Failed password logins per client address / per login (email or handle). */
    loginIp: RateLimiter;
    loginName: RateLimiter;
    /** Wrong "current password" answers when changing a password, per user. */
    passwordChange: RateLimiter;
    /** Wrong claim tokens at /api/setup, per client address. */
    setupClaim: RateLimiter;
    /** Starts of the OIDC sign-in (each may trigger a discovery request), per client address. */
    oidcStart: RateLimiter;
  };
}

export function createRuntime(ctx: AppContext): AuthRuntime {
  return {
    ctx,
    oidc: new OidcClient(ctx),
    limits: {
      loginIp: new RateLimiter(30, 15 * MINUTE),
      loginName: new RateLimiter(10, 15 * MINUTE),
      passwordChange: new RateLimiter(5, 15 * MINUTE),
      setupClaim: new RateLimiter(10, 15 * MINUTE),
      oidcStart: new RateLimiter(30, MINUTE),
    },
  };
}
