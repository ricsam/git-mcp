/**
 * Odd input never produces an internal error, a server error, a stack trace or a leak: every tool is called with
 * hostile and malformed values for each of its parameters, against a real repository, through POST /mcp.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { mcpClient, mcpRpc } from "./test-helpers";
import { allTools } from "./tools";

let t: TestApp;
let alice: TestUser;
let dave: TestUser;
let A: ReturnType<typeof mcpClient>;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice Fuzz", handle: "alice" });
  dave = t.user({ name: "Dave Fuzz", handle: "dave" });
  A = mcpClient(t, alice);
  const repo = await t.repo({ owner: alice, name: "fuzz", visibility: "public", init: true });
  await t.commit(repo, { branch: "main", files: { "src/a.ts": "export const a = 1;\n", "docs/x.md": "# x\n" }, message: "Add files" });
  await t.commit(repo, { branch: "topic", from: "main", files: { "src/b.ts": "export const b = 2;\n" }, message: "Topic" });
  await alice.json("/api/repos/alice/fuzz/changes", { method: "POST", body: JSON.stringify({ title: "Topic", sourceBranch: "topic" }) });
  GOOD.set_commit_status!.sha = (await t.head(repo, "main"))!;
});

afterAll(async () => {
  await t.cleanup();
});

const NASTY_STRINGS = [
  "",
  " ",
  "\u0000",
  "a\nb",
  "a\r\nb",
  "../../etc/passwd",
  "..",
  "/",
  "//",
  "-rf",
  "--help",
  "--upload-pack=touch /tmp/pwned",
  "refs/heads/../x",
  "refs/heads/main",
  "HEAD",
  "@{u}",
  "main^{}",
  "main~1",
  "*",
  "%",
  "%00",
  "%2e%2e%2f",
  "x".repeat(5000),
  "💥",
  "\u202eevil",
  "'; DROP TABLE users;--",
  "<script>alert(1)</script>",
  "{{7*7}}",
  "$(id)",
  "`id`",
  '"quoted"',
  "\\",
  "alice/fuzz",
  "alice/fuzz/extra/segments",
  "https://evil.example/alice/fuzz",
  "gmp_" + "x".repeat(43),
  "null",
  "undefined",
  "0",
  "-1",
  "1e400",
];

const NASTY_OTHER: unknown[] = [null, true, false, 0, -1, 1.5, 1e21, Number.MAX_SAFE_INTEGER, "abc", [], {}, [1, 2], { a: 1 }, [{ path: "x" }]];

/** A set of arguments that works against the fixture (or fails politely), per tool. */
const GOOD: Record<string, Record<string, unknown>> = {
  whoami: {},
  list_repositories: { query: "fuzz", limit: 5 },
  get_repository: { repo: "alice/fuzz" },
  list_groups: { scope: "all" },
  get_group: { group: "nope" },
  list_branches: { repo: "alice/fuzz", limit: 5 },
  list_tags: { repo: "alice/fuzz" },
  list_directory: { repo: "alice/fuzz", path: "src", depth: 2 },
  read_file: { repo: "alice/fuzz", path: "src/a.ts", startLine: 1, endLine: 5 },
  blame: { repo: "alice/fuzz", path: "src/a.ts", startLine: 1, endLine: 5 },
  search_code: { query: "export", repo: "alice/fuzz", path: "src" },
  list_commits: { repo: "alice/fuzz", ref: "main", path: "src", author: "x", since: "2020-01-01", until: "2030-01-01" },
  get_commit: { repo: "alice/fuzz", sha: "main", path: "src/a.ts" },
  compare: { repo: "alice/fuzz", base: "main", head: "topic", headRepo: "alice/fuzz" },
  list_changes: { repo: "alice/fuzz", state: "all", author: "alice", query: "Topic" },
  get_change: { repo: "alice/fuzz", number: 1 },
  get_change_diff: { repo: "alice/fuzz", number: 1, path: "src/b.ts" },
  get_commit_statuses: { repo: "alice/fuzz", ref: "main", history: true, limit: 5 },
  fork_repository: { repo: "alice/fuzz", namespace: "dave", name: "fork" },
  create_branch: { repo: "alice/fuzz", name: "fuzz-branch", from: "main" },
  commit_files: { repo: "alice/fuzz", branch: "fuzz-commit", startFrom: "main", message: "fuzz", actions: [{ action: "create", path: "fuzz.txt", content: "x" }] },
  create_change: { repo: "alice/fuzz", title: "Fuzz", sourceBranch: "fuzz-commit", targetBranch: "main" },
  comment_on_change: { repo: "alice/fuzz", number: 1, body: "fuzz", path: "src/b.ts", line: 1, side: "new" },
  resolve_comment: { repo: "alice/fuzz", number: 1, commentId: "nope", resolved: true },
  review_change: { repo: "alice/fuzz", number: 1, state: "commented", body: "fuzz", comments: [{ path: "src/b.ts", line: 1, body: "x" }] },
  merge_change: { repo: "alice/fuzz", number: 999, method: "squash" },
  update_change: { repo: "alice/fuzz", number: 1, title: "Topic again", draft: true },
  // The commit is filled in once the fixture exists.
  set_commit_status: { repo: "alice/fuzz", sha: "0".repeat(40), state: "success", context: "fuzz/ci", description: "fuzz", targetUrl: "https://ci.example.com/fuzz" },
};

const secrets = () => [alice.token, dave.token];

