import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { verifyApiToken } from "../auth/core";
import { type TestApp, TEST_BASE_URL, testApp } from "../test-utils";
import { REDIRECT, authorize, authorizeUrl, exchange, pkce, registerClient, signInClient, tokenRequest } from "./test-helpers";

let t: TestApp;
/** Every describe block gets its own app: registrations are rate limited per IP, which all test requests share. */
function useApp() {
  beforeAll(async () => {
    t = await testApp();
  });
  afterAll(async () => {
    await t.cleanup();
  });
}

const json = async (res: Response) => (await res.json()) as any;
const audits = (action: string) => t.ctx.db.query("SELECT * FROM audit_log WHERE action = ? ORDER BY id").all(action) as { actor_id: string | null; target_id: string | null; details: string | null }[];

describe("discovery metadata", () => {
  useApp();
  test("protected resource metadata at both URLs", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await t.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await json(res)).toEqual({
        resource: `${TEST_BASE_URL}/mcp`,
        authorization_servers: [TEST_BASE_URL],
        scopes_supported: ["read", "write"],
        bearer_methods_supported: ["header"],
        resource_name: "git-mcp",
      });
    }
  });

  test("authorization server metadata describes code flow with PKCE S256 for public clients", async () => {
    const res = await t.request("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const meta = await json(res);
    expect(meta).toMatchObject({
      issuer: TEST_BASE_URL,
      authorization_endpoint: `${TEST_BASE_URL}/oauth/authorize`,
      token_endpoint: `${TEST_BASE_URL}/oauth/token`,
      registration_endpoint: `${TEST_BASE_URL}/oauth/register`,
      revocation_endpoint: `${TEST_BASE_URL}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["read", "write"],
      authorization_response_iss_parameter_supported: true,
    });
    expect((await t.request("/.well-known/oauth-authorization-server/mcp")).status).toBe(200);
  });

  test("CORS preflight on the public OAuth endpoints", async () => {
    for (const path of ["/oauth/register", "/oauth/token", "/oauth/revoke", "/.well-known/oauth-authorization-server"]) {
      const res = await t.request(path, { method: "OPTIONS", headers: { Origin: "https://app.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    }
  });
});

describe("cross-origin clients", () => {
  useApp();

  test("answers to browser-based clients (success and failure) carry the CORS headers", async () => {
    const origin = { Origin: "https://app.example" };
    const registered = await t.request("/oauth/register", { method: "POST", headers: origin, body: JSON.stringify({ redirect_uris: ["https://app.example/cb"] }) });
    expect(registered.status).toBe(201);
    expect(registered.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const failed = await t.request("/oauth/token", { method: "POST", headers: { ...origin, "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=authorization_code" });
    expect(failed.status).toBe(400);
    expect(failed.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const metadata = await t.request("/.well-known/oauth-authorization-server", { headers: origin });
    expect(metadata.headers.get("Access-Control-Allow-Origin")).toBe("*");
    // The consent routes are not for other origins: no CORS headers, and a foreign Origin cannot drive them.
    const decision = await t.request("/oauth/authorize/decision", { method: "POST", headers: { ...origin, Cookie: t.user().sessionHeaders().Cookie }, body: JSON.stringify({ requestId: "x", approve: true }) });
    expect(decision.status).toBe(403);
    expect(decision.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("dynamic client registration", () => {
  useApp();
  const register = (body: unknown) => t.request("/oauth/register", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

  test("registers a public client and returns RFC 7591 metadata without a secret", async () => {
    const res = await register({
      client_name: "  Claude\u202e Code \n ",
      redirect_uris: ["http://localhost:54321/callback", "cursor://anysphere.cursor-retrieval/oauth/callback", "https://claude.ai/api/mcp/auth_callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_basic",
      scope: "read write",
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await json(res);
    expect(body.client_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.client_secret).toBeUndefined();
    expect(body).toMatchObject({
      client_name: "Claude Code",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "read write",
    });
    expect(body.redirect_uris).toHaveLength(3);
    expect(typeof body.client_id_issued_at).toBe("number");
    expect(audits("oauth.client_register").length).toBeGreaterThan(0);
  });

  test("rejects unsafe or malformed redirect URIs", async () => {
    const bad = [
      "http://example.com/callback", // plain http outside loopback
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "https://app.example/cb#fragment",
      "https://user:pass@app.example/cb",
      "https://app.example/*",
      "not a uri",
      "relative/path",
      "myapp:",
      "https://app.example/cb\nX: y",
    ];
    for (const uri of bad) {
      const res = await register({ redirect_uris: [uri] });
      expect({ uri, status: res.status, error: (await json(res)).error }).toEqual({ uri, status: 400, error: "invalid_redirect_uri" });
    }
    expect((await register({ redirect_uris: [] })).status).toBe(400);
    expect((await register({ redirect_uris: "https://app.example/cb" })).status).toBe(400);
    expect((await register({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://app.example/cb${i}`) })).status).toBe(400);
    expect((await register({ client_name: "x" })).status).toBe(400);
  });

  test("accepts https, loopback http and private-use schemes", async () => {
    for (const uri of ["https://app.example/cb", "http://127.0.0.1:1234/cb", "http://[::1]:5555/cb", "http://localhost/cb", "com.example.app:/oauth2redirect", "vscode://vscode.github-authentication/did-authenticate"]) {
      const res = await register({ redirect_uris: [uri] });
      expect({ uri, status: res.status }).toEqual({ uri, status: 201 });
    }
  });

  test("rejects metadata the server cannot honour", async () => {
    for (const extra of [{ grant_types: ["client_credentials"] }, { grant_types: ["refresh_token"] }, { response_types: ["token"] }, { client_name: 42 }]) {
      const res = await register({ redirect_uris: [REDIRECT], ...extra });
      expect({ extra, status: res.status, error: (await json(res)).error }).toEqual({ extra, status: 400, error: "invalid_client_metadata" });
    }
    expect((await register("{nope")).status).toBe(400);
    expect((await register("[]")).status).toBe(400);
  });

  test("falls back to a generic name and is not CSRF-checked (no cookies involved)", async () => {
    const res = await t.request("/oauth/register", { method: "POST", headers: { Origin: "https://elsewhere.example" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "\u0007\u0007" }) });
    expect(res.status).toBe(201);
    expect((await json(res)).client_name).toBe("MCP client");
  });

  test("registrations are rate limited per IP", async () => {
    const limited = await testApp();
    try {
      let last = 0;
      for (let i = 0; i < 61; i++)
        last = (await limited.request("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).status;
      expect(last).toBe(429);
    } finally {
      await limited.cleanup();
    }
  });
});

