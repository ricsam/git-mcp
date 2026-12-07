/**
 * The official MCP SDK client against a real HTTP server (Bun.serve): discovery, dynamic client registration, the
 * browser sign-in and consent, the code exchange with PKCE, token refresh with rotation, revocation, and the tools.
 * This is what Claude Code, Cursor and other clients do, with the same library.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { SESSION_COOKIE } from "../../shared/brand";
import type { RepoRow } from "../repos-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";

let t: TestApp;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let handler: (request: Request, remoteAddress: string) => Response | Promise<Response> = () => new Response("starting", { status: 503 });
let alice: TestUser;
let bob: TestUser;
let repo: RepoRow;

beforeAll(async () => {
  // The server must listen before the app exists: BASE_URL (the OAuth issuer and resource) is its own address.
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, srv) => handler(request, srv.requestIP(request)?.address ?? "127.0.0.1") });
  baseUrl = `http://127.0.0.1:${server.port}`;
  t = await testApp({ BASE_URL: baseUrl });
  handler = (request, remoteAddress) => t.app.fetch(request, { remoteAddress });
  alice = t.user({ name: "Alice SDK", handle: "alice" });
  bob = t.user({ name: "Bob SDK", handle: "bob" });
  repo = await t.repo({ owner: alice, name: "demo", visibility: "private", init: true });
  await t.commit(repo, { branch: "main", files: { "hello.txt": "hello from git\n" }, message: "Add hello" });
});

afterAll(async () => {
  server.stop(true);
  await t.cleanup();
});

/** An OAuth client the way a desktop app implements it: in memory, redirecting to a loopback callback. */
class TestProvider implements OAuthClientProvider {
  redirectUrl = "http://127.0.0.1:8765/callback";
  authorizationUrl: URL | null = null;
  private info: any;
  private saved: any;
  private verifier = "";
  readonly savedTokens: any[] = [];
  constructor(private scope: string) {}
  get clientMetadata() {
    return {
      client_name: "SDK test client",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: this.scope,
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: unknown) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: any) {
    this.saved = tokens;
    this.savedTokens.push(tokens);
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  /** The server says the credentials are no longer valid: forget them, so that the user is asked again. */
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "tokens") this.saved = undefined;
    if (scope === "all" || scope === "client") this.info = undefined;
  }
  codeVerifier() {
    return this.verifier;
  }
}

/** What the user does in the browser: opens the authorization URL, is already signed in, sees the consent page and approves. */
async function approveInBrowser(user: TestUser, url: URL, options: { scopes?: string[]; approve?: boolean } = {}): Promise<URL> {
  const cookie = user.sessionHeaders().Cookie;
  const authorize = await fetch(url, { headers: { Cookie: cookie }, redirect: "manual" });
  expect(authorize.status).toBe(302);
  const consent = new URL(authorize.headers.get("Location")!);
  expect(consent.pathname).toBe("/oauth/consent");
  const requestId = consent.searchParams.get("request")!;
  const info = await (await fetch(`${baseUrl}/api/oauth/requests/${requestId}`, { headers: { Cookie: cookie } })).json();
  expect(info.client.name).toBe("SDK test client");
  expect(info.resource).toBe(`${baseUrl}/mcp`);
  const decision = await fetch(`${baseUrl}/oauth/authorize/decision`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, approve: options.approve ?? true, scopes: options.scopes }),
  });
  expect(decision.status).toBe(200);
  return new URL(((await decision.json()) as { redirectTo: string }).redirectTo);
}

