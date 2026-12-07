import { createHash } from "node:crypto";
import * as oidc from "openid-client";
import { EMAIL_PATTERN } from "../../shared/names";
import type { OidcTestResult } from "../../shared/types";
import type { AppContext } from "../http";
import { assertAllowedUrl, guardedFetch } from "./oidc-http";
import { type StoredOidc, oidcCallbackUrl, openSecret } from "./oidc-settings";

const TIMEOUT_SECONDS = 15;
/** How long a discovered configuration (and its cached signing keys) is reused. */
const CONFIG_TTL_MS = 10 * 60 * 1000;
/** The client ID used for discovery-only requests (the settings test) and as a placeholder before one is configured. */
const PLACEHOLDER_CLIENT_ID = "git-mcp";

/** What the browser's flow cookie carries between /login and /callback. */
export interface OidcFlowState {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  /** Identifies the issuer + client the flow started with; a flow cannot finish under another configuration. */
  fingerprint: string;
}

/** The verified facts about a person from the provider (the ID token, completed by userinfo when needed). */
export interface OidcProfile {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  /** The provider's preferred_username claim, trimmed; the suggestion for the handle of a new account. */
  preferredUsername: string | null;
  groups: string[];
}

export function configFingerprint(stored: Pick<StoredOidc, "issuer" | "clientId">): string {
  return createHash("sha256").update(`${stored.issuer}\n${stored.clientId}`).digest("hex").slice(0, 32);
}

/**
 * Runs discovery for an issuer URL (through the URL policy) and checks what the sign-in flow needs from the provider.
 * Returns the configuration, ready to use: guarded fetch, ID token signature checks, the given client authentication.
 */
async function discover(issuerInput: string, clientId: string, auth: oidc.ClientAuth, allowInsecure: boolean): Promise<oidc.Configuration> {
  const issuer = new URL(issuerInput);
  assertAllowedUrl(issuer, allowInsecure);
  if (issuer.search) throw new Error("The issuer cannot have a query string");
  const config = await oidc.discovery(issuer, clientId || PLACEHOLDER_CLIENT_ID, undefined, auth, {
    [oidc.customFetch]: guardedFetch(allowInsecure),
    // Verify the ID token's signature against the provider's keys, in addition to TLS and the claim checks.
    execute: [...(allowInsecure ? [oidc.allowInsecureRequests] : []), oidc.enableNonRepudiationChecks],
    timeout: TIMEOUT_SECONDS,
  });
  const metadata = config.serverMetadata();
  if (!metadata.authorization_endpoint) throw new Error("The provider does not advertise an authorization_endpoint");
  if (!metadata.token_endpoint) throw new Error("The provider does not advertise a token_endpoint");
  if (!metadata.jwks_uri) throw new Error("The provider does not advertise a jwks_uri, so ID tokens cannot be verified");
  if (metadata.response_types_supported && !metadata.response_types_supported.includes("code")) throw new Error("The provider does not support the authorization code flow");
  if (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes("S256")) throw new Error("The provider does not support PKCE (S256)");
  for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri", "userinfo_endpoint"] as const) {
    const value = metadata[key];
    if (typeof value === "string") assertAllowedUrl(new URL(value), allowInsecure);
  }
  return config;
}

/**
 * Authenticates at the token endpoint with the client secret in the way the provider supports, decided per request
 * from its metadata: the form-post variant when offered, otherwise HTTP Basic (the discovery default when the
 * provider lists nothing).
 */
function clientSecretAuthentication(secret: string): oidc.ClientAuth {
  const post = oidc.ClientSecretPost(secret);
  const basic = oidc.ClientSecretBasic(secret);
  return (as, client, body, headers) => {
    const methods = as.token_endpoint_auth_methods_supported;
    if (methods?.includes("client_secret_post")) return post(as, client, body, headers);
    if (!methods || methods.includes("client_secret_basic")) return basic(as, client, body, headers);
    throw new Error("The provider does not accept client secrets at its token endpoint (client_secret_post or client_secret_basic)");
  };
}

const isTrue = (value: unknown) => value === true || (typeof value === "string" && value.toLowerCase() === "true");

/** A claim by name; a dotted name falls back to a path into nested objects (e.g. "realm_access.roles"). */
export function lookupClaim(claims: Record<string, unknown>, name: string): unknown {
  if (name in claims) return claims[name];
  if (!name.includes(".")) return undefined;
  let value: unknown = claims;
  for (const part of name.split(".")) {
    if (value === null || typeof value !== "object" || !(part in value)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function groupsFrom(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean).slice(0, 1000);
}

/** Maps merged claims to a profile. Exported for tests. */
export function profileFromClaims(issuer: string, claims: Record<string, unknown>, groupsClaim: string): OidcProfile {
  const rawEmail = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  const email = rawEmail.length > 0 && rawEmail.length <= 254 && EMAIL_PATTERN.test(rawEmail) ? rawEmail : null;
  const given = typeof claims.given_name === "string" ? claims.given_name : "";
  const family = typeof claims.family_name === "string" ? claims.family_name : "";
  const candidates = [claims.name, `${given} ${family}`, claims.preferred_username];
  const name = candidates.find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0);
  const preferred = typeof claims.preferred_username === "string" ? claims.preferred_username.trim() : "";
  return {
    issuer,
    subject: String(claims.sub),
    email,
    // email_verified is the standard claim; Microsoft Entra ID sends xms_edov ("email domain owner verified") instead.
    emailVerified: email !== null && (isTrue(claims.email_verified) || isTrue(claims.xms_edov)),
    name: name ? name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, 100) : null,
    preferredUsername: preferred && preferred.length <= 200 ? preferred : null,
    groups: groupsClaim ? groupsFrom(lookupClaim(claims, groupsClaim)) : [],
  };
}