describe("authorization endpoint", () => {
  useApp();
  const base = (clientId: string, extra: Record<string, string | undefined> = {}) => {
    const { challenge } = pkce();
    return authorizeUrl({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s1", ...extra });
  };

  test("unknown client or unregistered redirect URI render an error page and never redirect", async () => {
    const client = await registerClient(t);
    for (const path of [
      base("00000000-0000-4000-8000-000000000000"),
      base(client.client_id, { redirect_uri: "http://127.0.0.1:8123/other" }),
      base(client.client_id, { redirect_uri: "https://evil.example/callback" }),
      base(client.client_id, { redirect_uri: undefined }),
      base("", {}),
    ]) {
      const res = await t.request(path);
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    }
    const page = await (await t.request(base(client.client_id, { redirect_uri: "https://evil.example/<script>" }))).text();
    expect(page).not.toContain("<script>");
  });

  test("request errors go back to the client with state and issuer", async () => {
    const client = await registerClient(t);
    const cases: [Record<string, string | undefined>, string][] = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge: "a".repeat(44) }, "invalid_request"],
      [{ code_challenge: "a".repeat(42) + "=" }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ scope: "read admin" }, "invalid_scope"],
      [{ scope: "admin" }, "invalid_scope"],
      [{ scope: "profile" }, "invalid_scope"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ state: "x".repeat(3000) }, "invalid_request"],
    ];
    for (const [extra, error] of cases) {
      const res = await t.request(base(client.client_id, extra), { headers: t.user().sessionHeaders() });
      expect(res.status).toBe(302);
      const location = new URL(res.headers.get("Location")!);
      expect({ extra, error: location.searchParams.get("error") }).toEqual({ extra, error });
      expect(location.origin + location.pathname).toBe(REDIRECT);
      expect(location.searchParams.get("iss")).toBe(TEST_BASE_URL);
      expect(location.searchParams.get("error_description")).toBeTruthy();
      if (!extra.state) expect(location.searchParams.get("state")).toBe("s1");
    }
  });

  test("repeated parameters are refused", async () => {
    const client = await registerClient(t);
    const res = await t.request(base(client.client_id) + "&scope=read&scope=write", { headers: t.user().sessionHeaders() });
    expect(new URL(res.headers.get("Location")!).searchParams.get("error")).toBe("invalid_request");
    const twice = await t.request(base(client.client_id) + `&redirect_uri=${encodeURIComponent("https://evil.example")}`);
    expect(twice.status).toBe(400);
  });

  test("anonymous callers are sent to sign in and come back to the same authorize URL", async () => {
    const client = await registerClient(t);
    const path = base(client.client_id, { scope: "read" });
    const res = await t.request(path);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location")!);
    expect(location.origin).toBe(TEST_BASE_URL);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("returnTo")).toBe(path);
    // A bearer token is not a browser session: it cannot start a consent either.
    const token = t.user();
    const viaToken = await t.request(path, { headers: token.headers });
    expect(new URL(viaToken.headers.get("Location")!).pathname).toBe("/login");
  });

  test("a signed-in user gets a pending request bound to them; scope defaults to read and write", async () => {
    const client = await registerClient(t);
    const alice = t.user();
    const res = await t.request(base(client.client_id), { headers: alice.sessionHeaders() });
    expect(res.status).toBe(302);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const location = new URL(res.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe(`${TEST_BASE_URL}/oauth/consent`);
    const id = location.searchParams.get("request")!;
    const info = await t.request(`/api/oauth/requests/${id}`, { headers: alice.sessionHeaders() });
    expect(info.status).toBe(200);
    const body = await json(info);
    expect(body).toMatchObject({ requestId: id, client: { id: client.client_id, name: "Test client", redirectUri: REDIRECT }, scopes: ["read", "write"], resource: `${TEST_BASE_URL}/mcp` });
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());
    // Another user cannot see (or hijack) it; anonymous and token callers cannot read it at all.
    const bob = t.user();
    expect((await t.request(`/api/oauth/requests/${id}`, { headers: bob.sessionHeaders() })).status).toBe(404);
    expect((await t.request(`/api/oauth/requests/${id}`)).status).toBe(401);
    expect((await t.request(`/api/oauth/requests/${id}`, { headers: alice.headers })).status).toBe(403);
    expect((await t.request("/api/oauth/requests/nonsense", { headers: alice.sessionHeaders() })).status).toBe(404);
    const stolen = await t.request("/oauth/authorize/decision", { method: "POST", headers: bob.sessionHeaders(), body: JSON.stringify({ requestId: id, approve: true }) });
    expect(stolen.status).toBe(404);
    // …and it is still alice's afterwards.
    expect((await t.request(`/api/oauth/requests/${id}`, { headers: alice.sessionHeaders() })).status).toBe(200);
  });

  test("a user's pending requests are bounded", async () => {
    const client = await registerClient(t);
    const alice = t.user();
    for (let i = 0; i < 25; i++) await t.request(base(client.client_id), { headers: alice.sessionHeaders() });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM oauth_requests WHERE user_id = ?").get(alice.user.id)).toEqual({ n: 20 });
  });

  test("a loopback redirect URI may use any port", async () => {
    const client = await registerClient(t, { redirect_uris: ["http://127.0.0.1/cb"] });
    const alice = t.user();
    const res = await t.request(base(client.client_id, { redirect_uri: "http://127.0.0.1:49152/cb" }), { headers: alice.sessionHeaders() });
    expect(new URL(res.headers.get("Location")!).pathname).toBe("/oauth/consent");
    const other = await t.request(base(client.client_id, { redirect_uri: "http://127.0.0.1:49152/other" }), { headers: alice.sessionHeaders() });
    expect(other.status).toBe(400);
    const host = await t.request(base(client.client_id, { redirect_uri: "http://localhost:49152/cb" }), { headers: alice.sessionHeaders() });
    expect(host.status).toBe(400);
  });

  test("a resource with a trailing slash is accepted", async () => {
    const client = await registerClient(t);
    const res = await t.request(base(client.client_id, { resource: `${TEST_BASE_URL}/mcp/` }), { headers: t.user().sessionHeaders() });
    expect(new URL(res.headers.get("Location")!).pathname).toBe("/oauth/consent");
  });
});

