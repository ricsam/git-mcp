/**
 * Changes of refs made through the REST API (and so through the web app and the MCP tools) are audited, one entry per
 * request: branches and tags created, branches and tags deleted, commits made. The entries name the repository, the ref
 * and its commit, never file contents; requests that are refused leave nothing. What a push does is audited by the git
 * module (server/git/audit.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AuditEntry, Page } from "../../shared/types";
import { now } from "../db";
import { mcpClient, signInClient } from "../mcp/test-helpers";
import type { RepoRow } from "../repos-core";
import { type TestApp, TEST_BASE_URL, testApp, type TestUser } from "../test-utils";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, root: TestUser;
let repo: RepoRow;
let mainSha: string;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  root = t.user({ name: "Root", handle: "root", role: "admin" });
  repo = await t.repo({ owner: alice, name: "audited", visibility: "private", init: true });
  t.collaborator(repo, bob, "write");
  t.collaborator(repo, carol, "read");
  mainSha = (await t.head(repo, "main"))!;
});

afterAll(() => t.cleanup());

interface Row {
  id: number;
  actor_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  details: Record<string, any>;
}

/** The audit entries of one action for a repository, oldest first. */
function entries(action: string, target: RepoRow = repo): Row[] {
  return (t.ctx.db.query("SELECT * FROM audit_log WHERE action = ? AND target_id = ? ORDER BY id").all(action, target.id) as (Row & { details: string })[]).map((row) => ({ ...row, details: JSON.parse(row.details) }));
}

/** Every ref-change entry of the repository (what these tests are about). */
const REF_ACTIONS = ["repo.branch.create", "repo.branch.delete", "repo.tag.create", "repo.tag.delete", "repo.commit"];
const total = (target: RepoRow = repo) => REF_ACTIONS.reduce((sum, action) => sum + entries(action, target).length, 0);

/** The request of a person (token), or of an anonymous browser visitor (same-origin, so the CSRF check lets it through to the route). */
const api = (user: TestUser | null, path: string, init: RequestInit = {}, target = "alice/audited") =>
  user ? user.request(`/api/repos/${target}${path}`, init) : t.request(`/api/repos/${target}${path}`, { ...init, headers: { Origin: TEST_BASE_URL, ...(init.headers as Record<string, string> | undefined) } });