/** A short, safe description of why a provider interaction failed, for the administrator's test button. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown error";
  let message = error.message || error.name;
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Response) message += ` (HTTP ${cause.status})`;
  else if (cause instanceof Error && cause.message && cause.message !== message) message += ` (${cause.message})`;
  return message.slice(0, 300);
}

/**
 * Talks to the identity provider on behalf of the configured OIDC settings: discovery, building the authorization
 * request and completing the code exchange. Every outbound request goes through the URL policy in oidc-http.ts.
 */
export class OidcClient {
  private cached: { key: string; config: oidc.Configuration; expiresAt: number } | null = null;

  constructor(private readonly ctx: AppContext) {}

  private get allowInsecure() {
    return this.ctx.config.allowInsecureLocalhostOidc;
  }

  /** Forget the discovered configuration (settings changed). */
  invalidate() {
    this.cached = null;
  }

  private async configuration(stored: StoredOidc): Promise<oidc.Configuration> {
    if (!stored.enabled || !stored.issuer || !stored.clientId) throw new Error("OIDC is not configured");
    const key = `${stored.issuer}\n${stored.clientId}\n${stored.clientSecretSealed}`;
    if (this.cached && this.cached.key === key && this.cached.expiresAt > Date.now()) return this.cached.config;
    const secret = stored.clientSecretSealed ? openSecret(this.ctx.config.encryptionKey, stored.clientSecretSealed) : undefined;
    const config = await discover(stored.issuer, stored.clientId, secret === undefined ? oidc.None() : clientSecretAuthentication(secret), this.allowInsecure);
    this.cached = { key, config, expiresAt: Date.now() + CONFIG_TTL_MS };
    return config;
  }

  /** Discovery only: can we reach this issuer and does it offer what the sign-in flow needs? Never throws. */
  async test(issuer: string): Promise<OidcTestResult> {
    try {
      const metadata = (await discover(issuer, PLACEHOLDER_CLIENT_ID, oidc.None(), this.allowInsecure)).serverMetadata();
      return { ok: true, issuer: metadata.issuer, authorizationEndpoint: metadata.authorization_endpoint! };
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  }

  /** The provider URL to send the browser to, and the state the callback needs back. */
  async start(stored: StoredOidc, returnTo: string): Promise<{ url: string; flow: OidcFlowState }> {
    const config = await this.configuration(stored);
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: oidcCallbackUrl(this.ctx.config.baseUrl),
      scope: stored.scopes,
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
    });
    assertAllowedUrl(url, this.allowInsecure);
    return { url: url.href, flow: { state, nonce, verifier, returnTo, fingerprint: configFingerprint(stored) } };
  }

  /**
   * Completes the flow: `query` is the callback's query string. Verifies state, PKCE, nonce, the ID token (claims and
   * signature) and, when the ID token lacks them, completes email and groups from the userinfo endpoint.
   */
  async finish(stored: StoredOidc, query: string, flow: OidcFlowState): Promise<OidcProfile> {
    if (flow.fingerprint !== configFingerprint(stored)) throw new Error("The OIDC configuration changed during sign-in");
    const config = await this.configuration(stored);
    // The redirect URI sent to the token endpoint is derived from this URL, so build it from BASE_URL, never from
    // the Host header of a request that may have passed through a proxy.
    const callback = new URL(oidcCallbackUrl(this.ctx.config.baseUrl));
    callback.search = query;
    const tokens = await oidc.authorizationCodeGrant(config, callback, {
      pkceCodeVerifier: flow.verifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    });
    const idClaims = tokens.claims();
    if (!idClaims || typeof idClaims.sub !== "string" || !idClaims.sub) throw new Error("The ID token has no subject");
    const metadata = config.serverMetadata();
    let claims: Record<string, unknown> = { ...idClaims };
    const incomplete = () => {
      const profile = profileFromClaims(metadata.issuer, claims, stored.groupsClaim);
      const groupsMissing = stored.groupsClaim !== "" && lookupClaim(claims, stored.groupsClaim) === undefined;
      return !profile.emailVerified || groupsMissing;
    };
    if (incomplete() && metadata.userinfo_endpoint && tokens.access_token) {
      try {
        const info = await oidc.fetchUserInfo(config, tokens.access_token, idClaims.sub);
        // The ID token wins where both have a claim; userinfo only fills gaps.
        claims = { ...info, ...claims };
      } catch {
        // userinfo is a best-effort completion; the ID token alone may already be enough
      }
    }
    return profileFromClaims(metadata.issuer, claims, stored.groupsClaim);
  }
}