describe("consent decision", () => {
  useApp();
  const decide = (user: ReturnType<TestApp["user"]>, body: unknown, headers?: Record<string, string>) =>
    t.request("/oauth/authorize/decision", { method: "POST", headers: headers ?? user.sessionHeaders(), body: JSON.stringify(body) });
  async function pending(user: ReturnType<TestApp["user"]>, extra: Record<string, string | undefined> = {}) {
    const client = await registerClient(t);
    const { challenge } = pkce();
    const res = await t.request(
      authorizeUrl({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st-1", ...extra }),
      { headers: user.sessionHeaders() },
    );
    return { client, requestId: new URL(res.headers.get("Location")!).searchParams.get("request")! };
  }

  test("requires a session and the application origin; bearer tokens can never approve", async () => {
    const alice = t.user();
    const { requestId } = await pending(alice);
    expect((await t.request("/oauth/authorize/decision", { method: "POST", body: JSON.stringify({ requestId, approve: true }) })).status).toBe(403); // no Origin
    expect((await t.request("/oauth/authorize/decision", { method: "POST", headers: { Origin: TEST_BASE_URL }, body: JSON.stringify({ requestId, approve: true }) })).status).toBe(401);
    expect((await decide(alice, { requestId, approve: true }, alice.headers)).status).toBe(403);
    const { Cookie } = alice.sessionHeaders();
    expect((await decide(alice, { requestId, approve: true }, { Cookie })).status).toBe(403); // no Origin
    expect((await decide(alice, { requestId, approve: true }, { Cookie, Origin: "https://evil.example" })).status).toBe(403);
    // An OAuth access token (even with an admin user behind it) is not a session either.
    const admin = t.user({ role: "admin" });
    const { tokens } = await signInClient(t, admin);
    const { requestId: second } = await pending(admin);
    expect((await decide(admin, { requestId: second, approve: true }, { Authorization: `Bearer ${tokens.access_token}` })).status).toBe(403);
    // Nothing was consumed by the refused attempts.
    expect((await decide(alice, { requestId, approve: true })).status).toBe(200);
  });

  test("approve returns the code, state and issuer; the request is single use", async () => {
    const alice = t.user();
    const { requestId } = await pending(alice);
    const res = await decide(alice, { requestId, approve: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const redirect = new URL((await json(res)).redirectTo);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
    expect(redirect.searchParams.get("code")).toMatch(/^gmc_/);
    expect(redirect.searchParams.get("state")).toBe("st-1");
    expect(redirect.searchParams.get("iss")).toBe(TEST_BASE_URL);
    expect((await decide(alice, { requestId, approve: true })).status).toBe(404);
    expect((await t.request(`/api/oauth/requests/${requestId}`, { headers: alice.sessionHeaders() })).status).toBe(404);
    expect(audits("oauth.authorize").some((row) => row.actor_id === alice.user.id)).toBe(true);
  });

  test("custom-scheme and https redirect URIs receive the code the same way", async () => {
    const alice = t.user();
    for (const uri of ["cursor://anysphere.cursor-retrieval/oauth/callback", "com.example.app:/callback", "https://claude.ai/api/mcp/auth_callback?from=mcp"]) {
      const client = await registerClient(t, { redirect_uris: [uri] });
      const auth = await authorize(t, alice, { clientId: client.client_id, redirectUri: uri, state: "s p&c" });
      const redirect = new URL(auth.redirectTo);
      expect(auth.redirectTo.startsWith(uri.split("?")[0]!)).toBe(true);
      expect(redirect.searchParams.get("code")).toBe(auth.code);
      expect(redirect.searchParams.get("state")).toBe("s p&c");
      if (uri.includes("?")) expect(redirect.searchParams.get("from")).toBe("mcp");
      expect((await exchange(t, auth)).status).toBe(200);
    }
  });

  test("deny returns access_denied and consumes the request", async () => {
    const alice = t.user();
    const { requestId } = await pending(alice);
    const res = await decide(alice, { requestId, approve: false });
    expect(res.status).toBe(200);
    const redirect = new URL((await json(res)).redirectTo);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
    expect(redirect.searchParams.get("state")).toBe("st-1");
    expect((await decide(alice, { requestId, approve: true })).status).toBe(404);
    expect(audits("oauth.deny").some((row) => row.actor_id === alice.user.id)).toBe(true);
  });

  test("the user may narrow the scopes but never widen them", async () => {
    const alice = t.user();
    const narrowed = await pending(alice);
    const ok = await decide(alice, { requestId: narrowed.requestId, approve: true, scopes: ["read"] });
    expect(ok.status).toBe(200);
    const code = new URL((await json(ok)).redirectTo).searchParams.get("code")!;
    expect(code).toBeTruthy();
    const readOnly = await pending(alice, { scope: "read" });
    const widen = await decide(alice, { requestId: readOnly.requestId, approve: true, scopes: ["read", "write"] });
    expect(widen.status).toBe(400);
    // The refused attempt did not consume the request.
    expect((await decide(alice, { requestId: readOnly.requestId, approve: true, scopes: ["read"] })).status).toBe(200);
    const bad = await pending(alice);
    expect((await decide(alice, { requestId: bad.requestId, approve: true, scopes: ["admin"] })).status).toBe(400);
    expect((await decide(alice, { requestId: bad.requestId, approve: true, scopes: [] })).status).toBe(400);
  });

  test("expired requests are gone", async () => {
    const alice = t.user();
    const { requestId } = await pending(alice);
    t.ctx.db.query("UPDATE oauth_requests SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), requestId);
    expect((await t.request(`/api/oauth/requests/${requestId}`, { headers: alice.sessionHeaders() })).status).toBe(404);
    expect((await decide(alice, { requestId, approve: true })).status).toBe(404);
  });
});

describe("token endpoint: authorization code", () => {
  useApp();
  test("code + PKCE verifier become an access token and a rotating refresh token", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    const res = await exchange(t, auth);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Pragma")).toBe("no-cache");
    const tokens = await json(res);
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read write" });
    expect(tokens.access_token).toMatch(/^gmo_[A-Za-z0-9_-]{43}$/);
    expect(tokens.refresh_token).toMatch(/^gmr_[A-Za-z0-9_-]{43}$/);
    const verified = verifyApiToken(t.ctx.db, tokens.access_token)!;
    expect(verified.user.id).toBe(alice.user.id);
    expect(verified.row.source).toBe("oauth");
    expect(verified.row.oauth_client_id).toBe(client.client_id);
    expect(JSON.parse(verified.row.scopes)).toEqual(["read", "write"]);
    const lifetime = Date.parse(verified.row.expires_at!) - Date.now();
    expect(lifetime).toBeGreaterThan(3500_000);
    expect(lifetime).toBeLessThanOrEqual(3600_000);
    // Only hashes are stored.
    const stored = JSON.stringify(t.ctx.db.query("SELECT * FROM oauth_grants").all()) + JSON.stringify(t.ctx.db.query("SELECT * FROM oauth_codes").all());
    expect(stored).not.toContain(tokens.refresh_token);
    expect(stored).not.toContain(auth.code);
  });

  test("a wrong PKCE verifier fails and burns the code", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    const wrong = await exchange(t, auth, { code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect(await json(wrong)).toMatchObject({ error: "invalid_grant" });
    const retry = await exchange(t, auth);
    expect(retry.status).toBe(400);
    expect((await json(retry)).error).toBe("invalid_grant");
  });

  test("malformed or missing verifier, missing redirect_uri and non-form bodies are invalid requests", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    expect((await json(await exchange(t, auth, { code_verifier: "short" }))).error).toBe("invalid_request");
    expect((await json(await exchange(t, auth, { code_verifier: undefined }))).error).toBe("invalid_request");
    expect((await json(await exchange(t, auth, { redirect_uri: undefined }))).error).toBe("invalid_request");
    const asJson = await t.request("/oauth/token", { method: "POST", body: JSON.stringify({ grant_type: "authorization_code", client_id: client.client_id, code: auth.code }) });
    expect(asJson.status).toBe(400);
    expect((await json(asJson)).error).toBe("invalid_request");
    // None of those consumed the code.
    expect((await exchange(t, auth)).status).toBe(200);
  });

  test("redirect_uri must match the authorization request", async () => {
    const alice = t.user();
    const client = await registerClient(t, { redirect_uris: ["http://127.0.0.1/cb"] });
    const auth = await authorize(t, alice, { clientId: client.client_id, redirectUri: "http://127.0.0.1:5000/cb" });
    const res = await exchange(t, auth, { redirect_uri: "http://127.0.0.1:5001/cb" });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe("invalid_grant");
  });

  test("a code is bound to the client it was issued to", async () => {
    const alice = t.user();
    const a = await registerClient(t);
    const b = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: a.client_id });
    const res = await exchange(t, auth, { client_id: b.client_id });
    expect((await json(res)).error).toBe("invalid_grant");
  });

  test("unknown clients, unknown grant types and unknown codes", async () => {
    const client = await registerClient(t);
    const unknownClient = await tokenRequest(t, { grant_type: "authorization_code", client_id: "nope", code: "x" });
    expect(unknownClient.status).toBe(400);
    expect((await json(unknownClient)).error).toBe("invalid_client");
    expect((await json(await tokenRequest(t, { grant_type: "password", client_id: client.client_id }))).error).toBe("unsupported_grant_type");
    expect((await json(await tokenRequest(t, { grant_type: "client_credentials", client_id: client.client_id }))).error).toBe("unsupported_grant_type");
    const { verifier } = pkce();
    expect((await json(await tokenRequest(t, { grant_type: "authorization_code", client_id: client.client_id, code: "gmc_nothing", redirect_uri: REDIRECT, code_verifier: verifier }))).error).toBe("invalid_grant");
    expect((await json(await tokenRequest(t, { grant_type: "authorization_code", client_id: client.client_id, code: "x", redirect_uri: REDIRECT, code_verifier: verifier, resource: "https://other.example/mcp" }))).error).toBe("invalid_target");
  });

  test("codes expire after a minute", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    const row = t.ctx.db.query("SELECT * FROM oauth_codes ORDER BY created_at DESC LIMIT 1").get() as { created_at: string; expires_at: string };
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(60_000);
    t.ctx.db.query("UPDATE oauth_codes SET expires_at = ? WHERE code_hash = (SELECT code_hash FROM oauth_codes ORDER BY created_at DESC LIMIT 1)").run(new Date(Date.now() - 1).toISOString());
    const res = await exchange(t, auth);
    expect((await json(res)).error).toBe("invalid_grant");
  });

  test("reusing a code revokes the tokens it produced", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    const first = await json(await exchange(t, auth));
    expect(verifyApiToken(t.ctx.db, first.access_token)).not.toBeNull();
    const again = await exchange(t, auth);
    expect(again.status).toBe(400);
    expect((await json(again)).error).toBe("invalid_grant");
    expect(verifyApiToken(t.ctx.db, first.access_token)).toBeNull();
    const refresh = await tokenRequest(t, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: first.refresh_token });
    expect((await json(refresh)).error).toBe("invalid_grant");
    expect(audits("oauth.code_reuse").length).toBeGreaterThan(0);
  });

  test("resource must match when sent", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    const res = await exchange(t, auth, { resource: `${TEST_BASE_URL}/mcp` });
    expect(res.status).toBe(200);
  });

  test("scopes granted follow the consent: read only, or narrowed by the user", async () => {
    const alice = t.user();
    const readOnly = await signInClient(t, alice, { scope: "read" });
    expect(readOnly.tokens.scope).toBe("read");
    const narrowed = await signInClient(t, alice, { scopes: ["read"] });
    expect(narrowed.tokens.scope).toBe("read");
    const writeOnly = await signInClient(t, alice, { scope: "write" });
    expect(writeOnly.tokens.scope).toBe("read write"); // write needs read
  });

  test("a disabled user cannot redeem a code", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(alice.user.id);
    const res = await exchange(t, auth);
    expect((await json(res)).error).toBe("invalid_grant");
  });
});

