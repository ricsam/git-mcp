import { describe, expect, test } from "bun:test";
import { normalizeScopes, parseScopeParam, pkceChallenge } from "./oauth-store";
import { RateLimiter } from "./ratelimit";
import { redirectUriMatches, validateRedirectUri } from "./redirect-uri";
import { cleanClientName, parseRegistration } from "./registration";
import { RestError, createRestClient, queryString } from "./rest";

describe("redirect URIs", () => {
  const ok = (uri: string) => expect(validateRedirectUri(uri)).toEqual({ ok: true, uri });
  const bad = (uri: unknown) => expect(validateRedirectUri(uri).ok).toBe(false);

  test("accepted forms", () => {
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://app.example/cb?x=1",
      "http://localhost:6274/oauth/callback",
      "http://127.0.0.1/cb",
      "http://[::1]:8080/cb",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
      "vscode://vscode.github-authentication/did-authenticate",
      "com.example.app:/oauth2redirect",
      "myapp://callback",
    ])
      ok(uri);
  });

  test("rejected forms", () => {
    for (const uri of [
      "http://example.com/cb",
      "http://localhost.evil.example/cb",
      "http://127.0.0.1.evil.example/cb",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html;base64,AAAA",
      "file:///etc/passwd",
      "blob:https://app.example/uuid",
      "ftp://app.example/cb",
      "wss://app.example/cb",
      "https://app.example/cb#frag",
      "https://user@app.example/cb",
      "https://user:pw@app.example/cb",
      "https://app.example/*",
      "https://",
      "//app.example/cb",
      "/relative",
      "myapp:",
      "myapp:/",
      "",
      " https://app.example/cb",
      "https://app.example/c b",
      "https://app.example/cb\n",
      "https://app.example/\\cb",
      "https://app.example/" + "a".repeat(3000),
      42,
      null,
      undefined,
    ])
      bad(uri);
  });

  test("matching is exact, except for the port of loopback http URIs", () => {
    const registered = ["https://app.example/cb", "http://127.0.0.1/cb", "http://localhost:3000/cb?x=1", "cursor://a.b/c"];
    expect(redirectUriMatches(registered, "https://app.example/cb")).toBe(true);
    expect(redirectUriMatches(registered, "https://app.example/cb/")).toBe(false);
    expect(redirectUriMatches(registered, "https://app.example:444/cb")).toBe(false);
    expect(redirectUriMatches(registered, "https://APP.example/cb")).toBe(false); // plain string comparison, as RFC 6749 and 3986 6.2.1 prescribe
    expect(redirectUriMatches(registered, "http://127.0.0.1:50000/cb")).toBe(true);
    expect(redirectUriMatches(registered, "http://127.0.0.1:50000/other")).toBe(false);
    expect(redirectUriMatches(registered, "http://localhost:1/cb?x=1")).toBe(true);
    expect(redirectUriMatches(registered, "http://localhost:1/cb")).toBe(false);
    expect(redirectUriMatches(registered, "http://[::1]:5/cb")).toBe(false);
    expect(redirectUriMatches(registered, "https://127.0.0.1:50000/cb")).toBe(false);
    expect(redirectUriMatches(registered, "cursor://a.b/c")).toBe(true);
    expect(redirectUriMatches(registered, "cursor://a.b/d")).toBe(false);
    expect(redirectUriMatches(registered, "not a url")).toBe(false);
    expect(redirectUriMatches([], "https://app.example/cb")).toBe(false);
  });
});

