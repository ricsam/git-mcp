import type { AuthorizedApp, TokenScope } from "./auth";
import type { Timestamp } from "./common";

/**
 * OAuth 2.1 for MCP clients and the MCP endpoint (server/mcp). The OAuth protocol endpoints (/oauth/register, /oauth/token,
 * /oauth/revoke) speak the RFC wire format (snake_case, errors as {error, error_description}); the consent and
 * authorized-app routes are ordinary app APIs (camelCase, the {error: {code, message}} envelope).
 */

/** Scopes an OAuth client may be granted. `admin` is never issued to OAuth clients. */
export type OAuthScope = Exclude<TokenScope, "admin">;

/** GET /api/oauth/requests/:id: what the consent page shows. 404 when the request is unknown, expired, decided or belongs to another user. */
export interface OAuthRequestInfo {
  requestId: string;
  client: {
    id: string;
    /** Chosen by the client itself at registration: untrusted, show it together with the redirect URI's host. */
    name: string;
    /** Where the authorization code (or the error) is sent when the user decides. */
    redirectUri: string;
  };
  /** Scopes the client asks for, e.g. ["read", "write"]. `write` implies `read`. */
  scopes: OAuthScope[];
  /** The MCP resource the token is meant for (BASE_URL/mcp). */
  resource: string | null;
  expiresAt: Timestamp;
}

/** POST /oauth/authorize/decision body. `scopes` may narrow the requested scopes (approve only); default: all requested. */
export interface OAuthDecisionRequest {
  requestId: string;
  approve: boolean;
  scopes?: OAuthScope[];
}

/** POST /oauth/authorize/decision response: navigate the browser here (code + state, or error=access_denied). */
export interface OAuthDecisionResponse {
  redirectTo: string;
}

/** GET /api/me/apps: the MCP clients the user has authorized (see AuthorizedApp in ./auth). */
export interface AuthorizedAppsResponse {
  apps: AuthorizedApp[];
}

/** POST /oauth/register response (RFC 7591); clients are public, so there is no secret. */
export interface OAuthClientRegistration {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: ("authorization_code" | "refresh_token")[];
  response_types: ["code"];
  token_endpoint_auth_method: "none";
  scope: string;
}

/** POST /oauth/token response (RFC 6749 §5.1). */
export interface OAuthTokenResponse {
  access_token: string;
  token_type: "Bearer";
  /** Seconds; access tokens last one hour. */
  expires_in: number;
  /** Rotating: every refresh returns a new one and invalidates the old one. */
  refresh_token: string;
  /** Space-separated granted scopes. */
  scope: string;
}

/** Error body of the OAuth protocol endpoints (RFC 6749 §5.2, RFC 7591 §3.2.2). */
export interface OAuthErrorResponse {
  error:
    | "invalid_request"
    | "invalid_client"
    | "invalid_grant"
    | "unauthorized_client"
    | "unsupported_grant_type"
    | "unsupported_token_type"
    | "invalid_scope"
    | "invalid_target"
    | "invalid_redirect_uri"
    | "invalid_client_metadata"
    | "temporarily_unavailable";
  error_description?: string;
}
