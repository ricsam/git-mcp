/**
 * The audit log of pushes that rewrite or remove history: force pushes (branches that did not fast-forward, moved tags)
 * as `repo.push.force` and deleted branches and tags as `repo.ref.delete`, once per push with the refs listed, with the
 * transport and who did it. Fast-forward pushes and new refs are not recorded.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ZERO_SHA } from "../../shared/refs";
import type { Page } from "../../shared/types";
import type { AuditEntry } from "../../shared/types";
import { now } from "../db";
import type { PushEvent } from "../events";
import type { RepoRow } from "../repos-core";
import { getUser } from "../users-core";
import { sshTestbed, type SshTestbed, type TestKey } from "../ssh/testing";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { AUDIT_REF_LIMIT } from "./receive";
import { gitRuntime, stopGitRuntime } from "./runtime";
import { type GitClient, gitClient, type GitRun, type GitServer, serveApp } from "./testing";

setDefaultTimeout(30_000);

let t: TestApp;
let server: GitServer;
let client: GitClient;
let alice: TestUser, carol: TestUser, dave: TestUser, root: TestUser;
let counter = 0;
const events: PushEvent[] = [];

beforeAll(async () => {
  t = await testApp();
  server = serveApp(t);
  client = await gitClient();
  alice = t.user({ handle: "alice" });
  carol = t.user({ handle: "carol" });
  dave = t.user({ handle: "dave" });
  root = t.user({ handle: "root", role: "admin" });
  t.ctx.events.on("push", (event) => void events.push(event));
});

afterAll(async () => {
  await server.stop();
  await client.cleanup();
  await stopGitRuntime(t.ctx);
  await t.cleanup();
});

/** alice's repository, carol may write, dave maintain. */
async function newRepo(): Promise<RepoRow> {
  const repo = await t.repo({ owner: alice, name: `audited-${++counter}`, init: true });
  t.collaborator(repo, carol, "write");
  t.collaborator(repo, dave, "maintain");
  return repo;
}

async function checkout(repo: RepoRow, as: TestUser): Promise<string> {
  const dir = join(client.dir, `work-${++counter}`);
  await client.ok(["clone", server.url(`alice/${repo.name}`), dir], { as });
  return dir;
}

async function commit(dir: string, name = `file-${++counter}.txt`): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), `${name} ${Math.random()}\n`);
  await client.ok(["add", "-A"], { cwd: dir });
  await client.ok(["commit", "-m", `Add ${name}`], { cwd: dir });
  return (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
}

