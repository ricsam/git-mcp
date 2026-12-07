import type * as oidc from "openid-client";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Largest response accepted from an identity provider (discovery, JWKS, token and userinfo documents are tiny). */
export const MAX_OIDC_RESPONSE_BYTES = 1024 * 1024;

/**
 * Every URL the server talks to (or sends a browser to) on behalf of an identity provider must be https. Plain http is
 * allowed only for localhost, and only when ALLOW_INSECURE_LOCALHOST_OIDC is on (development and tests).
 * Credentials and fragments in URLs are never allowed.
 */
export function assertAllowedUrl(url: URL, allowInsecureLocalhost: boolean): void {
  if (url.username || url.password) throw new Error("OIDC URLs cannot contain credentials");
  if (url.hash) throw new Error("OIDC URLs cannot contain a fragment");
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && allowInsecureLocalhost && LOCAL_HOSTS.has(url.hostname)) return;
  throw new Error("OIDC URLs must use https");
}

/** Reads a response body fully, refusing anything above the limit, and returns an equivalent buffered Response. */
async function bounded(response: Response): Promise<Response> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_OIDC_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new Error("The identity provider's response is too large");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_OIDC_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new Error("The identity provider's response is too large");
      }
      chunks.push(value);
    }
  }
  const headers = new Headers(response.headers);
  // The body was decoded by fetch; these would now describe bytes we no longer hold.
  headers.delete("content-encoding");
  headers.delete("content-length");
  const bodyless = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(bodyless ? null : Buffer.concat(chunks), { status: response.status, statusText: response.statusText, headers });
}

/**
 * The fetch used for every outbound request of an OIDC configuration (discovery, JWKS, token endpoint, userinfo):
 * the URL policy above is checked for each request, redirects are never followed (a redirect could leave the policy)
 * and responses are size-limited.
 */
export function guardedFetch(allowInsecureLocalhost: boolean): oidc.CustomFetch {
  return async (input, init) => {
    assertAllowedUrl(new URL(input), allowInsecureLocalhost);
    const response = await fetch(input, {
      method: init.method,
      headers: init.headers,
      body: (init.body instanceof Uint8Array ? Buffer.from(init.body) : init.body) as BodyInit | null | undefined,
      signal: init.signal,
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw new Error("The identity provider answered with a redirect, which is not followed");
    }
    return bounded(response);
  };
}