describe("token endpoint: refresh tokens", () => {
  useApp();
  const refresh = (clientId: string, refreshToken: string, extra: Record<string, string | undefined> = {}) =>
    tokenRequest(t, { grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, ...extra });

  test("a refresh token rotates: new access and refresh tokens, the old refresh token is retired", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    const res = await refresh(client.client_id, tokens.refresh_token);
    expect(res.status).toBe(200);
    const next = await json(res);
    expect(next.access_token).not.toBe(tokens.access_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(next).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read write" });
    expect(verifyApiToken(t.ctx.db, next.access_token)).not.toBeNull();
    // The previous access token lives on until it expires.
    expect(verifyApiToken(t.ctx.db, tokens.access_token)).not.toBeNull();
    // The rotated chain keeps working.
    const third = await refresh(client.client_id, next.refresh_token);
    expect(third.status).toBe(200);
  });

  /** Makes the rotation of every retired refresh token of the user older than the grace period. */
  const ageRotations = (userId: string, ms = 31_000) => t.ctx.db.query("UPDATE oauth_grants SET rotated_at = ? WHERE user_id = ? AND rotated_at IS NOT NULL").run(new Date(Date.now() - ms).toISOString(), userId);

  test("reusing a retired refresh token revokes the whole family", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    const next = await json(await refresh(client.client_id, tokens.refresh_token));
    const newest = await json(await refresh(client.client_id, next.refresh_token));
    ageRotations(alice.user.id); // long ago: no longer a race between requests of one client
    // A thief (or a replaying client) presents the first refresh token again.
    const replay = await refresh(client.client_id, tokens.refresh_token);
    expect(replay.status).toBe(400);
    expect((await json(replay)).error).toBe("invalid_grant");
    for (const token of [tokens.access_token, next.access_token, newest.access_token]) expect(verifyApiToken(t.ctx.db, token)).toBeNull();
    // Even the newest refresh token is dead now: the user must authorize again.
    expect((await json(await refresh(client.client_id, newest.refresh_token))).error).toBe("invalid_grant");
    expect(audits("oauth.refresh_reuse").length).toBeGreaterThan(0);
    // The other authorizations of the same user are untouched.
    const other = await signInClient(t, alice);
    expect(verifyApiToken(t.ctx.db, other.tokens.access_token)).not.toBeNull();
  });

  test("a refresh token that was just rotated may be replayed for a moment: parallel refreshes and lost responses", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    // Three requests with an expired access token refresh at the same time with the same refresh token.
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => refresh(client.client_id, tokens.refresh_token)));
    for (const res of [a!, b!, c!]) expect(res.status).toBe(200);
    const results = [await json(a!), await json(b!), await json(c!)];
    expect(new Set(results.map((r) => r.refresh_token)).size).toBe(3);
    for (const result of results) {
      expect(verifyApiToken(t.ctx.db, result.access_token)).not.toBeNull();
      expect(result.scope).toBe("read write");
    }
    expect(audits("oauth.refresh_replay").filter((row) => row.actor_id === alice.user.id)).toHaveLength(2);
    // Every one of them continues independently.
    expect((await refresh(client.client_id, results[1]!.refresh_token)).status).toBe(200);
    expect((await refresh(client.client_id, results[2]!.refresh_token)).status).toBe(200);
    // …but the original token cannot be used without limit: a fourth replay is a reuse, and everything is revoked.
    const fourth = await refresh(client.client_id, tokens.refresh_token);
    expect(fourth.status).toBe(200);
    const fifth = await refresh(client.client_id, tokens.refresh_token);
    expect(fifth.status).toBe(400);
    expect((await json(fifth)).error).toBe("invalid_grant");
    for (const result of results) expect(verifyApiToken(t.ctx.db, result.access_token)).toBeNull();
    expect((await refresh(client.client_id, results[0]!.refresh_token)).status).toBe(400);
  });

  test("a replay after the grace period is a reuse; a replay is checked like any refresh (scope, client, user)", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    expect((await refresh(client.client_id, tokens.refresh_token)).status).toBe(200);
    // Narrowing still works on a replay, widening does not, and another client's replay is just an unknown token.
    const narrowed = await refresh(client.client_id, tokens.refresh_token, { scope: "read" });
    expect(narrowed.status).toBe(200);
    expect((await json(narrowed)).scope).toBe("read");
    const other = await registerClient(t);
    expect((await json(await refresh(other.client_id, tokens.refresh_token))).error).toBe("invalid_grant");
    ageRotations(alice.user.id, 29_000);
    expect((await refresh(client.client_id, tokens.refresh_token)).status).toBe(200); // still inside the 30 seconds
    ageRotations(alice.user.id, 31_000);
    expect((await refresh(client.client_id, tokens.refresh_token)).status).toBe(400);
    expect(audits("oauth.refresh_reuse").some((row) => row.actor_id === alice.user.id)).toBe(true);
    // A disabled user cannot use the grace period either.
    const bob = t.user();
    const second = await signInClient(t, bob);
    await refresh(second.client.client_id, second.tokens.refresh_token);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(bob.user.id);
    expect((await json(await refresh(second.client.client_id, second.tokens.refresh_token))).error).toBe("invalid_grant");
  });

  test("the refresh token is bound to its client", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    const other = await registerClient(t);
    const res = await refresh(other.client_id, tokens.refresh_token);
    expect((await json(res)).error).toBe("invalid_grant");
    // That was not a reuse by the owner: the chain is intact for the client it belongs to.
    expect(verifyApiToken(t.ctx.db, tokens.access_token)).not.toBeNull();
    expect((await refresh(client.client_id, tokens.refresh_token)).status).toBe(200);
  });

  test("scope can be narrowed on refresh but not widened", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    const narrowed = await refresh(client.client_id, tokens.refresh_token, { scope: "read" });
    expect(narrowed.status).toBe(200);
    const next = await json(narrowed);
    expect(next.scope).toBe("read");
    expect(JSON.parse(verifyApiToken(t.ctx.db, next.access_token)!.row.scopes)).toEqual(["read"]);
    const widen = await refresh(client.client_id, next.refresh_token, { scope: "read write" });
    expect(widen.status).toBe(400);
    expect((await json(widen)).error).toBe("invalid_scope");
    expect((await json(await refresh(client.client_id, next.refresh_token, { scope: "admin" }))).error).toBe("invalid_scope");
    // The refused attempts did not retire the token.
    expect((await refresh(client.client_id, next.refresh_token)).status).toBe(200);
  });

  test("expired refresh tokens and disabled users", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    t.ctx.db.query("UPDATE oauth_grants SET expires_at = ? WHERE user_id = ?").run(new Date(Date.now() - 1).toISOString(), alice.user.id);
    expect((await json(await refresh(client.client_id, tokens.refresh_token))).error).toBe("invalid_grant");

    const bob = t.user();
    const second = await signInClient(t, bob);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(bob.user.id);
    expect((await json(await refresh(second.client.client_id, second.tokens.refresh_token))).error).toBe("invalid_grant");
    expect(verifyApiToken(t.ctx.db, second.tokens.access_token)).toBeNull();
  });

  test("refresh tokens never outlive 180 days from the authorization", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    const started = Date.now() - 175 * 24 * 3600_000;
    t.ctx.db.query("UPDATE oauth_grants SET created_at = ? WHERE user_id = ?").run(new Date(started).toISOString(), alice.user.id);
    const next = await json(await refresh(client.client_id, tokens.refresh_token));
    const row = t.ctx.db.query("SELECT expires_at FROM oauth_grants WHERE user_id = ? AND rotated_at IS NULL").get(alice.user.id) as { expires_at: string };
    expect(Date.parse(row.expires_at)).toBeLessThanOrEqual(started + 180 * 24 * 3600_000 + 1000);
    expect(next.refresh_token).toBeTruthy();
  });
});