/** Replaces the last commit: the next push of this branch is not a fast-forward. */
async function rewrite(dir: string): Promise<string> {
  await client.ok(["commit", "--amend", "-m", `Rewritten ${++counter}`], { cwd: dir });
  return (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
}

const push = (dir: string, args: string[], as: TestUser): Promise<GitRun> => client.git(["push", "origin", ...args], { cwd: dir, as });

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
function entries(repo: RepoRow, action: string): Row[] {
  return (t.ctx.db.query("SELECT * FROM audit_log WHERE action = ? AND target_id = ? ORDER BY id").all(action, repo.id) as (Row & { details: string })[]).map((row) => ({ ...row, details: JSON.parse(row.details) }));
}

const tokenIdOf = (user: TestUser) => (t.ctx.db.query("SELECT id FROM api_tokens WHERE user_id = ?").get(user.user.id) as { id: string }).id;
const branchSha = (repo: RepoRow, branch: string) => t.head(repo, branch);
const sorted = (refs: { ref: string }[]): any[] => [...refs].sort((a, b) => a.ref.localeCompare(b.ref));

describe("force pushes", () => {
  test("a branch that does not fast-forward is recorded once, with the ref, both commits, the transport, the user and the token", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/topic"], carol)).code).toBe(0);
    const before = (await branchSha(repo, "topic"))!;
    const after = await rewrite(dir);
    expect((await push(dir, ["--force", "HEAD:refs/heads/topic"], carol)).code).toBe(0);
    expect(await branchSha(repo, "topic")).toBe(after);

    const rows = entries(repo, "repo.push.force");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: carol.user.id, action: "repo.push.force", target_type: "repo", target_id: repo.id, ip: "127.0.0.1" });
    expect(rows[0]!.details).toEqual({
      fullName: `alice/${repo.name}`,
      transport: "http",
      actor: { kind: "user", id: carol.user.id, handle: "carol" },
      credential: { kind: "token", id: tokenIdOf(carol) },
      refs: [{ ref: "refs/heads/topic", oldSha: before, newSha: after, type: "branch" }],
    });
    expect(entries(repo, "repo.ref.delete")).toHaveLength(0);
  });

  test("plain pushes are not recorded: new branches, new tags, fast-forwards, no-ops", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/plain", "HEAD:refs/tags/v1"], carol)).code).toBe(0);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/plain"], carol)).code).toBe(0);
    await commit(dir);
    expect((await push(dir, ["--force", "HEAD:refs/heads/plain"], carol)).code).toBe(0); // forced flag, but a fast-forward
    expect((await push(dir, ["HEAD:refs/heads/plain"], carol)).output).toContain("Everything up-to-date");
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/main"], carol)).code).toBe(0);
    expect(entries(repo, "repo.push.force")).toHaveLength(0);
    expect(entries(repo, "repo.ref.delete")).toHaveLength(0);
  });

  test("several forced branches in one push are one entry that lists them all", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/one", "HEAD:refs/heads/two", "HEAD:refs/heads/three"], carol)).code).toBe(0);
    const olds = Object.fromEntries(await Promise.all(["one", "two", "three"].map(async (name) => [name, (await branchSha(repo, name))!])));
    const after = await rewrite(dir);
    // two of the three are rewritten, the third receives a fast-forward in the same push
    await client.ok(["checkout", "-q", "-b", "ahead", olds.three!], { cwd: dir });
    const ahead = await commit(dir);
    expect((await push(dir, ["--force", `${after}:refs/heads/one`, `${after}:refs/heads/two`, `${ahead}:refs/heads/three`], carol)).code).toBe(0);
    const rows = entries(repo, "repo.push.force");
    expect(rows).toHaveLength(1);
    expect(sorted(rows[0]!.details.refs)).toEqual([
      { ref: "refs/heads/one", oldSha: olds.one, newSha: after, type: "branch" },
      { ref: "refs/heads/two", oldSha: olds.two, newSha: after, type: "branch" },
    ]);
    expect(rows[0]!.details.total).toBeUndefined();
  });

  test("moving a tag is a force push of the tag", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, dave);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/tags/v1"], dave)).code).toBe(0);
    const before = (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    const after = await commit(dir);
    expect((await push(dir, ["--force", "HEAD:refs/tags/v1"], dave)).code).toBe(0);
    const rows = entries(repo, "repo.push.force");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details.refs).toEqual([{ ref: "refs/tags/v1", oldSha: before, newSha: after, type: "tag" }]);
    expect(rows[0]!.actor_id).toBe(dave.user.id);
  });

  test("a force push that is refused leaves no entry", async () => {
    const repo = await newRepo();
    t.ctx.db
      .query(
        `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, created_at, updated_at)
         VALUES (?, ?, 'locked', 'write', 'write', 0, 0, 0, 1, ?, ?)`,
      )
      .run(`rule-${++counter}`, repo.id, now(), now());
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/locked"], carol)).code).toBe(0);
    await rewrite(dir);
    const refused = await push(dir, ["--force", "HEAD:refs/heads/locked"], carol);
    expect(refused.output).toContain("force pushes are not allowed");
    const protectedDelete = await push(dir, [":refs/heads/locked"], carol);
    expect(protectedDelete.output).toContain("cannot be deleted");
    const defaultDelete = await push(dir, [":refs/heads/main"], dave);
    expect(defaultDelete.output).toContain("The default branch main cannot be deleted");
    expect(entries(repo, "repo.push.force")).toHaveLength(0);
    expect(entries(repo, "repo.ref.delete")).toHaveLength(0);
  });
});