/** What every answer must satisfy, whatever the input was. */
function check(label: string, name: string, args: unknown, body: any) {
  const context = `${name} ${label} ${JSON.stringify(args).slice(0, 200)}`;
  const text = body.result ? JSON.stringify(body.result) : JSON.stringify(body.error);
  expect({ context, hasBody: body.result !== undefined || body.error !== undefined }).toEqual({ context, hasBody: true });
  if (body.error) expect({ context, code: body.error.code }).not.toEqual({ context, code: -32603 });
  for (const forbidden of ["Error (internal)", "TypeError", "ReferenceError", "SyntaxError", "node_modules", "SQLITE", "/home/", "bun:", "stack", ...secrets()])
    expect({ context, leak: text.includes(forbidden) }).toEqual({ context, leak: false });
}

describe("every tool survives odd input", () => {
  for (const tool of allTools) {
    test(tool.name, async () => {
      const good = GOOD[tool.name]!;
      expect(good).toBeDefined();
      const properties = Object.keys(tool.schema.shape);
      // The good arguments work or fail politely.
      const sane = await (await mcpRpc(t, alice.token, "tools/call", { name: tool.name, arguments: good })).json();
      check("good", tool.name, good, sane);
      for (const property of properties) {
        const values = [...NASTY_STRINGS, ...NASTY_OTHER];
        for (const value of values) {
          const args = { ...good, [property]: value };
          const res = await mcpRpc(t, alice.token, "tools/call", { name: tool.name, arguments: args });
          expect(res.status).toBe(200);
          check(property, tool.name, args, await res.json());
        }
        // Without the parameter, and with an unknown one next to it.
        const { [property]: _removed, ...without } = good;
        check(`without ${property}`, tool.name, without, await (await mcpRpc(t, alice.token, "tools/call", { name: tool.name, arguments: without })).json());
      }
      check("unknown parameter", tool.name, good, await (await mcpRpc(t, alice.token, "tools/call", { name: tool.name, arguments: { ...good, __proto__: { admin: true }, constructor: 1, "extra key": 1 } })).json());
      // Not an object at all.
      for (const args of [null, [], "string", 42, true]) {
        const res = await mcpRpc(t, alice.token, "tools/call", { name: tool.name, arguments: args });
        expect([200, 400]).toContain(res.status);
        if (res.status === 200) check("non-object arguments", tool.name, args, await res.json());
      }
    });
  }

  test("the server is still fine afterwards", async () => {
    expect(await A.text("whoami")).toContain("Alice Fuzz");
    expect(await A.text("get_repository", { repo: "alice/fuzz" })).toContain("alice/fuzz");
    expect((await t.request("/healthz")).status).toBe(200);
  });
});

describe("odd protocol input", () => {
  const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
    t.request("/mcp", { method: "POST", headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body });

  test("malformed JSON-RPC never crashes the endpoint", async () => {
    const bodies = [
      "",
      "null",
      "[]",
      "{}",
      '{"jsonrpc":"2.0"}',
      '{"jsonrpc":"2.0","id":1}',
      '{"jsonrpc":"2.0","id":1,"method":42}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":null}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":42}}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"whoami","arguments":"x"}}',
      '{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}',
      '{"jsonrpc":"1.0","id":1,"method":"ping"}',
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1999-01-01","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}',
      "\u0000\u0001\u0002",
      "x".repeat(100_000),
      '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"cursor":"%%%"}}',
      "[" + '{"jsonrpc":"2.0","id":1,"method":"ping"},'.repeat(200) + '{"jsonrpc":"2.0","id":2,"method":"ping"}]',
    ];
    for (const body of bodies) {
      const res = await post(body);
      expect({ body: body.slice(0, 80), status: res.status < 500 }).toEqual({ body: body.slice(0, 80), status: true });
      await res.text();
    }
    expect((await mcpRpc(t, alice.token, "tools/list")).status).toBe(200);
  });

  test("odd headers: content types, protocol versions, accept, authorization schemes", async () => {
    const call = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
    const oddHeaders: Record<string, string>[] = [
      { "Content-Type": "text/plain" },
      { "Content-Type": "application/x-www-form-urlencoded" },
      { "Content-Type": "application/json; charset=utf-16" },
      { Accept: "text/html" },
      { Accept: "*/*" },
      { "MCP-Protocol-Version": "garbage" },
      { "MCP-Protocol-Version": "2099-01-01" },
      { "Mcp-Session-Id": "nope" },
      { "Content-Length": "5" },
      { Origin: "null" },
    ];
    for (const headers of oddHeaders) {
      const res = await post(call, headers).catch(() => null);
      if (res) expect({ headers, ok: res.status < 500 }).toEqual({ headers, ok: true });
    }
    for (const authorization of ["", "Bearer", "Bearer ", "Bearer a b", "Basic !!!", "Basic Zm9v", "Token abc", `Bearer ${alice.token}x`, `bearer ${alice.token}`, `Bearer  ${alice.token}`]) {
      const res = await t.request("/mcp", { method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: call });
      expect({ authorization: authorization.slice(0, 20), ok: res.status < 500 }).toEqual({ authorization: authorization.slice(0, 20), ok: true });
    }
  });

  test("many calls at once answer every caller with their own data", async () => {
    const dave = t.user({ name: "Dave Parallel", handle: "dave2" });
    const calls = await Promise.all(
      Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? mcpClient(t, alice).text("whoami") : mcpClient(t, dave).text("whoami"))),
    );
    calls.forEach((text, i) => expect(text).toContain(i % 2 === 0 ? "Alice Fuzz" : "Dave Parallel"));
  });
});