describe("OAuth tokens never get admin", () => {
  useApp();
  test("an administrator's OAuth token carries at most read and write", async () => {
    const admin = t.user({ role: "admin" });
    const { tokens } = await signInClient(t, admin);
    const verified = verifyApiToken(t.ctx.db, tokens.access_token)!;
    expect(verified.user.role).toBe("admin");
    expect(JSON.parse(verified.row.scopes)).toEqual(["read", "write"]);
    expect(tokens.scope).toBe("read write");
    // /api/admin needs the admin scope: refused (403) whatever else exists behind it.
    const res = await t.request("/api/admin/users", { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    expect([403, 404]).toContain(res.status);
    expect(res.status === 404 || (await json(res)).error.code === "forbidden").toBe(true);
  });
});

describe("revocation", () => {
  useApp();
  const revoke = (form: Record<string, string>) => t.request("/oauth/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });

  test("revoking a refresh token revokes its family and the access tokens issued from it", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    const next = await json(await tokenRequest(t, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token }));
    const res = await revoke({ token: next.refresh_token, client_id: client.client_id, token_type_hint: "refresh_token" });
    expect(res.status).toBe(200);
    expect(verifyApiToken(t.ctx.db, tokens.access_token)).toBeNull();
    expect(verifyApiToken(t.ctx.db, next.access_token)).toBeNull();
    expect((await json(await tokenRequest(t, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: next.refresh_token }))).error).toBe("invalid_grant");
    expect(audits("oauth.token_revoke").some((row) => row.actor_id === alice.user.id)).toBe(true);
  });

  test("revoking an access token revokes only that token", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    expect((await revoke({ token: tokens.access_token, client_id: client.client_id })).status).toBe(200);
    expect(verifyApiToken(t.ctx.db, tokens.access_token)).toBeNull();
    const next = await tokenRequest(t, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token });
    expect(next.status).toBe(200);
  });

  test("other clients' tokens, unknown tokens and bad requests", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    const other = await registerClient(t);
    expect((await revoke({ token: tokens.refresh_token, client_id: other.client_id })).status).toBe(200);
    expect(verifyApiToken(t.ctx.db, tokens.access_token)).not.toBeNull();
    expect((await revoke({ token: "gmr_unknown", client_id: client.client_id })).status).toBe(200);
    expect((await json(await revoke({ token: tokens.refresh_token, client_id: "nope" }))).error).toBe("invalid_client");
    expect((await json(await revoke({ client_id: client.client_id }))).error).toBe("invalid_request");
    expect((await json(await revoke({ token: "x", client_id: client.client_id, token_type_hint: "id_token" }))).error).toBe("unsupported_token_type");
    // A personal token cannot be revoked through the OAuth endpoint.
    const personal = t.user();
    expect((await revoke({ token: personal.token, client_id: client.client_id })).status).toBe(200);
    expect(verifyApiToken(t.ctx.db, personal.token)).not.toBeNull();
  });
});