const post = (user: TestUser | null, path: string, body: unknown, target?: string) => api(user, path, { method: "POST", body: JSON.stringify(body) }, target);
const json = async <T = any>(res: Response, status: number): Promise<T> => {
  const text = await res.text();
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${text}`);
  return JSON.parse(text) as T;
};

let counter = 0;
const unique = (prefix: string) => `${prefix}-${++counter}`;

function protect(target: RepoRow, pattern: string, pushRole: string) {
  if (t.ctx.db.query("SELECT 1 FROM branch_protections WHERE repo_id = ? AND pattern = ?").get(target.id, pattern)) return;
  t.ctx.db
    .query(
      `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'write', 0, 0, 0, 1, ?, ?)`,
    )
    .run(`rule-${++counter}`, target.id, pattern, pushRole, now(), now());
}

describe("branches", () => {
  test("creating one is recorded once: who, the branch, its commit and where it started", async () => {
    const before = total();
    const name = unique("feature/x");
    const branch = await json<{ commit: { sha: string } }>(await post(bob, "/branches", { name }), 201);
    expect(total()).toBe(before + 1);
    const rows = entries("repo.branch.create").filter((row) => row.details.branch === name);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: bob.user.id, action: "repo.branch.create", target_type: "repo", target_id: repo.id, ip: "127.0.0.1" });
    expect(rows[0]!.details).toEqual({ fullName: "alice/audited", branch: name, sha: mainSha, from: "main" });
    expect(branch.commit.sha).toBe(mainSha);
  });

  test("the start point is recorded as it was given; the commit in full", async () => {
    await json(await post(alice, "/tags", { name: "start-tag" }), 201);
    const fromTag = unique("from-tag");
    const fromSha = unique("from-sha");
    await json(await post(bob, "/branches", { name: fromTag, from: "start-tag" }), 201);
    await json(await post(bob, "/branches", { name: fromSha, from: mainSha.slice(0, 10) }), 201);
    const rows = entries("repo.branch.create");
    expect(rows.find((row) => row.details.branch === fromTag)!.details).toMatchObject({ from: "start-tag", sha: mainSha });
    expect(rows.find((row) => row.details.branch === fromSha)!.details).toMatchObject({ from: mainSha.slice(0, 10), sha: mainSha });
  });

  test("a branch created from another branch's commit records that commit", async () => {
    const source = unique("source");
    const sha = await t.commit(repo, { branch: source, from: "main", files: { [`${source}.txt`]: "x\n" } });
    const name = unique("copy");
    await json(await post(alice, "/branches", { name, from: source }), 201);
    expect(entries("repo.branch.create").find((row) => row.details.branch === name)!.details).toMatchObject({ from: source, sha });
  });

  test("refused requests leave nothing: existing, invalid, protected, read-only, anonymous, unknown start point, archived", async () => {
    protect(repo, "locked/*", "nobody");
    const before = total();
    expect((await post(bob, "/branches", { name: "main" })).status).toBe(409);
    expect((await post(bob, "/branches", { name: "bad..name" })).status).toBe(400);
    expect((await post(bob, "/branches", { name: "locked/one" })).status).toBe(412);
    expect((await post(carol, "/branches", { name: unique("by-reader") })).status).toBe(403);
    expect((await post(null, "/branches", { name: unique("anonymous") })).status).toBe(404); // a private repository does not exist for them
    expect((await post(bob, "/branches", { name: unique("nowhere"), from: "does-not-exist" })).status).toBe(404);
    t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), repo.id);
    try {
      expect((await post(alice, "/branches", { name: unique("archived") })).status).toBe(403);
    } finally {
      t.ctx.db.query("UPDATE repositories SET archived_at = NULL WHERE id = ?").run(repo.id);
    }
    expect(total()).toBe(before);
  });

  test("deleting one is recorded with the same shape as creating it", async () => {
    const name = unique("short-lived");
    await json(await post(bob, "/branches", { name }), 201);
    expect((await api(bob, `/branches/${name}`, { method: "DELETE" })).status).toBe(204);
    const [created] = entries("repo.branch.create").filter((row) => row.details.branch === name);
    const [deleted] = entries("repo.branch.delete").filter((row) => row.details.branch === name);
    expect(deleted).toMatchObject({ actor_id: bob.user.id, target_type: "repo", target_id: repo.id });
    expect(deleted!.details).toEqual({ fullName: "alice/audited", branch: name, sha: mainSha });
    expect(Object.keys(deleted!.details).filter((key) => key !== "branch" && key !== "sha")).toEqual(Object.keys(created!.details).filter((key) => key !== "branch" && key !== "sha" && key !== "from"));
    // Deleting what does not exist, or what the rules protect, is not recorded.
    const before = total();
    expect((await api(bob, `/branches/${name}`, { method: "DELETE" })).status).toBe(404);
    expect((await api(alice, "/branches/main", { method: "DELETE" })).status).toBe(412);
    expect(total()).toBe(before);
  });
});

describe("tags", () => {
  test("a lightweight tag: the tag and its commit", async () => {
    const name = unique("v1");
    await json(await post(bob, "/tags", { name }), 201);
    const rows = entries("repo.tag.create").filter((row) => row.details.tag === name);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: bob.user.id, target_type: "repo", target_id: repo.id, ip: "127.0.0.1" });
    expect(rows[0]!.details).toEqual({ fullName: "alice/audited", tag: name, sha: mainSha, commit: mainSha, annotated: false });
  });

  test("an annotated tag: the tag object and the commit it points to, never its message", async () => {
    const name = unique("v2");
    await json(await post(alice, "/tags", { name, message: "Release notes that stay out of the log" }), 201);
    const object = (await t.ctx.repos.git.text(["rev-parse", `refs/tags/${name}`], { gitDir: t.ctx.repos.path(repo.id) })).trim();
    const [row] = entries("repo.tag.create").filter((entry) => entry.details.tag === name);
    expect(row!.details).toEqual({ fullName: "alice/audited", tag: name, sha: object, commit: mainSha, annotated: true });
    expect(object).not.toBe(mainSha);
    expect(JSON.stringify(row!.details)).not.toContain("Release notes");
  });

  test("a tag made from another commit says which", async () => {
    const sha = await t.commit(repo, { branch: unique("tagged"), from: "main", files: { "tagged.txt": "t\n" } });
    const name = unique("v3");
    await json(await post(alice, "/tags", { name, from: sha }), 201);
    expect(entries("repo.tag.create").find((row) => row.details.tag === name)!.details).toMatchObject({ sha, commit: sha });
  });

  test("refused requests leave nothing; deleting is recorded like creating", async () => {
    const name = unique("v4");
    await json(await post(alice, "/tags", { name }), 201);
    const before = total();
    expect((await post(alice, "/tags", { name })).status).toBe(409);
    expect((await post(bob, "/tags", { name: "bad..tag" })).status).toBe(400);
    expect((await post(carol, "/tags", { name: unique("by-reader") })).status).toBe(403);
    expect((await api(bob, `/tags/${name}`, { method: "DELETE" })).status).toBe(403); // deleting tags needs maintain
    expect(total()).toBe(before);
    expect((await api(alice, `/tags/${name}`, { method: "DELETE" })).status).toBe(204);
    const [deleted] = entries("repo.tag.delete").filter((row) => row.details.tag === name);
    expect(deleted).toMatchObject({ actor_id: alice.user.id, target_type: "repo", target_id: repo.id });
    expect(deleted!.details).toEqual({ fullName: "alice/audited", tag: name, sha: mainSha });
    expect(total()).toBe(before + 1);
  });
});

describe("commits", () => {
  const commit = (user: TestUser | null, body: Record<string, unknown>, target?: string) => post(user, "/commits", { message: "A change", ...body }, target);

  test("one commit is one entry, however many files it changes: the branch, the new commit, its parent, the number and the kinds of changes", async () => {
    const branch = unique("edit");
    const before = total();
    const first = await json<{ commit: { sha: string }; created: boolean }>(
      await commit(bob, {
        branch,
        startFrom: "main",
        message: "Add two files (this message stays out of the log)",
        actions: [
          { action: "create", path: "docs/secret-plan.txt", content: "the launch is on tuesday" },
          { action: "create", path: "x.txt", content: "x\n" },
        ],
      }),
      201,
    );
    expect(first.created).toBe(true);
    expect(total()).toBe(before + 1);
    const [one] = entries("repo.commit").filter((row) => row.details.branch === branch);
    expect(one).toMatchObject({ actor_id: bob.user.id, action: "repo.commit", target_type: "repo", target_id: repo.id, ip: "127.0.0.1" });
    expect(one!.details).toEqual({ fullName: "alice/audited", branch, sha: first.commit.sha, parent: mainSha, created: true, files: 2, actions: { create: 2 } });
    // Neither the files, their paths nor the message are in the log.
    const raw = JSON.stringify(one!.details);
    for (const secret of ["launch is on tuesday", "secret-plan", "docs/", "stays out of the log"]) expect(raw).not.toContain(secret);

    const second = await json<{ commit: { sha: string }; created: boolean }>(
      await commit(bob, {
        branch,
        actions: [
          { action: "update", path: "x.txt", content: "changed\n" },
          { action: "upsert", path: "y.txt", content: "y\n" },
          { action: "delete", path: "docs/secret-plan.txt" },
          { action: "create", path: "z.txt", content: "z\n" },
          { action: "move", path: "moved.txt", previousPath: "README.md" },
        ],
      }),
      201,
    );
    expect(second.created).toBe(false);
    const rows = entries("repo.commit").filter((row) => row.details.branch === branch);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.details).toEqual({ fullName: "alice/audited", branch, sha: second.commit.sha, parent: first.commit.sha, created: false, files: 5, actions: { update: 1, upsert: 1, delete: 1, create: 1, move: 1 } });
    expect(total()).toBe(before + 2);
  });

  test("the first commit of an empty repository: no parent; the branch becomes the default when the configured one is not it", async () => {
    const fresh = await t.repo({ owner: alice, name: unique("fresh") });
    t.collaborator(fresh, bob, "write");
    const made = await json<{ commit: { sha: string } }>(await commit(bob, { branch: "trunk", actions: [{ action: "create", path: "README.md", content: "# fresh\n" }] }, `alice/${fresh.name}`), 201);
    const [row] = entries("repo.commit", fresh);
    expect(row!.details).toEqual({ fullName: `alice/${fresh.name}`, branch: "trunk", sha: made.commit.sha, parent: null, created: true, files: 1, actions: { create: 1 }, defaultBranch: "trunk" });
    expect(row!.target_id).toBe(fresh.id);
    // Later commits to it change nothing about the default branch.
    await json(await commit(bob, { branch: "trunk", actions: [{ action: "create", path: "more.txt", content: "m\n" }] }, `alice/${fresh.name}`), 201);
    expect(entries("repo.commit", fresh)[1]!.details.defaultBranch).toBeUndefined();
  });

  test("refused commits leave nothing: stale head, protected branch, bad actions, nothing to commit, read-only, anonymous, archived", async () => {
    const branch = unique("careful");
    await json(await commit(bob, { branch, startFrom: "main", actions: [{ action: "create", path: "careful.txt", content: "c\n" }] }), 201);
    protect(repo, "frozen", "nobody");
    const before = total();
    const head = (await t.head(repo, branch))!;
    expect((await commit(bob, { branch, expectedHeadSha: mainSha, actions: [{ action: "create", path: "stale.txt", content: "s\n" }] })).status).toBe(409);
    expect((await commit(bob, { branch: "frozen", startFrom: "main", actions: [{ action: "create", path: "f.txt", content: "f\n" }] })).status).toBe(412);
    expect((await commit(bob, { branch, actions: [{ action: "create", path: "careful.txt", content: "again\n" }] })).status).toBe(409);
    expect((await commit(bob, { branch, actions: [{ action: "update", path: "careful.txt", content: "c\n" }] })).status).toBe(400); // nothing changes
    expect((await commit(bob, { branch, actions: [{ action: "create", path: "../escape.txt", content: "e\n" }] })).status).toBe(400);
    expect((await commit(carol, { branch, actions: [{ action: "create", path: "r.txt", content: "r\n" }] })).status).toBe(403);
    expect((await commit(null, { branch, actions: [{ action: "create", path: "a.txt", content: "a\n" }] })).status).toBe(404);
    t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), repo.id);
    try {
      expect((await commit(alice, { branch, actions: [{ action: "create", path: "ar.txt", content: "a\n" }] })).status).toBe(403);
    } finally {
      t.ctx.db.query("UPDATE repositories SET archived_at = NULL WHERE id = ?").run(repo.id);
    }
    expect(total()).toBe(before);
    expect(await t.head(repo, branch)).toBe(head);
  });
});

describe("through an MCP client", () => {
  test("the tools' changes are audited like anyone's, with the client's ID in the details", async () => {
    protect(repo, "frozen", "nobody");
    const { client, tokens } = await signInClient(t, bob, { name: "Coding agent" });
    const mcp = mcpClient(t, tokens.access_token);
    const branch = unique("agent");
    const before = total();

    expect((await mcp.call("create_branch", { repo: "alice/audited", name: branch })).isError).toBeFalsy();
    const created = entries("repo.branch.create").filter((row) => row.details.branch === branch);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ actor_id: bob.user.id, target_type: "repo", target_id: repo.id });
    expect(created[0]!.details).toEqual({ fullName: "alice/audited", branch, sha: mainSha, from: "main", oauthClientId: client.client_id });

    const result = await mcp.call("commit_files", {
      repo: "alice/audited",
      branch,
      message: "From the agent",
      actions: [
        { action: "create", path: "agent.txt", content: "agent notes: nothing secret should land in the audit log" },
        { action: "create", path: "readme-copy.txt", content: "copy\n" },
      ],
    });
    expect(result.isError).toBeFalsy();
    const committed = entries("repo.commit").filter((row) => row.details.branch === branch);
    expect(committed).toHaveLength(1);
    expect(committed[0]!.actor_id).toBe(bob.user.id);
    expect(committed[0]!.details).toMatchObject({ fullName: "alice/audited", branch, parent: mainSha, created: false, files: 2, actions: { create: 2 }, oauthClientId: client.client_id });
    expect(committed[0]!.details.sha).toBe((await t.head(repo, branch))!);
    expect(JSON.stringify(committed[0]!.details)).not.toContain("agent notes");

    // A text replace is an update of the file.
    expect((await mcp.call("commit_files", { repo: "alice/audited", branch, message: "Edit", actions: [{ action: "replace", path: "agent.txt", oldText: "agent notes", newText: "agent remarks" }] })).isError).toBeFalsy();
    expect(entries("repo.commit").filter((row) => row.details.branch === branch)[1]!.details).toMatchObject({ files: 1, actions: { update: 1 }, oauthClientId: client.client_id });
    expect(total()).toBe(before + 3);

    // The same requests with a personal token carry no client.
    const own = unique("by-hand");
    await json(await post(bob, "/branches", { name: own }), 201);
    await json(await post(bob, "/commits", { branch: own, message: "By hand", actions: [{ action: "create", path: "hand.txt", content: "h\n" }] }), 201);
    for (const row of [...entries("repo.branch.create"), ...entries("repo.commit")].filter((entry) => entry.details.branch === own)) expect(row.details.oauthClientId).toBeUndefined();

    // What an agent is refused leaves nothing.
    const refused = total();
    expect(await mcp.fails("create_branch", { repo: "alice/audited", name: branch })).toBeTruthy(); // exists
    expect(await mcp.fails("commit_files", { repo: "alice/audited", branch: "frozen", startFrom: "main", message: "No", actions: [{ action: "create", path: "n.txt", content: "n\n" }] })).toBeTruthy(); // protected
    expect(total()).toBe(refused);
  });

  test("a read-only OAuth grant cannot change refs, so nothing is recorded for it", async () => {
    const { tokens } = await signInClient(t, bob, { name: "Reader", scopes: ["read"] });
    const mcp = mcpClient(t, tokens.access_token);
    const before = total();
    expect(await mcp.fails("create_branch", { repo: "alice/audited", name: unique("readonly") })).toBeTruthy();
    expect(total()).toBe(before);
  });
});

describe("the log", () => {
  test("administrators find these entries by action or by prefix, with the person who made the change", async () => {
    const name = unique("listed");
    await json(await post(bob, "/branches", { name }), 201);
    await json(await post(bob, "/commits", { branch: name, message: "Listed", actions: [{ action: "create", path: `${name}.txt`, content: "l\n" }] }), 201);
    expect((await api(bob, `/branches/${name}`, { method: "DELETE" })).status).toBe(204);

    const commits = await root.json<Page<AuditEntry>>("/api/admin/audit?action=repo.commit&limit=100");
    const mine = commits.items.filter((entry) => entry.targetId === repo.id && entry.details?.branch === name);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ action: "repo.commit", targetType: "repo", actor: { id: bob.user.id, handle: "bob" }, ip: "127.0.0.1" });

    const branches = await root.json<Page<AuditEntry>>("/api/admin/audit?action=repo.branch&limit=100");
    const actions = branches.items.filter((entry) => entry.targetId === repo.id && entry.details?.branch === name).map((entry) => entry.action);
    expect(actions.sort()).toEqual(["repo.branch.create", "repo.branch.delete"]);

    // Everything a repository records, in one place: the prefix finds the ref changes next to the repository's other events.
    const all = await root.json<Page<AuditEntry>>("/api/admin/audit?action=repo&limit=100");
    expect(all.items.some((entry) => entry.action === "repo.commit")).toBe(true);
  });
});