describe("client registration", () => {
  test("names are one clean line", () => {
    expect(cleanClientName("  Claude\n\tCode  ")).toBe("Claude Code");
    expect(cleanClientName("evil\u202Egnp.exe")).toBe("evil gnp.exe");
    expect(cleanClientName("\u0000\u0001")).toBe("MCP client");
    expect(cleanClientName(undefined)).toBe("MCP client");
    expect(cleanClientName("x".repeat(500))).toHaveLength(100);
    expect(cleanClientName("Cafe\u0301")).toBe("Caf\u00e9");
  });

  test("parseRegistration normalises metadata and drops duplicates", () => {
    const parsed = parseRegistration({
      client_name: "Tool",
      redirect_uris: ["https://a.example/cb", "https://a.example/cb"],
      client_uri: "https://a.example",
      software_id: "tool",
      logo_uri: "https://a.example/logo.png",
      unknown_field: { nested: true },
    });
    expect(parsed).toEqual({ ok: true, value: { name: "Tool", redirectUris: ["https://a.example/cb"], metadata: { client_uri: "https://a.example", software_id: "tool" } } });
    expect(parseRegistration({ redirect_uris: ["https://a.example/cb"], client_uri: "javascript:alert(1)" })).toMatchObject({ ok: true, value: { metadata: {} } });
    expect(parseRegistration(null)).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(parseRegistration({})).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(parseRegistration({ redirect_uris: [1] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
  });
});

describe("scopes and PKCE", () => {
  test("scope parameters", () => {
    expect(parseScopeParam(null)).toEqual(["read", "write"]);
    expect(parseScopeParam("")).toEqual(["read", "write"]);
    expect(parseScopeParam("read")).toEqual(["read"]);
    expect(parseScopeParam("write")).toEqual(["read", "write"]);
    expect(parseScopeParam("write  read")).toEqual(["read", "write"]);
    expect(parseScopeParam("read admin")).toBeNull();
    expect(parseScopeParam("admin")).toBeNull();
    expect(parseScopeParam("openid")).toBeNull();
    expect(normalizeScopes(["write"])).toEqual(["read", "write"]);
    expect(normalizeScopes(["admin", "read"] as string[])).toEqual(["read"]); // admin can never survive
  });

  test("the RFC 7636 example", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("rate limiter", () => {
  test("a fixed window per key", () => {
    const limiter = new RateLimiter(3, 1000);
    expect([1, 2, 3].map(() => limiter.hit("a", 0).ok)).toEqual([true, true, true]);
    const blocked = limiter.hit("a", 500);
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfter).toBe(1);
    expect(limiter.hit("b", 500).ok).toBe(true);
    expect(limiter.hit("a", 1001).ok).toBe(true); // a new window
  });
});

describe("REST helpers", () => {
  test("queryString skips empty values", () => {
    expect(queryString({ a: "1", b: undefined, c: null, d: "", e: 0, f: false })).toBe("?a=1&e=0&f=false");
    expect(queryString(undefined)).toBe("");
    expect(queryString({})).toBe("");
    expect(queryString({ q: "a b&c" })).toBe("?q=a+b%26c");
  });
});

describe("the in-process REST client", () => {
  type Seen = { path: string; init: RequestInit; env: unknown };
  const fakeApp = (respond: (seen: Seen) => Response) => {
    const seen: Seen[] = [];
    const app = {
      request: async (path: string, init: RequestInit, env: unknown) => {
        const entry = { path, init, env };
        seen.push(entry);
        return respond(entry);
      },
    };
    return { app: app as never, seen };
  };

  test("only the caller's own bearer is sent: cookies, Origin and Host never are, JSON gets its content type", async () => {
    const { app, seen } = fakeApp(() => Response.json({ ok: true }));
    const rest = createRestClient(app, { authorization: "Bearer gmp_token", env: { remoteAddress: "203.0.113.9" }, forwardedFor: "198.51.100.1" });
    const result = await rest.json<{ ok: boolean }>("POST", "/api/repos/a/b/branches", { json: { name: "x" }, query: { q: "a b", skip: undefined }, headers: { Cookie: "gm_session=stolen", Origin: "https://evil.example", Authorization: "Bearer other" } });
    expect(result).toEqual({ ok: true });
    const call = seen[0]!;
    expect(call.path).toBe("/api/repos/a/b/branches?q=a+b");
    expect(call.init.method).toBe("POST");
    expect(call.init.body).toBe('{"name":"x"}');
    const headers = new Headers(call.init.headers);
    expect(headers.get("Authorization")).toBe("Bearer gmp_token"); // the caller's, whatever a tool passed
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("X-Forwarded-For")).toBe("198.51.100.1");
    expect(call.env).toEqual({ remoteAddress: "203.0.113.9" });
  });

  test("API errors become RestErrors with their code, message and details; other failures fall back to the status", async () => {
    const { app } = fakeApp(({ path }) =>
      path.includes("json") ? Response.json({ error: { code: "precondition_failed", message: "Blocked", details: { blockers: ["x"] } } }, { status: 412 }) : new Response("<html>bad gateway</html>", { status: 502 }),
    );
    const rest = createRestClient(app, { authorization: "Bearer t", env: {} });
    const api = await rest.request("GET", "/json").catch((error) => error);
    expect(api).toBeInstanceOf(RestError);
    expect(api).toMatchObject({ status: 412, code: "precondition_failed", message: "Blocked", details: { blockers: ["x"] } });
    const other = await rest.json("GET", "/html").catch((error) => error);
    expect(other).toMatchObject({ status: 502, code: "unknown", message: "Request failed with status 502" });
  });

  test("204 answers are undefined, text bodies stay streams", async () => {
    const { app } = fakeApp(({ path }) => (path === "/none" ? new Response(null, { status: 204 }) : new Response("raw bytes")));
    const rest = createRestClient(app, { authorization: "Bearer t", env: {} });
    expect(await rest.json("DELETE", "/none")).toBeUndefined();
    expect(await (await rest.request("GET", "/raw")).text()).toBe("raw bytes");
  });
});
