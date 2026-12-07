import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { OidcTestResult } from "../../shared/types";
import { type App, type AppC, clientIp, fail, requireAdmin } from "../http";
import { audit, recordAudit } from "./audit";
import { signIn } from "./core";
import { OidcRefused, signInWithProfile } from "./oidc-accounts";
import type { OidcFlowState } from "./oidc-client";
import { type StoredOidc, deriveKey, loadOidc, oidcInputSchema, saveOidc, seal, sealSecret, toOidcSettings, unseal } from "./oidc-settings";
import type { AuthRuntime } from "./runtime";
import { ipKey, logWarn, readJson, requireAdminWrite } from "./util";

const FLOW_COOKIE = "gm_oidc";
const FLOW_AAD = "git-mcp:oidc:flow";
const FLOW_TTL_SECONDS = 600;
const DEFAULT_RETURN_TO = "/";
/** The flow cookie carries returnTo, so it is bounded to keep the cookie well below the 4 KiB browsers allow. */
const MAX_RETURN_TO = 2000;

/**
 * A same-origin path (with query) to send the browser to after sign-in; anything else becomes the default.
 * Absolute URLs, protocol-relative ("//host"), backslash tricks and control characters are all refused.
 */
export function safeReturnTo(raw: string | null | undefined, baseUrl: string): string {
  if (!raw || raw.length > MAX_RETURN_TO) return DEFAULT_RETURN_TO;
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\u0000-\u001f\u007f-\u009f\\]/.test(raw)) return DEFAULT_RETURN_TO;
  try {
    const base = new URL(baseUrl);
    const url = new URL(raw, base);
    if (url.origin !== base.origin) return DEFAULT_RETURN_TO;
    return url.pathname + url.search + url.hash;
  } catch {
    return DEFAULT_RETURN_TO;
  }
}

interface FlowCookie extends OidcFlowState {
  exp: number;
}