describe("deletions", () => {
  test("deleting branches and tags in one push is one entry listing every ref with its last commit", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, dave);
    const sha = await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/x1", "HEAD:refs/heads/x2", "HEAD:refs/heads/keep", "HEAD:refs/tags/t1"], dave)).code).toBe(0);
    expect((await push(dir, [":refs/heads/x1", ":refs/heads/x2", ":refs/tags/t1"], dave)).code).toBe(0);
    const rows = entries(repo, "repo.ref.delete");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: dave.user.id, target_type: "repo", target_id: repo.id });
    expect(rows[0]!.details).toMatchObject({ fullName: `alice/${repo.name}`, transport: "http", actor: { kind: "user", id: dave.user.id, handle: "dave" } });
    expect(sorted(rows[0]!.details.refs)).toEqual([
      { ref: "refs/heads/x1", oldSha: sha, newSha: ZERO_SHA, type: "branch" },
      { ref: "refs/heads/x2", oldSha: sha, newSha: ZERO_SHA, type: "branch" },
      { ref: "refs/tags/t1", oldSha: sha, newSha: ZERO_SHA, type: "tag" },
    ]);
    expect(await branchSha(repo, "keep")).toBe(sha);
    expect(entries(repo, "repo.push.force")).toHaveLength(0);
  });

  test("one push that forces a branch and deletes another leaves one entry of each kind, each listing only its own refs", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/rewrite-me", "HEAD:refs/heads/delete-me"], carol)).code).toBe(0);
    const old = (await branchSha(repo, "rewrite-me"))!;
    const after = await rewrite(dir);
    events.length = 0;
    expect((await push(dir, ["--force", "HEAD:refs/heads/rewrite-me", ":refs/heads/delete-me"], carol)).code).toBe(0);
    const forced = entries(repo, "repo.push.force");
    const deleted = entries(repo, "repo.ref.delete");
    expect(forced).toHaveLength(1);
    expect(deleted).toHaveLength(1);
    expect(forced[0]!.details.refs).toEqual([{ ref: "refs/heads/rewrite-me", oldSha: old, newSha: after, type: "branch" }]);
    expect(deleted[0]!.details.refs).toEqual([{ ref: "refs/heads/delete-me", oldSha: old, newSha: ZERO_SHA, type: "branch" }]);
    expect(events).toHaveLength(1); // still one push event
  });

  test("a push of many deletions lists the first ones and says how many there were", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    const count = AUDIT_REF_LIMIT + 10;
    const names = Array.from({ length: count }, (_, i) => `bulk/${String(i).padStart(3, "0")}`);
    expect((await push(dir, names.map((name) => `HEAD:refs/heads/${name}`), carol)).code).toBe(0);
    expect((await push(dir, names.map((name) => `:refs/heads/${name}`), carol)).code).toBe(0);
    const rows = entries(repo, "repo.ref.delete");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details.refs).toHaveLength(AUDIT_REF_LIMIT);
    expect(rows[0]!.details).toMatchObject({ total: count, truncated: true });
    expect(JSON.stringify(rows[0]!.details).length).toBeLessThan(16 * 1024);
  });
});

describe("the record", () => {
  test("administrators read it through the audit API: who, what, where", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/api"], carol)).code).toBe(0);
    await rewrite(dir);
    expect((await push(dir, ["--force", "HEAD:refs/heads/api"], carol)).code).toBe(0);
    expect((await push(dir, [":refs/heads/api"], carol)).code).toBe(0);
    const forced = await root.json<Page<AuditEntry>>("/api/admin/audit?action=repo.push.force&limit=100");
    const mine = forced.items.filter((entry) => entry.targetId === repo.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ action: "repo.push.force", targetType: "repo", actor: { id: carol.user.id, handle: "carol" }, ip: "127.0.0.1" });
    const prefix = await root.json<Page<AuditEntry>>("/api/admin/audit?action=repo&limit=100");
    const actions = prefix.items.filter((entry) => entry.targetId === repo.id).map((entry) => entry.action);
    expect(actions.sort()).toEqual(["repo.push.force", "repo.ref.delete"]);
  });

  test("losing the audit entry does not fail a push that went through", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/fragile"], carol)).code).toBe(0);
    const after = await rewrite(dir);
    const error = console.error;
    const logged: string[] = [];
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    t.ctx.db.exec("ALTER TABLE audit_log RENAME TO audit_log_away");
    events.length = 0;
    try {
      const result = await push(dir, ["--force", "HEAD:refs/heads/fragile"], carol);
      expect(result.code).toBe(0);
      expect(result.output).not.toContain("remote: ");
    } finally {
      t.ctx.db.exec("ALTER TABLE audit_log_away RENAME TO audit_log");
      console.error = error;
    }
    expect(await branchSha(repo, "fragile")).toBe(after);
    expect(events).toHaveLength(1); // the push event still went out
    expect(logged.join("\n")).toContain(`Could not record the audit entry of a push to repository ${repo.id}`);
    expect(entries(repo, "repo.push.force")).toHaveLength(0);
  });

  test("details never hold tokens or file contents", async () => {
    const repo = await newRepo();
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/secret-ish"], carol)).code).toBe(0);
    await rewrite(dir);
    expect((await push(dir, ["--force", "HEAD:refs/heads/secret-ish"], carol)).code).toBe(0);
    const raw = (t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'repo.push.force' AND target_id = ?").get(repo.id) as { details: string }).details;
    expect(raw).not.toContain(carol.token);
    expect(raw).not.toMatch(/gmp_|Basic |Authorization/);
  });
});

