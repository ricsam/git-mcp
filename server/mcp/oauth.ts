/**
 * OAuth 2.1 authorization for MCP clients (MCP authorization spec): RFC 9728 and RFC 8414 metadata, RFC 7591 dynamic
 * client registration for public clients, the authorization-code flow with mandatory PKCE (S256) and a consent step
 * on the web app, rotating refresh tokens with reuse detection, RFC 7009 revocation and the "authorized apps" API.
 *
 * Protocol endpoints (/oauth/register, /oauth/token, /oauth/revoke) answer in the RFC wire format. The consent and
 * authorized-app routes are ordinary app APIs and need a browser session: no access token can approve a request.
 */
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { PRODUCT_NAME } from "../../shared/brand";
import type { OAuthDecisionResponse, OAuthRequestInfo } from "../../shared/types";
import { audit, recordAudit } from "../auth/audit";
import { type App, type AppC, type AppContext, type UserActor, actor, clientIp, fail, jsonBody } from "../http";
import {
  PKCE_CHALLENGE,
  PKCE_VERIFIER,
  approveRequest,
  countClients,
  createClient,
  createPendingRequest,
  exchangeCode,
  getClient,
  getPendingRequest,
  listApps,
  parseScopeParam,
  purgeOAuth,
  refreshTokens,
  revokeApp,
  revokeToken,
  scopeString,
  takePendingRequest,
} from "./oauth-store";
import { RateLimiter } from "./ratelimit";
import { redirectUriMatches } from "./redirect-uri";
import { parseRegistration } from "./registration";

const MAX_STATE_LENGTH = 2048;
const MAX_CLIENTS = 10_000;
const SUPPORTED_SCOPES = ["read", "write"];

/** Absolute URLs of this server's OAuth surface, derived from BASE_URL. */
export function oauthUrls(baseUrl: string) {
  return {
    issuer: baseUrl,
    resource: `${baseUrl}/mcp`,
    resourceMetadata: `${baseUrl}/.well-known/oauth-protected-resource`,
    authorization: `${baseUrl}/oauth/authorize`,
    token: `${baseUrl}/oauth/token`,
    registration: `${baseUrl}/oauth/register`,
    revocation: `${baseUrl}/oauth/revoke`,
  };
}

export function protectedResourceMetadata(baseUrl: string) {
  const urls = oauthUrls(baseUrl);
  return {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: PRODUCT_NAME,
  };
}

export function authorizationServerMetadata(baseUrl: string) {
  const urls = oauthUrls(baseUrl);
  return {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorization,
    token_endpoint: urls.token,
    registration_endpoint: urls.registration,
    revocation_endpoint: urls.revocation,
    scopes_supported: SUPPORTED_SCOPES,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  };
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** Errors that must not be sent to the (unverified) redirect URI are shown to the user instead. */
function errorPage(c: Context, message: string): Response {
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  c.header("X-Content-Type-Options", "nosniff");
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization error · ${escapeHtml(PRODUCT_NAME)}</title>` +
      `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#1f2933}h1{font-size:1.25rem}</style></head>` +
      `<body><h1>This app can't be authorized</h1><p>${escapeHtml(message)}</p><p>Close this tab and start again from the app you were connecting.</p></body></html>`,
    400,
  );
}

function noStore(c: Context) {
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
}

/** RFC 6749 §5.2 error response. */
function oauthError(c: Context, status: 400 | 413 | 429, error: string, description?: string): Response {
  noStore(c);
  return c.json({ error, ...(description ? { error_description: description } : {}) }, status);
}