export function registerOidcRoutes(app: App, rt: AuthRuntime) {
  const { ctx } = rt;
  const { db, config } = ctx;
  const flowKey = deriveKey(config.encryptionKey, "oidc-flow-cookie");
  const cookieOptions = { httpOnly: true, secure: new URL(config.baseUrl).protocol === "https:", sameSite: "Lax" as const, path: "/api/auth/oidc" };

  /** Where a failed sign-in lands: the sign-in page with an error code (and the destination it was heading for). */
  const loginPage = (error: string, returnTo?: string) => {
    const url = new URL("/login", config.baseUrl);
    if (returnTo) url.searchParams.set("returnTo", returnTo);
    url.searchParams.set("error", error);
    return url.href;
  };

  const readFlow = (c: AppC): FlowCookie | null => {
    const sealed = getCookie(c, FLOW_COOKIE);
    deleteCookie(c, FLOW_COOKIE, cookieOptions); // a flow can be completed once
    if (!sealed) return null;
    try {
      const flow = JSON.parse(unseal(flowKey, FLOW_AAD, sealed)) as Partial<FlowCookie>;
      const ok = [flow.state, flow.nonce, flow.verifier, flow.returnTo, flow.fingerprint].every((v) => typeof v === "string" && v) && typeof flow.exp === "number";
      return ok && flow.exp! > Date.now() ? (flow as FlowCookie) : null;
    } catch {
      return null;
    }
  };

  const failedLogin = (c: AppC, reason: string, email: string | null) =>
    recordAudit(db, { actorId: null, action: "auth.login_failed", details: { method: "oidc", reason, ...(email ? { email } : {}) }, ip: clientIp(c) });

  // ---------------------------------------------------------------------------------------------------------------
  // Sign-in

  app.get("/api/auth/oidc/login", async (c) => {
    const returnTo = safeReturnTo(c.req.query("returnTo"), config.baseUrl);
    try {
      rt.limits.oidcStart.consume(ipKey(c));
      const { url, flow } = await rt.oidc.start(loadOidc(db), returnTo);
      const payload: FlowCookie = { ...flow, exp: Date.now() + FLOW_TTL_SECONDS * 1000 };
      setCookie(c, FLOW_COOKIE, seal(flowKey, FLOW_AAD, JSON.stringify(payload)), { ...cookieOptions, maxAge: FLOW_TTL_SECONDS });
      return c.redirect(url, 302);
    } catch (error) {
      logWarn("Could not start the OIDC sign-in", error);
      return c.redirect(loginPage("oidc_failed", returnTo), 302);
    }
  });

  app.get("/api/auth/oidc/callback", async (c) => {
    const flow = readFlow(c);
    // Missing, expired, tampered or foreign flow cookie (including a callback that was not started in this browser).
    // Not audited: anybody can send these without having started a sign-in, which would let them fill the log.
    if (!flow) return c.redirect(loginPage("oidc_failed"), 302);
    const stored = loadOidc(db);
    let outcome: ReturnType<typeof signInWithProfile>;
    try {
      const profile = await rt.oidc.finish(stored, new URL(c.req.url).search, flow);
      outcome = signInWithProfile(db, stored, profile);
    } catch (error) {
      if (error instanceof OidcRefused) {
        failedLogin(c, error.code, error.email);
        return c.redirect(loginPage(error.code, flow.returnTo), 302);
      }
      logWarn("OIDC sign-in failed", error);
      failedLogin(c, "oidc_failed", null);
      return c.redirect(loginPage("oidc_failed", flow.returnTo), 302);
    }
    const { user } = outcome;
    signIn(c, user.id);
    const ip = clientIp(c);
    if (outcome.created) recordAudit(db, { actorId: user.id, action: "user.create", targetType: "user", targetId: user.id, details: { via: "oidc", role: user.role, handle: user.handle }, ip });
    if (outcome.claimed) recordAudit(db, { actorId: user.id, action: "user.claim", targetType: "user", targetId: user.id, details: { via: "oidc" }, ip });
    if (outcome.promoted) recordAudit(db, { actorId: user.id, action: "user.role", targetType: "user", targetId: user.id, details: { from: "user", to: "admin", via: "oidc" }, ip });
    recordAudit(db, { actorId: user.id, action: "auth.login", targetType: "user", targetId: user.id, details: { method: "oidc" }, ip });
    return c.redirect(new URL(flow.returnTo, config.baseUrl).href, 302);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Administration

  app.get("/api/admin/oidc", (c) => {
    requireAdmin(c);
    return c.json(toOidcSettings(loadOidc(db), config.baseUrl));
  });

  app.put("/api/admin/oidc", async (c) => {
    requireAdminWrite(c);
    const { clientSecret, hasClientSecret: _ignoredA, callbackUrl: _ignoredB, ...input } = await readJson(c, oidcInputSchema(config.allowInsecureLocalhostOidc));
    const current = loadOidc(db);
    let clientSecretSealed = current.clientSecretSealed;
    let secret: "set" | "cleared" | "unchanged" = "unchanged";
    if (clientSecret === "") {
      clientSecretSealed = "";
      secret = current.clientSecretSealed ? "cleared" : "unchanged";
    } else if (clientSecret !== undefined) {
      const trimmed = clientSecret.trim();
      if (!trimmed) throw fail.invalid("The client secret cannot be blank");
      clientSecretSealed = sealSecret(config.encryptionKey, trimmed);
      secret = "set";
    }
    const next: StoredOidc = { ...input, clientSecretSealed };
    saveOidc(db, next);
    rt.oidc.invalidate();
    audit(c, "oidc.update", { type: "settings", id: "oidc" }, { ...input, secret });
    return c.json(toOidcSettings(next, config.baseUrl));
  });

  const testSchema = z.object({ issuer: z.string().trim().max(2048).optional() }).strict();
  app.post("/api/admin/oidc/test", async (c) => {
    requireAdmin(c);
    const body = await readJson(c, testSchema, { emptyAs: {} });
    const issuer = body.issuer || loadOidc(db).issuer;
    const result: OidcTestResult = issuer ? await rt.oidc.test(issuer) : { ok: false, error: "Enter the issuer URL first" };
    return c.json(result);
  });
}