describe("authorized apps", () => {
  useApp();
  test("list, then revoke an app: its tokens and refresh tokens stop working", async () => {
    const alice = t.user();
    const bob = t.user();
    const first = await signInClient(t, alice, { name: "Claude Code" });
    const second = await signInClient(t, alice, { name: "Cursor", scope: "read" });
    await signInClient(t, bob, { name: "Bob's app" });
    const list = await t.request("/api/me/apps", { headers: alice.sessionHeaders() });
    expect(list.status).toBe(200);
    expect(list.headers.get("Cache-Control")).toBe("no-store");
    const { apps } = await json(list);
    expect(apps.map((app: any) => app.clientName).sort()).toEqual(["Claude Code", "Cursor"]);
    const code = apps.find((app: any) => app.clientName === "Claude Code");
    expect(code).toMatchObject({ clientId: first.client.client_id, scopes: ["read", "write"], lastUsedAt: null });
    expect(Date.parse(code.authorizedAt)).toBeLessThanOrEqual(Date.now());
    expect(apps.find((app: any) => app.clientName === "Cursor").scopes).toEqual(["read"]);

    // Using the token marks the app as used.
    verifyApiToken(t.ctx.db, first.tokens.access_token);
    t.ctx.db.query("UPDATE api_tokens SET last_used_at = ? WHERE oauth_client_id = ?").run(new Date().toISOString(), first.client.client_id);
    const used = (await json(await t.request("/api/me/apps", { headers: alice.sessionHeaders() }))).apps.find((app: any) => app.clientName === "Claude Code");
    expect(used.lastUsedAt).not.toBeNull();

    // Bob cannot revoke Alice's app; sessions only.
    expect((await t.request(`/api/me/apps/${first.client.client_id}`, { method: "DELETE", headers: bob.sessionHeaders() })).status).toBe(404);
    expect((await t.request(`/api/me/apps/${first.client.client_id}`, { method: "DELETE", headers: alice.headers })).status).toBe(403);
    expect((await t.request("/api/me/apps", { headers: alice.headers })).status).toBe(403);
    expect((await t.request("/api/me/apps")).status).toBe(401);
    expect((await t.request(`/api/me/apps/${first.client.client_id}`, { method: "DELETE", headers: { Cookie: alice.sessionHeaders().Cookie } })).status).toBe(403); // CSRF: no Origin

    const del = await t.request(`/api/me/apps/${first.client.client_id}`, { method: "DELETE", headers: alice.sessionHeaders() });
    expect(del.status).toBe(204);
    expect(verifyApiToken(t.ctx.db, first.tokens.access_token)).toBeNull();
    expect((await json(await tokenRequest(t, { grant_type: "refresh_token", client_id: first.client.client_id, refresh_token: first.tokens.refresh_token }))).error).toBe("invalid_grant");
    // The other app is untouched and the list shrinks.
    expect(verifyApiToken(t.ctx.db, second.tokens.access_token)).not.toBeNull();
    expect((await json(await t.request("/api/me/apps", { headers: alice.sessionHeaders() }))).apps.map((app: any) => app.clientName)).toEqual(["Cursor"]);
    expect((await t.request(`/api/me/apps/${first.client.client_id}`, { method: "DELETE", headers: alice.sessionHeaders() })).status).toBe(404);
    expect((await t.request("/api/me/apps/not-a-uuid", { method: "DELETE", headers: alice.sessionHeaders() })).status).toBe(404);
    expect(audits("oauth.app_revoke").some((row) => row.actor_id === alice.user.id && row.target_id === first.client.client_id)).toBe(true);
  });

  test("revoking an app drops its open codes and pending requests too", async () => {
    const alice = t.user();
    const client = await registerClient(t);
    const auth = await authorize(t, alice, { clientId: client.client_id });
    await t.request(authorizeUrl({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256" }), { headers: alice.sessionHeaders() });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM oauth_requests WHERE user_id = ?").get(alice.user.id)).toEqual({ n: 1 });
    // No grant yet, but the user can still cut the app off before it redeems the code.
    expect((await t.request(`/api/me/apps/${client.client_id}`, { method: "DELETE", headers: alice.sessionHeaders() })).status).toBe(204);
    expect((await json(await exchange(t, auth))).error).toBe("invalid_grant");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM oauth_requests WHERE user_id = ?").get(alice.user.id)).toEqual({ n: 0 });
    expect((await t.request(`/api/me/apps/${client.client_id}`, { method: "DELETE", headers: alice.sessionHeaders() })).status).toBe(404);
  });

  test("authorizing again after revocation works", async () => {
    const alice = t.user();
    const { client } = await signInClient(t, alice);
    await t.request(`/api/me/apps/${client.client_id}`, { method: "DELETE", headers: alice.sessionHeaders() });
    const auth = await authorize(t, alice, { clientId: client.client_id });
    expect((await exchange(t, auth)).status).toBe(200);
    expect((await json(await t.request("/api/me/apps", { headers: alice.sessionHeaders() }))).apps).toHaveLength(1);
  });
});

describe("maintenance", () => {
  useApp();
  test("purges expired requests, spent codes, dead grants and unused clients", async () => {
    const m = await testApp();
    try {
      const { purgeOAuth } = await import("./oauth-store");
      const alice = m.user();
      const used = await signInClient(m, alice);
      const unused = await registerClient(m);
      const stale = await registerClient(m);
      const db = m.ctx.db;
      const past = (ms: number) => new Date(Date.now() - ms).toISOString();
      db.query("UPDATE oauth_clients SET created_at = ? WHERE id = ?").run(past(8 * 86_400_000), stale.client_id);
      await m.request(authorizeUrl({ response_type: "code", client_id: unused.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256" }), { headers: alice.sessionHeaders() });
      db.query("UPDATE oauth_requests SET expires_at = ?").run(past(1000));
      db.query("UPDATE oauth_codes SET expires_at = ?").run(past(2 * 86_400_000));
      purgeOAuth(db);
      expect(db.query("SELECT count(*) AS n FROM oauth_requests").get()).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM oauth_codes").get()).toEqual({ n: 0 });
      const ids = (db.query("SELECT id FROM oauth_clients").all() as { id: string }[]).map((row) => row.id);
      expect(ids).toContain(used.client.client_id);
      expect(ids).toContain(unused.client_id); // registered a moment ago
      expect(ids).not.toContain(stale.client_id);
      // A grant that expired a while ago, with its dead access tokens.
      db.query("UPDATE oauth_grants SET expires_at = ?").run(past(8 * 86_400_000));
      db.query("UPDATE api_tokens SET expires_at = ? WHERE source = 'oauth'").run(past(8 * 86_400_000));
      purgeOAuth(db);
      expect(db.query("SELECT count(*) AS n FROM oauth_grants").get()).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM api_tokens WHERE source = 'oauth'").get()).toEqual({ n: 0 });
    } finally {
      await m.cleanup();
    }
  });
});