/** Connects like a client does: the first attempt is refused, the user signs in, the second attempt works. */
async function connect(provider: TestProvider, user: TestUser, options: { scopes?: string[] } = {}) {
  const url = new URL(`${baseUrl}/mcp`);
  const first = new Client({ name: "sdk-test", version: "1.0.0" });
  await expect(first.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }))).rejects.toBeInstanceOf(UnauthorizedError);
  expect(provider.authorizationUrl).not.toBeNull();
  const redirected = await approveInBrowser(user, provider.authorizationUrl!, options);
  const transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
  await transport.finishAuth(redirected.searchParams.get("code")!, redirected.searchParams.get("iss") ?? undefined);
  const client = new Client({ name: "sdk-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  return client;
}

const textOf = (result: { content: { type: string; text?: string }[] }) => (result.content[0] as { text: string }).text;

describe("the official SDK client", () => {
  test("discovers, registers, signs in through the consent step and uses the tools", async () => {
    const provider = new TestProvider("read write");
    const client = await connect(provider, alice);
    // What the SDK discovered and registered.
    const authorize = provider.authorizationUrl!;
    expect(authorize.origin + authorize.pathname).toBe(`${baseUrl}/oauth/authorize`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("resource")).toBe(`${baseUrl}/mcp`);
    expect(provider.clientInformation().client_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(provider.tokens().access_token).toMatch(/^gmo_/);
    expect(provider.tokens().refresh_token).toMatch(/^gmr_/);
    expect(provider.tokens().scope).toBe("read write");

    expect(client.getServerVersion()?.name).toBe("git-mcp");
    expect(client.getInstructions()).toContain("owner/name");
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain("commit_files");
    expect(tools).toContain("read_file");

    const who = await client.callTool({ name: "whoami", arguments: {} });
    expect(textOf(who as never)).toContain("You are Alice SDK (@alice)");
    expect((who as any).structuredContent.canWrite).toBe(true);
    const file = await client.callTool({ name: "read_file", arguments: { repo: "alice/demo", path: "hello.txt" } });
    expect(textOf(file as never)).toContain("1\thello from git");
    // The grant shows up in the user's authorized apps; the token is the user's, nobody else's.
    const apps = await (await fetch(`${baseUrl}/api/me/apps`, { headers: { Cookie: alice.sessionHeaders().Cookie } })).json();
    expect(apps.apps.map((app: any) => app.clientName)).toContain("SDK test client");
    const otherView = (await client.callTool({ name: "list_repositories", arguments: {} })) as any;
    expect(otherView.structuredContent.repositories.map((r: any) => r.fullName)).toEqual(["alice/demo"]);
    await client.close();
  });

  test("a token that expired is renewed with the refresh token, which rotates", async () => {
    const provider = new TestProvider("read write");
    const client = await connect(provider, alice);
    const before = provider.tokens();
    // The access token expires (the clock is the database's): the next request is a 401, the SDK refreshes and retries.
    t.ctx.db.query("UPDATE api_tokens SET expires_at = ? WHERE oauth_client_id = ?").run(new Date(Date.now() - 1000).toISOString(), provider.clientInformation().client_id);
    const who = await client.callTool({ name: "whoami", arguments: {} });
    expect(textOf(who as never)).toContain("Alice SDK");
    const after = provider.tokens();
    expect(after.access_token).not.toBe(before.access_token);
    expect(after.refresh_token).not.toBe(before.refresh_token);
    expect(provider.savedTokens.length).toBeGreaterThanOrEqual(2);
    await client.close();
  });

  test("a read-only grant: the user narrows the request on the consent page and the client sees only read tools", async () => {
    const provider = new TestProvider("read write");
    const client = await connect(provider, bob, { scopes: ["read"] });
    expect(provider.tokens().scope).toBe("read");
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain("list_repositories");
    expect(tools).not.toContain("commit_files");
    expect(tools).not.toContain("merge_change");
    expect(client.getInstructions()).toContain("read-only");
    expect(textOf((await client.callTool({ name: "whoami", arguments: {} })) as never)).toContain("read-only");
    // Even a forged call by name does nothing: the server does not have the tool.
    await expect(client.callTool({ name: "create_branch", arguments: { repo: "alice/demo", name: "x" } })).rejects.toThrow(/create_branch/);
    expect((await alice.json("/api/repos/alice/demo/branches")).items.map((branch: any) => branch.name)).toEqual(["main"]);
    await client.close();
  });

  test("denying the request sends access_denied back to the client", async () => {
    const provider = new TestProvider("read");
    const first = new Client({ name: "sdk-test", version: "1.0.0" });
    await expect(first.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { authProvider: provider }))).rejects.toBeInstanceOf(UnauthorizedError);
    const redirected = await approveInBrowser(alice, provider.authorizationUrl!, { approve: false });
    expect(redirected.searchParams.get("error")).toBe("access_denied");
    expect(redirected.searchParams.get("code")).toBeNull();
  });

  test("revoking the app in the web app ends the connection: the client has to authorize again, and can", async () => {
    const provider = new TestProvider("read write");
    const client = await connect(provider, alice);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    const clientId = provider.clientInformation().client_id;
    const revoked = await fetch(`${baseUrl}/api/me/apps/${clientId}`, { method: "DELETE", headers: { Cookie: alice.sessionHeaders().Cookie, Origin: baseUrl } });
    expect(revoked.status).toBe(204);
    // The access token is dead and so is the refresh token: the SDK cannot recover without the user.
    await expect(client.callTool({ name: "whoami", arguments: {} })).rejects.toThrow();
    provider.authorizationUrl = null;
    const again = new Client({ name: "sdk-test", version: "1.0.0" });
    await expect(again.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { authProvider: provider }))).rejects.toBeInstanceOf(UnauthorizedError);
    // The client is asked to sign in again and may: the full flow works again.
    expect(provider.authorizationUrl).not.toBeNull();
    const redirected = await approveInBrowser(alice, provider.authorizationUrl!);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { authProvider: provider });
    await transport.finishAuth(redirected.searchParams.get("code")!, redirected.searchParams.get("iss") ?? undefined);
    const back = new Client({ name: "sdk-test", version: "1.0.0" });
    await back.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { authProvider: provider }));
    expect(textOf((await back.callTool({ name: "whoami", arguments: {} })) as never)).toContain("Alice SDK");
    await back.close();
  });

  test("a personal access token works with a plain Authorization header, no OAuth involved", async () => {
    const client = new Client({ name: "sdk-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${alice.token}` } } }));
    expect(textOf((await client.callTool({ name: "list_directory", arguments: { repo: "alice/demo" } })) as never)).toContain("hello.txt");
    // Bob's token sees nothing of Alice's private repository.
    const other = new Client({ name: "sdk-test", version: "1.0.0" });
    await other.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${bob.token}` } } }));
    const refused = (await other.callTool({ name: "list_directory", arguments: { repo: "alice/demo" } })) as any;
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Repository not found");
    await client.close();
    await other.close();
  });

  test("anonymous callers get the OAuth challenge over real HTTP", async () => {
    const response = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`);
    const metadata = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json();
    expect(metadata).toMatchObject({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl] });
    const authServer = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
    expect(authServer).toMatchObject({ issuer: baseUrl, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    expect(SESSION_COOKIE).toBe("gm_session");
  });
});
