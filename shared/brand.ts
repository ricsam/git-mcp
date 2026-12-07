/**
 * Product naming in one place. The product, chart and image share the repository name.
 * Change these (and the chart/image names listed in internal-docs/architecture.md#naming) to rebrand.
 */
export const PRODUCT_NAME = "git-mcp";
/** Prefix of personal API tokens (also used as the password for git over HTTPS). */
export const API_TOKEN_PREFIX = "gmp_";
/** Prefix of OAuth access tokens issued to MCP clients. */
export const OAUTH_TOKEN_PREFIX = "gmo_";
export const REFRESH_TOKEN_PREFIX = "gmr_";
/** Session cookie name. */
export const SESSION_COOKIE = "gm_session";
/** Realm of HTTP authentication challenges (git over HTTPS uses Basic, the API uses Bearer). */
export const AUTH_REALM = "git-mcp";