describe("what post-receive sees", () => {
  const principal = (user: TestUser) => ({ kind: "user" as const, user: getUser(t.ctx.db, user.user.id)! });

  async function postReceive(push: ReturnType<ReturnType<typeof gitRuntime>["register"]>, updates: { oldSha: string; newSha: string; ref: string }[]) {
    const runtime = gitRuntime(t.ctx);
    const res = await fetch("http://git-mcp.invalid/post-receive", { unix: runtime.socketPath, method: "POST", body: JSON.stringify({ token: push.token, updates, env: {} }) });
    return (await res.json()) as { ok: boolean };
  }

  test("a force push that pre-receive did not look at is recognized from the commits themselves", async () => {
    const runtime = gitRuntime(t.ctx);
    runtime.ensureStarted();
    const repo = await newRepo();
    const mainSha = (await branchSha(repo, "main"))!;
    const unrelated = await t.commit(repo, { branch: "unrelated-root", files: { "other.txt": "other\n" }, emit: false });
    const descendant = await t.commit(repo, { branch: "descendant", from: "main", files: { "next.txt": "next\n" }, emit: false });
    const push = runtime.register({ repoId: repo.id, principal: principal(alice), transport: "http", remoteAddress: "198.51.100.4" });
    try {
      expect((await postReceive(push, [{ oldSha: mainSha, newSha: unrelated, ref: "refs/heads/rewritten" }, { oldSha: mainSha, newSha: descendant, ref: "refs/heads/fast-forward" }])).ok).toBe(true);
    } finally {
      await runtime.release(push);
    }
    const rows = entries(repo, "repo.push.force");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details.refs).toEqual([{ ref: "refs/heads/rewritten", oldSha: mainSha, newSha: unrelated, type: "branch" }]);
    expect(rows[0]).toMatchObject({ ip: "198.51.100.4", actor_id: alice.user.id });
  });

  test("an SSH key is recorded as the credential when the transport knows it", async () => {
    const runtime = gitRuntime(t.ctx);
    runtime.ensureStarted();
    const repo = await newRepo();
    const sha = (await branchSha(repo, "main"))!;
    const push = runtime.register({ repoId: repo.id, principal: principal(carol), transport: "ssh", sshKeyId: "ssh-key-1" });
    try {
      await postReceive(push, [{ oldSha: sha, newSha: ZERO_SHA, ref: "refs/tags/gone" }]);
    } finally {
      await runtime.release(push);
    }
    const rows = entries(repo, "repo.ref.delete");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({ transport: "ssh", credential: { kind: "ssh_key", id: "ssh-key-1" }, actor: { kind: "user", handle: "carol" } });
    expect(rows[0]!.ip).toBeNull();
  });
});

