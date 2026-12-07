/**
 * OAuth tokens are issued to MCP clients for the MCP resource: they work at /mcp (and on the MCP tools' in-process
 * calls to the REST API), never directly on the REST API or for git. Actions taken through the tools are attributed to
 * the client in the audit log.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { mcpClient, signInClient } from "./test-helpers";

let t: TestApp;
let alice: TestUser;
let access: string;
let clientId: string;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice" });
  await t.repo({ owner: alice, name: "demo", visibility: "private", init: true });
  const { client, tokens } = await signInClient(t, alice, { name: "Agent" });
  access = tokens.access_token;
  clientId = client.client_id;
});

afterAll(() => t.cleanup());

test("an OAuth token is refused on the REST API and for git, with a clear message", async () => {
  for (const [method, path] of [
    ["GET", "/api/me"],
    ["GET", "/api/repos/alice/demo"],
    ["DELETE", "/api/repos/alice/demo"],
    ["GET", "/api/me/ssh-keys"],
  ] as const) {
    const res = await t.request(path, { method, headers: { Authorization: `Bearer ${access}` }, ...(method === "DELETE" ? { body: JSON.stringify({ confirm: "alice/demo" }) } : {}) });
    expect([path, res.status]).toEqual([path, 403]);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("MCP endpoint");
  }
  const basic = `Basic ${Buffer.from(`alice:${access}`).toString("base64")}`;
  const git = await t.request("/alice/demo.git/info/refs?service=git-upload-pack", { headers: { Authorization: basic } });
  expect(git.status).toBe(403);
  expect(await git.text()).toContain("MCP endpoint");
  // The repository is untouched, and the person's own token still works.
  expect((await alice.request("/api/repos/alice/demo")).status).toBe(200);
});

test("the same token works through /mcp, and the tools' actions name the client in the audit log", async () => {
  const mcp = mcpClient(t, access);
  expect((await mcp.call("whoami")).isError).toBeFalsy();
  expect((await mcp.call("create_branch", { repo: "alice/demo", name: "from-agent" })).isError).toBeFalsy();
  const repo = t.ctx.db.query("SELECT * FROM repositories WHERE name = 'demo'").get() as Parameters<TestApp["head"]>[0];
  expect(await t.head(repo, "from-agent")).toMatch(/^[0-9a-f]{40}$/);
  // An audited action through a tool carries the client; the same kind of action with a personal token does not.
  expect((await mcp.call("fork_repository", { repo: "alice/demo", name: "demo-fork" })).isError).toBeFalsy();
  expect((await alice.request("/api/repos/alice/demo/forks", { method: "POST", body: JSON.stringify({ name: "demo-fork-2" }) })).status).toBe(201);
  const forks = t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'repo.fork' ORDER BY id").all() as { details: string | null }[];
  expect(forks.map((row) => JSON.parse(row.details ?? "{}").oauthClientId ?? null)).toEqual([clientId, null]);
});
