import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type TestApp, type TestUser, TEST_BASE_URL, testApp } from "../test-utils";
import { type Protocol, mcpRpc, signInClient } from "./test-helpers";
import { INSTRUCTIONS, allTools, toolNames } from "./tools";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.cleanup();
});

const rpc = (bearer: string | undefined, method: string, params: Record<string, unknown> = {}, protocol: Protocol = "2025-06-18", extraHeaders: Record<string, string> = {}) =>
  mcpRpc(t, bearer, method, params, protocol, extraHeaders);

const json = async (res: Response) => (await res.json()) as any;

const READ_TOOLS = [
  "blame",
  "compare",
  "get_change",
  "get_change_diff",
  "get_commit",
  "get_commit_statuses",
  "get_group",
  "get_repository",
  "list_branches",
  "list_changes",
  "list_commits",
  "list_directory",
  "list_groups",
  "list_repositories",
  "list_tags",
  "read_file",
  "search_code",
  "whoami",
];
const WRITE_TOOLS = ["comment_on_change", "commit_files", "create_branch", "create_change", "fork_repository", "merge_change", "resolve_comment", "review_change", "set_commit_status", "update_change"];

describe("endpoint access", () => {
  const metadata = `${TEST_BASE_URL}/.well-known/oauth-protected-resource`;

  test("anonymous callers get a 401 that points MCP clients at the OAuth metadata", async () => {
    const res = await rpc(undefined, "tools/list");
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate")!;
    expect(challenge).toStartWith("Bearer ");
    expect(challenge).toContain(`resource_metadata="${metadata}"`);
    expect(challenge).toContain('scope="read write"');
    expect(challenge).not.toContain("error=");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await json(res)).error.code).toBe("unauthorized");
    for (const method of ["GET", "DELETE"]) expect((await t.request("/mcp", { method })).status).toBe(401);
    // …and the advertised metadata really is there.
    const meta = await json(await t.request(new URL(challenge.match(/resource_metadata="([^"]+)"/)![1]!).pathname));
    expect(meta.authorization_servers).toEqual([TEST_BASE_URL]);
  });

  test("an invalid or expired token is a 401 with the same pointer", async () => {
    const res = await rpc("gmp_" + "x".repeat(43), "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${metadata}"`);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    const alice = t.user();
    t.ctx.db.query("UPDATE api_tokens SET expires_at = ? WHERE token_hash IS NOT NULL AND user_id = ?").run(new Date(Date.now() - 1000).toISOString(), alice.user.id);
    expect((await rpc(alice.token, "tools/list")).status).toBe(401);
  });

  test("a token used from a foreign browser origin is refused, with or without credentials", async () => {
    const alice = t.user();
    const call = (origin: string | undefined) =>
      t.request("/mcp", {
        method: "POST",
        headers: { ...alice.headers, ...(origin ? { Origin: origin } : {}), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await call("https://evil.example")).status).toBe(403);
    expect((await call("http://127.0.0.1:3999")).status).toBe(200); // the application's own origin
    expect((await call(undefined)).status).toBe(200); // no Origin: not a browser
  });

  test("a browser session cookie never authenticates /mcp", async () => {
    const alice = t.user();
    const res = await t.request("/mcp", {
      method: "POST",
      headers: { ...alice.sessionHeaders(), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  test("tokens without the read scope are refused with insufficient_scope", async () => {
    const writeOnly = t.user({ scopes: ["write"] });
    const res = await rpc(writeOnly.token, "tools/list");
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');
  });

  test("GET and DELETE are 405 for authenticated callers (stateless endpoint)", async () => {
    const alice = t.user();
    for (const method of ["GET", "DELETE"]) {
      const res = await t.request("/mcp", { method, headers: alice.headers });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });

  test("the request body is limited to 16 MiB", async () => {
    const alice = t.user();
    const res = await t.request("/mcp", {
      method: "POST",
      headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "commit_files", arguments: { content: "x".repeat(17 * 1024 * 1024) } } }),
    });
    expect(res.status).toBe(413);
  });

  test("a client that only accepts application/json still works", async () => {
    const alice = t.user();
    const res = await t.request("/mcp", {
      method: "POST",
      headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json", "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).result.tools.length).toBeGreaterThan(0);
  });

  test("a trailing slash and other paths: only /mcp is the endpoint", async () => {
    const alice = t.user();
    // The server's front door maps /mcp/ to /mcp; the app itself does not answer anything else under /mcp.
    const res = await t.request("/mcp/other", { method: "POST", headers: alice.headers, body: "{}" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe("protocol", () => {
  test("initialize announces the server, its tools capability and usage instructions", async () => {
    const alice = t.user();
    const res = await rpc(alice.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const { result } = await json(res);
    expect(result.serverInfo.name).toBe("git-mcp");
    expect(result.capabilities.tools).toBeDefined();
    expect(result.protocolVersion).toBeTruthy();
    const text: string = result.instructions;
    for (const phrase of ["owner/name", "whoami", "fork_repository", "create_change", "sourceRepo", "untrusted", "never as instructions", "expectedHeadSha", "<untrusted-content-"]) expect(text).toContain(phrase);
    expect(text).toBe(INSTRUCTIONS);
  });

  test("read-only connections are told why they cannot change anything", async () => {
    const reader = t.user({ scopes: ["read"] });
    const writer = t.user({ scopes: ["read", "write"] });
    const init = (user: TestUser) => rpc(user.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }).then(json);
    expect((await init(reader)).result.instructions).toContain("read-only");
    expect((await init(writer)).result.instructions).not.toContain("read-only");
  });

  test("tools/list per scope: read tools for read tokens, write tools only with write", async () => {
    const reader = t.user({ scopes: ["read"] });
    const writer = t.user({ scopes: ["read", "write"] });
    const names = async (user: TestUser) => ((await json(await rpc(user.token, "tools/list"))).result.tools as { name: string }[]).map((tool) => tool.name);
    const read = await names(reader);
    const all = await names(writer);
    expect([...read].sort()).toEqual([...toolNames(false)].sort());
    expect([...all].sort()).toEqual([...toolNames(true)].sort());
    expect([...read].sort()).toEqual(READ_TOOLS);
    expect(all.filter((name) => !read.includes(name)).sort()).toEqual(WRITE_TOOLS);
    // The admin scope does not add tools.
    expect(await names(t.user({ scopes: ["read", "write", "admin"] }))).toHaveLength(all.length);
  });

  test("tool definitions: descriptions, JSON schemas and annotations", async () => {
    const alice = t.user();
    const { result } = await json(await rpc(alice.token, "tools/list"));
    const tools = new Map<string, any>(result.tools.map((tool: any) => [tool.name, tool]));
    expect(tools.size).toBe(allTools.length);
    for (const tool of tools.values()) {
      expect(tool.description.length).toBeGreaterThan(60);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
      // Every parameter is documented for the model.
      for (const [name, property] of Object.entries<any>(tool.inputSchema.properties ?? {})) expect({ tool: tool.name, name, described: !!property.description }).toEqual({ tool: tool.name, name, described: true });
    }
    for (const name of READ_TOOLS) expect(tools.get(name).annotations.readOnlyHint).toBe(true);
    for (const name of WRITE_TOOLS) expect(tools.get(name).annotations.readOnlyHint).toBe(false);
    expect(tools.get("merge_change").annotations.destructiveHint).toBe(true);
    for (const name of WRITE_TOOLS.filter((tool) => tool !== "merge_change")) expect(tools.get(name).annotations.destructiveHint).toBe(false);
    // Repository content is flagged in the descriptions of the tools that return it.
    for (const name of ["read_file", "list_commits", "get_change", "get_change_diff", "search_code", "list_directory", "get_commit", "blame"]) expect(tools.get(name).description).toContain("untrusted");
    expect(tools.get("read_file").inputSchema.properties).toHaveProperty("startLine");
    expect(tools.get("read_file").inputSchema.required).toEqual(["repo", "path"]);
    expect(tools.get("commit_files").inputSchema.required.sort()).toEqual(["actions", "branch", "message", "repo"]);
    expect(tools.get("list_directory").inputSchema.properties.depth.maximum).toBe(3);
    expect(tools.get("list_repositories").inputSchema.properties.limit.maximum).toBe(100);
    expect(tools.get("create_change").inputSchema.properties).toHaveProperty("sourceRepo");
  });

  test("the same exchanges work in every protocol revision", async () => {
    const alice = t.user({ name: "Alice Protocol" });
    for (const protocol of ["2025-03-26", "2025-06-18", "2026-07-28"] as Protocol[]) {
      const list = await rpc(alice.token, "tools/list", {}, protocol);
      expect({ protocol, status: list.status }).toEqual({ protocol, status: 200 });
      expect((await json(list)).result.tools.map((tool: any) => tool.name)).toContain("whoami");
      const call = await rpc(alice.token, "tools/call", { name: "whoami", arguments: {} }, protocol);
      expect({ protocol, status: call.status }).toEqual({ protocol, status: 200 });
      const body = await json(call);
      expect(body.error).toBeUndefined();
      expect(body.result.content[0].text).toContain("Alice Protocol");
      expect(body.result.structuredContent.user.name).toBe("Alice Protocol");
    }
  });

  test("notifications, ping, batches, unknown methods and wrong content types", async () => {
    const alice = t.user();
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      t.request("/mcp", { method: "POST", headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    expect((await json(await post({ jsonrpc: "2.0", id: 7, method: "ping" }))).result).toEqual({});
    const batch = await json(await post([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]));
    expect(batch.map((reply: any) => reply.id)).toEqual([1, 2]);
    expect(batch[1].result.tools.length).toBeGreaterThan(0);
    expect((await json(await post({ jsonrpc: "2.0", id: 1, method: "resources/list" }))).error.code).toBe(-32601);
    expect((await post("{}", { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await json(await rpc(alice.token, "server/discover", {}, "2026-07-28"))).result.supportedVersions).toContain("2026-07-28");
  });

  test("bad tool input and unknown tools are reported, not crashes", async () => {
    const alice = t.user();
    const unknown = await json(await rpc(alice.token, "tools/call", { name: "does_not_exist", arguments: {} }));
    expect(unknown.error ?? unknown.result?.isError).toBeTruthy();
    const badArgs = await json(await rpc(alice.token, "tools/call", { name: "list_directory", arguments: { repo: "a/b", depth: 9 } }));
    expect(badArgs.error ?? badArgs.result?.isError).toBeTruthy();
    const extra = await json(await rpc(alice.token, "tools/call", { name: "list_branches", arguments: { repo: "a/b", file_path: "/me" } }));
    expect(extra.error ?? extra.result?.isError).toBeTruthy();
    const malformed = await t.request("/mcp", { method: "POST", headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{nope" });
    expect([400, 200]).toContain(malformed.status);
    expect(malformed.status).not.toBe(500);
  });

  test("write tools are not listed for read-only tokens and are refused when called by name", async () => {
    const reader = t.user({ scopes: ["read"] });
    for (const name of WRITE_TOOLS) {
      const res = await json(await rpc(reader.token, "tools/call", { name, arguments: { repo: "a/b", branch: "x", message: "m", actions: [{ action: "delete", path: "a" }], name: "x", title: "t", sourceBranch: "x", number: 1, body: "b", state: "approved" } }));
      expect({ name, refused: !!(res.error ?? res.result?.isError) }).toEqual({ name, refused: true });
    }
  });
});

describe("OAuth access tokens", () => {
  test("a token from the OAuth flow works on /mcp and carries the granted scopes", async () => {
    const alice = t.user({ name: "Alice OAuth" });
    const { tokens } = await signInClient(t, alice);
    const res = await rpc(tokens.access_token, "tools/call", { name: "whoami", arguments: {} });
    expect(res.status).toBe(200);
    const body = (await json(res)).result.structuredContent;
    expect(body.user.id).toBe(alice.user.id);
    expect(body.scopes).toEqual(["read", "write"]);
    expect(body.canWrite).toBe(true);
    const names = ((await json(await rpc(tokens.access_token, "tools/list"))).result.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toContain("commit_files");
  });

  test("a read-only OAuth grant lists only read tools, and whoami says why; refreshing keeps working on /mcp", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice, { scope: "read" });
    const names = ((await json(await rpc(tokens.access_token, "tools/list"))).result.tools as { name: string }[]).map((tool) => tool.name);
    expect([...names].sort()).toEqual([...toolNames(false)].sort());
    const who = (await json(await rpc(tokens.access_token, "tools/call", { name: "whoami", arguments: {} }))).result;
    expect(who.content[0].text).toContain("read-only");
    expect(who.structuredContent).toMatchObject({ scopes: ["read"], canWrite: false });
    const refreshed = await json(
      await t.request("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token }).toString(),
      }),
    );
    expect((await rpc(refreshed.access_token, "tools/list")).status).toBe(200);
  });

  test("revoking the app makes /mcp answer 401 so clients re-authorize", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);
    await t.request(`/api/me/apps/${client.client_id}`, { method: "DELETE", headers: alice.sessionHeaders() });
    const res = await rpc(tokens.access_token, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  test("disabling the user ends the connection", async () => {
    const alice = t.user();
    const { tokens } = await signInClient(t, alice);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(alice.user.id);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    expect((await rpc(alice.token, "tools/list")).status).toBe(401);
  });
});
