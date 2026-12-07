/**
 * Redirect URI rules for dynamically registered (public) OAuth clients, following RFC 8252 (native apps) and the
 * OAuth 2.1 draft: https, http on a loopback host, or a private-use custom scheme; exact matching at authorization time,
 * except that loopback URIs may use any port.
 */

const MAX_LENGTH = 2048;

/** Schemes that must never receive an authorization response: they would run code or leak data when navigated to. */
const FORBIDDEN_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "file",
  "blob",
  "about",
  "ftp",
  "ftps",
  "ws",
  "wss",
  "mailto",
  "tel",
  "sms",
  "view-source",
  "jar",
  "chrome",
  "chrome-extension",
  "chrome-untrusted",
  "resource",
  "moz-extension",
  "edge",
  "opera",
  "feed",
  "gopher",
  "ldap",
  "irc",
  "ssh",
]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** The URI in canonical form when it is acceptable for registration, otherwise the reason it is not. */
export function validateRedirectUri(raw: unknown): { ok: true; uri: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, reason: "Redirect URIs must be non-empty strings" };
  if (raw.length > MAX_LENGTH) return { ok: false, reason: `Redirect URIs can be at most ${MAX_LENGTH} characters` };
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(raw)) return { ok: false, reason: "Redirect URIs cannot contain whitespace, control characters or backslashes" };
  if (raw.includes("#")) return { ok: false, reason: "Redirect URIs cannot contain a fragment" };
  if (raw.includes("*")) return { ok: false, reason: "Redirect URIs cannot contain wildcards" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "Redirect URI is not a valid absolute URI" };
  }
  if (url.username || url.password) return { ok: false, reason: "Redirect URIs cannot contain credentials" };
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") {
    if (!url.hostname) return { ok: false, reason: "https redirect URIs need a host" };
    return { ok: true, uri: raw };
  }
  if (scheme === "http") {
    if (!isLoopbackHost(url.hostname)) return { ok: false, reason: "http redirect URIs are only allowed for localhost, 127.0.0.1 and [::1]; use https" };
    return { ok: true, uri: raw };
  }
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme) || FORBIDDEN_SCHEMES.has(scheme))
    return { ok: false, reason: `The ${scheme}: scheme is not allowed in redirect URIs` };
  // Private-use scheme (cursor://…, com.example.app:/callback): needs something after the scheme to be a callback.
  if (!url.hostname && (url.pathname === "" || url.pathname === "/")) return { ok: false, reason: "Custom-scheme redirect URIs need a host or a path" };
  return { ok: true, uri: raw };
}

/** Whether the requested redirect URI is one the client registered (exact, or any port for loopback http URIs). */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let want: URL;
  try {
    want = new URL(requested);
  } catch {
    return false;
  }
  if (want.protocol !== "http:" || !isLoopbackHost(want.hostname)) return false;
  return registered.some((candidate) => {
    let have: URL;
    try {
      have = new URL(candidate);
    } catch {
      return false;
    }
    return have.protocol === "http:" && have.hostname === want.hostname && have.pathname === want.pathname && have.search === want.search;
  });
}