describe("over SSH", () => {
  let bed: SshTestbed;
  let owner: TestUser, writer: TestUser;
  let writerKey: TestKey, deployKey: TestKey;
  let repo: RepoRow;
  let deployKeyId: string;
  let writerKeyId: string;

  beforeAll(async () => {
    bed = await sshTestbed();
    owner = bed.t.user({ handle: "owner" });
    writer = bed.t.user({ handle: "writer" });
    repo = await bed.t.repo({ owner, name: "ssh-audited", init: true });
    bed.t.collaborator(repo, writer, "write");
    [writerKey, deployKey] = await Promise.all([bed.key(), bed.key()]);
    const added = await writer.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: writerKey.publicKey }) });
    if (added.status !== 201) throw new Error(`could not add the key: ${added.status} ${await added.text()}`);
    writerKeyId = ((await added.json()) as { id: string }).id;
    const deploy = await owner.request(`/api/repos/owner/ssh-audited/deploy-keys`, { method: "POST", body: JSON.stringify({ key: deployKey.publicKey, title: "ci", readOnly: false }) });
    if (deploy.status !== 201) throw new Error(`could not add the deploy key: ${deploy.status} ${await deploy.text()}`);
    deployKeyId = ((await deploy.json()) as { id: string }).id;
  });

  afterAll(async () => {
    await bed.cleanup();
  });

  const rows = (action: string) =>
    (bed.t.ctx.db.query("SELECT * FROM audit_log WHERE action = ? AND target_id = ? ORDER BY id").all(action, repo.id) as (Row & { details: string })[]).map((row) => ({ ...row, details: JSON.parse(row.details) as Record<string, any> }));

  async function work(key: TestKey, name: string) {
    const dir = join(bed.git.dir, name);
    const cloned = await bed.gitAs(key, ["clone", bed.url("owner/ssh-audited"), dir]);
    if (cloned.code !== 0) throw new Error(cloned.output);
    await writeFile(join(dir, `${name}.txt`), `${name}\n`);
    await bed.git.ok(["add", "-A"], { cwd: dir });
    await bed.git.ok(["commit", "-m", name], { cwd: dir });
    return dir;
  }

  test("a user's force push and deletion over SSH are recorded with the transport", async () => {
    const dir = await work(writerKey, "by-user");
    expect((await bed.gitAs(writerKey, ["push", "origin", "HEAD:refs/heads/ssh-topic"], { cwd: dir })).code).toBe(0);
    const old = (await bed.t.head(repo, "ssh-topic"))!;
    await bed.git.ok(["commit", "--amend", "-m", "again"], { cwd: dir });
    const rewritten = (await bed.git.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    expect((await bed.gitAs(writerKey, ["push", "--force", "origin", "HEAD:refs/heads/ssh-topic"], { cwd: dir })).code).toBe(0);
    expect((await bed.gitAs(writerKey, ["push", "origin", ":refs/heads/ssh-topic"], { cwd: dir })).code).toBe(0);
    const forced = rows("repo.push.force");
    const deleted = rows("repo.ref.delete");
    expect(forced).toHaveLength(1);
    expect(forced[0]).toMatchObject({ actor_id: writer.user.id, ip: "127.0.0.1" });
    expect(forced[0]!.details).toMatchObject({ transport: "ssh", actor: { kind: "user", handle: "writer" }, credential: { kind: "ssh_key", id: writerKeyId }, refs: [{ ref: "refs/heads/ssh-topic", oldSha: old, newSha: rewritten, type: "branch" }] });
    expect(deleted).toHaveLength(1);
    expect(deleted[0]!.details).toMatchObject({ transport: "ssh", refs: [{ ref: "refs/heads/ssh-topic", oldSha: rewritten, newSha: ZERO_SHA, type: "branch" }] });
  });

  test("a deploy key is recorded as the key, with its title and no user", async () => {
    const dir = await work(deployKey, "by-deploy-key");
    expect((await bed.gitAs(deployKey, ["push", "origin", "HEAD:refs/heads/ci-branch"], { cwd: dir })).code).toBe(0);
    expect((await bed.gitAs(deployKey, ["push", "origin", ":refs/heads/ci-branch"], { cwd: dir })).code).toBe(0);
    const deleted = rows("repo.ref.delete").filter((row) => row.details.refs.some((ref: { ref: string }) => ref.ref === "refs/heads/ci-branch"));
    expect(deleted).toHaveLength(1);
    expect(deleted[0]!.actor_id).toBeNull();
    expect(deleted[0]!.details).toMatchObject({ transport: "ssh", actor: { kind: "deploy_key", id: deployKeyId, title: "ci" } });
    expect(deleted[0]!.details.credential).toBeUndefined();
    expect(deleted[0]!.details.refs).toHaveLength(1);
  });
});