/** The session behind a browser request; access tokens (including OAuth ones) are refused. */
function requireSession(c: AppC): UserActor {
  const current = actor(c);
  if (current.kind !== "user") throw fail.unauthorized();
  if (current.via !== "session") throw fail.forbidden("Sign in with your browser to do this; access tokens cannot");
  return current;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const decisionSchema = z.object({
  requestId: z.string().min(1).max(100),
  approve: z.boolean(),
  scopes: z.array(z.enum(["read", "write"])).max(2).optional(),
});

export function registerOAuth(app: App, ctx: AppContext) {
  const { db, config } = ctx;
  const urls = oauthUrls(config.baseUrl);
  const registrationLimiter = new RateLimiter(60, 60 * 60 * 1000);
  const tokenLimiter = new RateLimiter(300, 60 * 1000);
  const small = bodyLimit({ maxSize: 64 * 1024, onError: (c) => oauthError(c, 413, "invalid_request", "Request body too large") });
  const smallApi = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: { code: "payload_too_large", message: "Request body too large" } }, 413) });

  const isResource = (value: string) => value === urls.resource || value === `${urls.resource}/`;

  // Discovery and the protocol endpoints are called cross-origin by browser-based clients, without credentials.
  const publicCors = cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["Content-Type", "MCP-Protocol-Version"], maxAge: 600 });
  app.use("/.well-known/*", publicCors);
  app.use("/oauth/register", publicCors);
  app.use("/oauth/token", publicCors);
  app.use("/oauth/revoke", publicCors);

  // ------------------------------------------------------------------------------------------------------------
  // Discovery

  const metadataHeaders = (c: Context) => c.header("Cache-Control", "public, max-age=300");
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"])
    app.get(path, (c) => {
      metadataHeaders(c);
      return c.json(protectedResourceMetadata(config.baseUrl));
    });
  for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"])
    app.get(path, (c) => {
      metadataHeaders(c);
      return c.json(authorizationServerMetadata(config.baseUrl));
    });

  // ------------------------------------------------------------------------------------------------------------
  // Dynamic client registration (RFC 7591)

  app.post("/oauth/register", small, async (c) => {
    noStore(c);
    const limit = registrationLimiter.hit(clientIp(c) ?? "unknown");
    if (!limit.ok) {
      c.header("Retry-After", String(limit.retryAfter));
      return oauthError(c, 429, "temporarily_unavailable", "Too many registrations; try again later");
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return oauthError(c, 400, "invalid_client_metadata", "Send the client metadata as a JSON object");
    }
    const parsed = parseRegistration(body);
    if (!parsed.ok) return oauthError(c, 400, parsed.error, parsed.description);
    if (countClients(db) >= MAX_CLIENTS) purgeOAuth(db);
    if (countClients(db) >= MAX_CLIENTS) return oauthError(c, 429, "temporarily_unavailable", "Too many registered clients; try again later");
    const { name, redirectUris, metadata } = parsed.value;
    const client = createClient(db, { name, redirectUris, metadata });
    recordAudit(db, {
      actorId: null,
      action: "oauth.client_register",
      targetType: "oauth_client",
      targetId: client.id,
      details: { name, redirectUris },
      ip: clientIp(c),
    });
    return c.json(
      {
        client_id: client.id,
        client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: scopeString(SUPPORTED_SCOPES),
        ...client.metadata,
      },
      201,
    );
  });

  // ------------------------------------------------------------------------------------------------------------
  // Authorization endpoint

  /** The client's redirect URI with the given response parameters (always with the issuer, RFC 9207). */
  function responseUrl(redirectUri: string, params: Record<string, string | null | undefined>): string {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) if (value !== null && value !== undefined) url.searchParams.set(key, value);
    url.searchParams.set("iss", urls.issuer);
    return url.href;
  }

  app.get("/oauth/authorize", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const url = new URL(c.req.url);
    const params = url.searchParams;
    const clientIds = params.getAll("client_id");
    if (clientIds.length !== 1 || !clientIds[0]) return errorPage(c, "The request does not say which app is asking (client_id).");
    const client = clientIds[0].length <= 200 ? getClient(db, clientIds[0]) : null;
    if (!client) return errorPage(c, "This app is not registered with the server. Remove the connection in your MCP client and add it again.");
    const redirects = params.getAll("redirect_uri");
    if (redirects.length !== 1 || !redirects[0]) return errorPage(c, "The request does not say where to return to (redirect_uri).");
    const redirectUri = redirects[0];
    if (!redirectUriMatches(client.redirectUris, redirectUri)) return errorPage(c, "The redirect_uri of the request is not one this app registered.");

    // The client and redirect URI are verified: from here on, errors go back to the client.
    const state = params.get("state");
    const toClient = (error: string, description: string) => c.redirect(responseUrl(redirectUri, { error, error_description: description, state }), 302);
    for (const name of ["response_type", "state", "scope", "code_challenge", "code_challenge_method", "resource"])
      if (params.getAll(name).length > 1) return toClient("invalid_request", `The ${name} parameter must not be repeated`);
    if (state !== null && state.length > MAX_STATE_LENGTH) return toClient("invalid_request", "The state parameter is too long");
    if (params.get("response_type") !== "code") return toClient("unsupported_response_type", "Only response_type=code is supported");
    const challenge = params.get("code_challenge");
    if (!challenge || !PKCE_CHALLENGE.test(challenge)) return toClient("invalid_request", "A PKCE code_challenge is required");
    if (params.get("code_challenge_method") !== "S256") return toClient("invalid_request", "code_challenge_method must be S256");
    const scopes = parseScopeParam(params.get("scope"));
    if (!scopes) return toClient("invalid_scope", "Supported scopes are read and write");
    const resources = params.getAll("resource");
    if (resources.length > 1 || (resources.length === 1 && !isResource(resources[0]!)))
      return toClient("invalid_target", `The resource must be ${urls.resource}`);

    const current = actor(c);
    if (current.kind !== "user" || current.via !== "session")
      return c.redirect(`${config.baseUrl}/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`, 302);
    const pending = createPendingRequest(db, {
      clientId: client.id,
      userId: current.user.id,
      redirectUri,
      state,
      codeChallenge: challenge,
      scopes,
      resource: urls.resource,
    });
    return c.redirect(`${config.baseUrl}/oauth/consent?request=${encodeURIComponent(pending.id)}`, 302);
  });

  // ------------------------------------------------------------------------------------------------------------
  // Consent (called by the web app with the user's session)

  app.get("/api/oauth/requests/:id", (c) => {
    const session = requireSession(c);
    const request = getPendingRequest(db, c.req.param("id"), session.user.id);
    const client = request ? getClient(db, request.clientId) : null;
    if (!request || !client) throw fail.notFound("This authorization request is unknown or has expired");
    const info: OAuthRequestInfo = {
      requestId: request.id,
      client: { id: client.id, name: client.name, redirectUri: request.redirectUri },
      scopes: request.scopes,
      resource: request.resource,
      expiresAt: request.expiresAt,
    };
    return c.json(info);
  });

  app.post("/oauth/authorize/decision", smallApi, async (c) => {
    const session = requireSession(c);
    const body = await jsonBody(c, decisionSchema);
    const gone = () => fail.notFound("This authorization request is unknown or has expired");
    c.header("Cache-Control", "no-store");
    if (!body.approve) {
      const request = takePendingRequest(db, body.requestId, session.user.id);
      if (!request) throw gone();
      audit(c, "oauth.deny", { type: "oauth_client", id: request.clientId }, { clientName: getClient(db, request.clientId)?.name ?? null });
      const result: OAuthDecisionResponse = {
        redirectTo: responseUrl(request.redirectUri, { error: "access_denied", error_description: "The user denied the request", state: request.state }),
      };
      return c.json(result);
    }
    const approved = approveRequest(db, body.requestId, session.user.id, body.scopes);
    if (approved === null) throw gone();
    if (approved === "invalid_scopes") throw fail.invalid("scopes must be a non-empty subset of the requested scopes");
    audit(c, "oauth.authorize", { type: "oauth_client", id: approved.request.clientId }, { clientName: getClient(db, approved.request.clientId)?.name ?? null, scopes: approved.scopes });
    const result: OAuthDecisionResponse = {
      redirectTo: responseUrl(approved.request.redirectUri, { code: approved.code, state: approved.request.state }),
    };
    return c.json(result);
  });

  // ------------------------------------------------------------------------------------------------------------
  // Token endpoint

  /** The form body, or null when the request is not form-encoded or repeats a parameter. */
  async function readForm(c: Context): Promise<URLSearchParams | null> {
    if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header("Content-Type") ?? "")) return null;
    const form = new URLSearchParams(await c.req.text());
    for (const key of new Set(form.keys())) if (key !== "resource" && form.getAll(key).length > 1) return null;
    return form;
  }

  function limited(c: AppC, limiter: RateLimiter): Response | null {
    const limit = limiter.hit(clientIp(c) ?? "unknown");
    if (limit.ok) return null;
    c.header("Retry-After", String(limit.retryAfter));
    return oauthError(c, 429, "temporarily_unavailable", "Too many requests; try again later");
  }

  app.post("/oauth/token", small, async (c) => {
    noStore(c);
    const tooMany = limited(c, tokenLimiter);
    if (tooMany) return tooMany;
    const form = await readForm(c);
    if (!form) return oauthError(c, 400, "invalid_request", "Send application/x-www-form-urlencoded parameters, each once");
    const client = (() => {
      const id = form.get("client_id");
      return id && id.length <= 200 ? getClient(db, id) : null;
    })();
    if (!client) return oauthError(c, 400, "invalid_client", "Unknown client_id; register the client first");
    const resources = form.getAll("resource");
    if (resources.some((value) => !isResource(value))) return oauthError(c, 400, "invalid_target", `The resource must be ${urls.resource}`);
    const resource = resources.length > 0 ? urls.resource : null;
    const ip = clientIp(c);
    const grantType = form.get("grant_type");
    let result;
    if (grantType === "authorization_code") {
      const code = form.get("code");
      const redirectUri = form.get("redirect_uri");
      const verifier = form.get("code_verifier");
      if (!code || !redirectUri || !verifier) return oauthError(c, 400, "invalid_request", "code, redirect_uri and code_verifier are required");
      if (!PKCE_VERIFIER.test(verifier)) return oauthError(c, 400, "invalid_request", "code_verifier must be 43 to 128 characters of A-Z a-z 0-9 - . _ ~");
      result = exchangeCode(db, { code, clientId: client.id, redirectUri, codeVerifier: verifier, resource, ip });
    } else if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token");
      if (!refreshToken) return oauthError(c, 400, "invalid_request", "refresh_token is required");
      const scope = form.get("scope");
      const scopes = scope === null || scope.trim() === "" ? null : parseScopeParam(scope);
      if (scope !== null && scope.trim() !== "" && !scopes) return oauthError(c, 400, "invalid_scope", "Supported scopes are read and write");
      result = refreshTokens(db, { refreshToken, clientId: client.id, scopes, resource, ip });
    } else {
      return oauthError(c, 400, "unsupported_grant_type", "Use authorization_code or refresh_token");
    }
    if (!result.ok) return oauthError(c, 400, result.error, result.description);
    const tokens = result.value;
    return c.json({
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      scope: scopeString(tokens.scopes),
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  // Revocation (RFC 7009)

  app.post("/oauth/revoke", small, async (c) => {
    noStore(c);
    const tooMany = limited(c, tokenLimiter);
    if (tooMany) return tooMany;
    const form = await readForm(c);
    if (!form) return oauthError(c, 400, "invalid_request", "Send application/x-www-form-urlencoded parameters, each once");
    const token = form.get("token");
    if (!token) return oauthError(c, 400, "invalid_request", "token is required");
    const clientId = form.get("client_id");
    const client = clientId && clientId.length <= 200 ? getClient(db, clientId) : null;
    if (!client) return oauthError(c, 400, "invalid_client", "Unknown client_id");
    const hint = form.get("token_type_hint");
    if (hint !== null && hint !== "access_token" && hint !== "refresh_token") return oauthError(c, 400, "unsupported_token_type", "token_type_hint must be access_token or refresh_token");
    if (token.length <= 512) revokeToken(db, { token, clientId: client.id, ip: clientIp(c) });
    return c.json({});
  });

  // ------------------------------------------------------------------------------------------------------------
  // Authorized apps (Settings → Authorized apps)

  app.get("/api/me/apps", (c) => {
    const session = requireSession(c);
    return c.json({ apps: listApps(db, session.user.id) });
  });

  app.delete("/api/me/apps/:clientId", (c) => {
    const session = requireSession(c);
    const clientId = c.req.param("clientId");
    const client = UUID.test(clientId) ? getClient(db, clientId) : null;
    if (!client || revokeApp(db, session.user.id, clientId) === 0) throw fail.notFound("No authorized app with this ID");
    audit(c, "oauth.app_revoke", { type: "oauth_client", id: clientId }, { clientName: client.name });
    return c.body(null, 204);
  });
}

/** Hourly cleanup of expired requests, codes, retired grants and unused clients. */
export function startOAuthMaintenance(ctx: AppContext): () => void {
  const run = () => {
    try {
      purgeOAuth(ctx.db);
    } catch (error) {
      console.error("OAuth maintenance failed", error);
    }
  };
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, 60 * 60 * 1000);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

