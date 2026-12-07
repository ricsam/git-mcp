/**
 * Pushing over smart HTTP with a real git client: who may push, branch protection and the other push rules (enforced by
 * the pre-receive hook), the first push choosing the default branch, push events, size limits and concurrency.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ZERO_SHA } from "../../shared/refs";
import type { RepoRole } from "../../shared/types";
import { now } from "../db";
import type { PushEvent } from "../events";
import type { GroupRow } from "../groups-core";
import type { RepoRow } from "../repos-core";
import { getRepo } from "../repos-core";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { gitRuntime, stopGitRuntime } from "./runtime";
import { type GitClient, type GitRun, gitClient, type GitServer, serveApp } from "./testing";

let t: TestApp;
let server: GitServer;
let client: GitClient;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, erin: TestUser, frank: TestUser, root: TestUser;
let team: GroupRow;
const events: PushEvent[] = [];

beforeAll(async () => {
  t = await testApp();
  server = serveApp(t);
  client = await gitClient();
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  erin = t.user({ name: "Erin", handle: "erin" });
  frank = t.user({ name: "Frank", handle: "frank", scopes: ["read"] });
  root = t.user({ name: "Root", handle: "root", role: "admin" });
  team = t.group({ name: "Team", slug: "team", admin: alice });
  t.ctx.events.on("push", (event) => void events.push(event));
});

afterAll(async () => {
  await server.stop();
  await client.cleanup();
  await t.cleanup();
});

let counter = 0;
const unique = (prefix: string) => `${prefix}-${++counter}`;

/** A repository of alice's with the given collaborators (carol write, dave maintain, erin read, frank write). */
async function repoWith(options: { visibility?: "private" | "internal" | "public"; init?: boolean; owner?: TestUser | GroupRow; defaultBranch?: string; name?: string } = {}) {
  const repo = await t.repo({ owner: options.owner ?? alice, name: options.name ?? unique("r"), visibility: options.visibility ?? "private", init: options.init ?? true, defaultBranch: options.defaultBranch });
  const roles: [TestUser, RepoRole][] = [[carol, "write"], [dave, "maintain"], [erin, "read"], [frank, "write"]];
  for (const [user, role] of roles) t.collaborator(repo, user, role);
  return repo;
}

const fullName = (repo: RepoRow) => `${repo.namespace_id === (t.ctx.db.query("SELECT id FROM namespaces WHERE path = 'alice'").get() as { id: string }).id ? "alice" : "team"}/${repo.name}`;

/** Clones a repository into a fresh working copy. */
async function checkout(repo: RepoRow, as?: TestUser): Promise<string> {
  const dir = join(client.dir, unique("work"));
  await client.ok(["clone", server.url(fullName(repo)), dir], { as });
  return dir;
}

/** Writes files and commits; returns the new commit. */
async function commit(dir: string, files: Record<string, string> = { [`file-${++counter}.txt`]: `content ${counter}\n` }, message = "A commit"): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  await client.ok(["add", "-A"], { cwd: dir });
  await client.ok(["commit", "-m", message], { cwd: dir });
  return (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
}

const push = (dir: string, args: string[], as?: TestUser, extra: { config?: Record<string, string>; env?: Record<string, string> } = {}): Promise<GitRun> =>
  client.git(["push", "origin", ...args], { cwd: dir, as, ...extra });

let ruleCounter = 0;
function protect(repo: RepoRow, pattern: string, rule: { pushRole?: RepoRole | "nobody"; forcePush?: boolean; deletion?: boolean } = {}) {
  t.ctx.db
    .query(
      `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'write', ?, ?, 0, 1, ?, ?)`,
    )
    .run(`rule-${++ruleCounter}`, repo.id, pattern, rule.pushRole ?? "write", rule.forcePush ? 1 : 0, rule.deletion ? 1 : 0, now(), now());
}

const branchSha = (repo: RepoRow, branch: string) => t.head(repo, branch);
const hasObject = async (repo: RepoRow, sha: string) => t.ctx.repos.git.test(["cat-file", "-e", `${sha}^{commit}`], { gitDir: t.ctx.repos.path(repo.id) });

describe("who may push", () => {
  test("write access pushes branches; the push event says who pushed what", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    const before = (await branchSha(repo, "main"))!;
    const sha = await commit(dir);
    events.length = 0;
    const result = await push(dir, ["HEAD:refs/heads/feature"], carol);
    expect(result.code).toBe(0);
    expect(result.output).toContain("[new branch]");
    expect(await branchSha(repo, "feature")).toBe(sha);
    expect(events).toEqual([{ repoId: repo.id, actorId: carol.user.id, updates: [{ ref: "refs/heads/feature", oldSha: ZERO_SHA, newSha: sha }], source: "push" }]);

    // A fast-forward: the event carries the old and the new commit.
    const next = await commit(dir);
    events.length = 0;
    expect((await push(dir, ["HEAD:refs/heads/feature"], carol)).code).toBe(0);
    expect(events.map((e) => e.updates)).toEqual([[{ ref: "refs/heads/feature", oldSha: sha, newSha: next }]]);
    expect(before).not.toBe(sha);
  });

  test("a push marks the repository as pushed to", async () => {
    const repo = await repoWith({ init: false });
    expect(getRepo(t.ctx.db, repo.id)!).toMatchObject({ is_empty: 1, pushed_at: null });
    const dir = join(client.dir, unique("empty"));
    await client.ok(["clone", server.url(fullName(repo)), dir], { as: alice });
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/main"], alice)).code).toBe(0);
    const row = getRepo(t.ctx.db, repo.id)!;
    expect(row.is_empty).toBe(0);
    expect(row.pushed_at).not.toBeNull();
  });

  test("owners, group members with write, collaborators and instance administrators may push", async () => {
    const mine = await repoWith();
    const grouped = await t.repo({ owner: team, name: unique("grouped"), init: true });
    t.addMember(team, carol, "write");
    t.addMember(team, erin, "read");
    for (const [repo, user] of [[mine, alice], [mine, dave], [mine, root], [grouped, alice], [grouped, carol], [grouped, root]] as const) {
      const dir = await checkout(repo, user);
      await commit(dir);
      const result = await push(dir, [`HEAD:refs/heads/by-${user.user.handle}`], user);
      expect([user.user.handle, result.code, result.output.includes("remote:") ? result.output : ""]).toEqual([user.user.handle, 0, ""]);
      expect(await branchSha(repo, `by-${user.user.handle}`)).not.toBeNull();
    }
    const dir = await checkout(grouped, erin);
    await commit(dir);
    const refused = await push(dir, ["HEAD:refs/heads/by-erin"], erin);
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("You need write access to push to this repository (your access: read)");
    expect(await branchSha(grouped, "by-erin")).toBeNull();
  });

  test("read-only roles, plain internal readers and read-only tokens are refused before anything is sent", async () => {
    const repo = await repoWith({ visibility: "internal" });
    const dir = await checkout(repo, bob);
    await commit(dir);
    events.length = 0;
    // erin has the read role, bob reads because the repository is internal.
    for (const user of [erin, bob]) {
      const result = await push(dir, ["HEAD:refs/heads/nope"], user);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("remote: You need write access to push to this repository");
      expect(result.output).toContain("403");
    }
    // frank may write, but his token only has the read scope.
    const scope = await push(dir, ["HEAD:refs/heads/nope"], frank);
    expect(scope.code).not.toBe(0);
    expect(scope.output).toContain("remote: This access token lacks the write scope");
    expect(await branchSha(repo, "nope")).toBeNull();
    expect(events).toEqual([]);
  });

  test("anonymous callers cannot push, not even to a public repository", async () => {
    const repo = await repoWith({ visibility: "public" });
    const dir = await checkout(repo);
    await commit(dir);
    const result = await push(dir, ["HEAD:refs/heads/nope"]);
    expect(result.code).not.toBe(0);
    expect(await branchSha(repo, "nope")).toBeNull();
    const raw = await fetch(`${server.origin}/${fullName(repo)}.git/info/refs?service=git-receive-pack`);
    expect(raw.status).toBe(401);
    expect(raw.headers.get("WWW-Authenticate")).toBe('Basic realm="git-mcp"');
  });

  test("people who cannot read a private repository are told it does not exist", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, alice);
    await commit(dir);
    const result = await push(dir, ["HEAD:refs/heads/nope"], bob);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("remote: Repository not found");
  });

  test("archived repositories can be cloned but not pushed to", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, alice);
    await commit(dir);
    t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), repo.id);
    const result = await push(dir, ["HEAD:refs/heads/nope"], alice);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("This repository is archived and read-only");
    expect(await branchSha(repo, "nope")).toBeNull();
    expect((await checkout(repo, alice)).length).toBeGreaterThan(0);
  });

  test("a user who is disabled loses the token at once", async () => {
    const repo = await repoWith();
    const sam = t.user({ handle: unique("sam") });
    t.collaborator(repo, sam, "write");
    const dir = await checkout(repo, sam);
    await commit(dir);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(sam.user.id);
    const result = await push(dir, ["HEAD:refs/heads/nope"], sam);
    expect(result.code).not.toBe(0);
    expect(await branchSha(repo, "nope")).toBeNull();
  });

  test("the rules apply to forks like to any repository", async () => {
    const source = await repoWith({ visibility: "public" });
    const fork = await t.repo({ owner: bob, name: unique("fork"), forkOf: source });
    const dir = join(client.dir, unique("fork-work"));
    await client.ok(["clone", server.url(`bob/${fork.name}`), dir], { as: bob });
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/mine"], bob)).code).toBe(0);
    expect(await branchSha(fork, "mine")).not.toBeNull();
    expect((await push(dir, ["HEAD:refs/heads/theirs"], erin)).code).not.toBe(0);
  });
});

describe("push rules", () => {
  test("a protected branch that nobody may push to can only change by merging", async () => {
    const repo = await repoWith();
    protect(repo, "main", { pushRole: "nobody" });
    const dir = await checkout(repo, alice);
    const before = (await branchSha(repo, "main"))!;
    const sha = await commit(dir);
    events.length = 0;
    for (const user of [carol, alice, root]) {
      const result = await push(dir, ["HEAD:refs/heads/main"], user);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("remote: git-mcp: Branch main is protected: changes must be merged through a merge or pull request");
      expect(result.output).toContain("[remote rejected]");
    }
    expect(await branchSha(repo, "main")).toBe(before);
    expect(events).toEqual([]);
    // Other branches are unaffected, and rejected objects are not kept.
    expect(await hasObject(repo, sha)).toBe(false);
    expect((await push(dir, ["HEAD:refs/heads/other"], carol)).code).toBe(0);
    expect(await branchSha(repo, "other")).toBe(sha);
  });

  test("a push role limits who may push to matching branches", async () => {
    const repo = await repoWith();
    protect(repo, "release/*", { pushRole: "maintain" });
    const dir = await checkout(repo, carol);
    const sha = await commit(dir);
    const denied = await push(dir, ["HEAD:refs/heads/release/1.0"], carol);
    expect(denied.code).not.toBe(0);
    expect(denied.output).toContain("Branch release/1.0 is protected by release/*: pushing requires the maintain role");
    expect((await push(dir, ["HEAD:refs/heads/release/1.0"], dave)).code).toBe(0);
    expect(await branchSha(repo, "release/1.0")).toBe(sha);
    // The pattern matches within one path segment only.
    expect((await push(dir, ["HEAD:refs/heads/release/series/deeper"], carol)).code).toBe(0);
  });

  test("force pushes are refused unless the rule allows them; unprotected branches take them", async () => {
    const repo = await repoWith();
    protect(repo, "locked", { pushRole: "write" });
    protect(repo, "relaxed", { pushRole: "write", forcePush: true });
    const dir = await checkout(repo, carol);
    await commit(dir);
    for (const branch of ["locked", "relaxed", "plain"]) expect((await push(dir, [`HEAD:refs/heads/${branch}`], carol)).code).toBe(0);
    const original = (await branchSha(repo, "locked"))!;
    // Rewrite history: the new commit is not a descendant of the old one.
    await client.ok(["commit", "--amend", "-m", "Rewritten"], { cwd: dir });
    const rewritten = (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    const refused = await push(dir, ["--force", "HEAD:refs/heads/locked"], carol);
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("Branch locked is protected: force pushes are not allowed");
    expect(await branchSha(repo, "locked")).not.toBe(rewritten);
    expect(await hasObject(repo, rewritten)).toBe(false);
    for (const branch of ["relaxed", "plain"]) {
      events.length = 0;
      expect((await push(dir, ["--force", `HEAD:refs/heads/${branch}`], carol)).code).toBe(0);
      expect(await branchSha(repo, branch)).toBe(rewritten);
      expect(events[0]!.updates[0]!.ref).toBe(`refs/heads/${branch}`);
    }
    // A plain fast-forward to a protected branch is fine.
    await client.ok(["reset", "--hard", original], { cwd: dir });
    const next = await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/locked"], carol)).code).toBe(0);
    expect(await branchSha(repo, "locked")).toBe(next);
  });

  test("a force push is recognized even when the new commits are only in the push (quarantine)", async () => {
    const repo = await repoWith();
    protect(repo, "locked", { pushRole: "write" });
    const dir = await checkout(repo, carol);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/locked"], carol)).code).toBe(0);
    // Two new commits on a new root: unrelated to the old head, and neither exists in the repository yet.
    await client.ok(["checkout", "--orphan", "unrelated"], { cwd: dir });
    await commit(dir, { "x.txt": "x\n" }, "Unrelated one");
    const tip = await commit(dir, { "y.txt": "y\n" }, "Unrelated two");
    const refused = await push(dir, ["--force", "HEAD:refs/heads/locked"], carol);
    expect(refused.output).toContain("force pushes are not allowed");
    expect(await hasObject(repo, tip)).toBe(false);
  });

  test("deleting branches: allowed for ordinary branches, not for protected ones or the default branch", async () => {
    const repo = await repoWith();
    protect(repo, "keep/*", { pushRole: "write" });
    protect(repo, "droppable", { pushRole: "write", deletion: true });
    const dir = await checkout(repo, carol);
    await commit(dir);
    for (const branch of ["scratch", "keep/a", "droppable"]) expect((await push(dir, [`HEAD:refs/heads/${branch}`], carol)).code).toBe(0);
    events.length = 0;
    const sha = (await branchSha(repo, "scratch"))!;
    expect((await push(dir, [":refs/heads/scratch"], carol)).code).toBe(0);
    expect(await branchSha(repo, "scratch")).toBeNull();
    expect(events.map((e) => e.updates)).toEqual([[{ ref: "refs/heads/scratch", oldSha: sha, newSha: ZERO_SHA }]]);
    expect((await push(dir, [":refs/heads/droppable"], carol)).code).toBe(0);
    const kept = await push(dir, [":refs/heads/keep/a"], carol);
    expect(kept.output).toContain("Branch keep/a is protected by keep/*: it cannot be deleted");
    expect(await branchSha(repo, "keep/a")).not.toBeNull();
    for (const user of [alice, root]) {
      const main = await push(dir, [":refs/heads/main"], user);
      expect(main.code).not.toBe(0);
      expect(main.output).toContain("The default branch main cannot be deleted");
    }
    expect(await branchSha(repo, "main")).not.toBeNull();
  });

  test("tags: write creates them, moving or deleting needs maintain", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    const first = await commit(dir);
    expect((await push(dir, ["HEAD:refs/tags/v1"], carol)).code).toBe(0);
    expect(await t.ctx.repos.git.text(["rev-parse", "refs/tags/v1"], { gitDir: t.ctx.repos.path(repo.id) })).toContain(first);
    const second = await commit(dir);
    const moved = await push(dir, ["--force", "HEAD:refs/tags/v1"], carol);
    expect(moved.code).not.toBe(0);
    expect(moved.output).toContain("Only maintainers can move or delete tags");
    expect((await push(dir, [":refs/tags/v1"], carol)).output).toContain("Only maintainers can move or delete tags");
    expect((await push(dir, ["--force", "HEAD:refs/tags/v1"], dave)).code).toBe(0);
    expect((await t.ctx.repos.git.text(["rev-parse", "refs/tags/v1"], { gitDir: t.ctx.repos.path(repo.id) })).trim()).toBe(second);
    expect((await push(dir, [":refs/tags/v1"], dave)).code).toBe(0);
    // Annotated tags and `git push --tags`.
    await client.ok(["tag", "-a", "v2", "-m", "Release two"], { cwd: dir });
    events.length = 0;
    expect((await push(dir, ["--tags"], carol)).code).toBe(0);
    expect(events.flatMap((e) => e.updates.map((u) => u.ref))).toContain("refs/tags/v2");
    expect((await t.ctx.repos.git.text(["cat-file", "-t", "refs/tags/v2"], { gitDir: t.ctx.repos.path(repo.id) })).trim()).toBe("tag");
  });

  test("only branches and tags can be pushed: server-managed and other refs are refused", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, alice);
    const sha = await commit(dir);
    events.length = 0;
    for (const ref of ["refs/pull/1/head", "refs/merge-requests/1/head", "refs/notes/commits", "refs/changes/01/1/1", "refs/remotes/origin/main", "refs/stash"]) {
      const result = await push(dir, [`HEAD:${ref}`], root);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain(`${ref} cannot be pushed: only branches (refs/heads/*) and tags (refs/tags/*) can`);
    }
    expect(events).toEqual([]);
    expect(await hasObject(repo, sha)).toBe(false);
  });

  test("one refused ref rejects the whole push, even with --atomic off", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    await commit(dir);
    events.length = 0;
    const result = await push(dir, ["HEAD:refs/heads/fine", "HEAD:refs/pull/9/head"], carol);
    expect(result.code).not.toBe(0);
    expect(await branchSha(repo, "fine")).toBeNull();
    expect(events).toEqual([]);
  });

  test("invalid branch names are refused", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    await commit(dir);
    const result = await push(dir, ["HEAD:refs/heads/-dash"], carol);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Invalid branch name");
  });

  test("a push with several updates is checked as a whole and reported as one event", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    const sha = await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/old"], carol)).code).toBe(0);
    await client.ok(["tag", "-a", "t1", "-m", "Tag"], { cwd: dir });
    const tag = (await client.ok(["rev-parse", "t1"], { cwd: dir })).stdout.trim();
    events.length = 0;
    const result = await push(dir, ["HEAD:refs/heads/new-a", "HEAD:refs/heads/new-b", "refs/tags/t1", ":refs/heads/old"], carol);
    expect(result.code).toBe(0);
    expect(events.length).toBe(1);
    expect(events[0]!.source).toBe("push");
    expect(events[0]!.actorId).toBe(carol.user.id);
    expect(events[0]!.updates).toHaveLength(4);
    expect(events[0]!.updates).toEqual(
      expect.arrayContaining([
        { ref: "refs/heads/new-a", oldSha: ZERO_SHA, newSha: sha },
        { ref: "refs/heads/new-b", oldSha: ZERO_SHA, newSha: sha },
        { ref: "refs/tags/t1", oldSha: ZERO_SHA, newSha: tag },
        { ref: "refs/heads/old", oldSha: sha, newSha: ZERO_SHA },
      ]),
    );
  });

  test("rejected pushes tell the user why in git's own words, and --atomic changes nothing", async () => {
    const repo = await repoWith();
    protect(repo, "main", { pushRole: "nobody" });
    const dir = await checkout(repo, carol);
    await commit(dir);
    const result = await push(dir, ["--atomic", "HEAD:refs/heads/ok", "HEAD:refs/heads/main"], carol);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("remote: git-mcp: Branch main is protected");
    expect(result.stderr).toContain("pre-receive hook declined");
    expect(await branchSha(repo, "ok")).toBeNull();
  });
});

describe("the first push", () => {
  /** An empty repository whose default branch is `defaultBranch`, cloned for alice. */
  async function emptyRepo(defaultBranch = "main") {
    const repo = await repoWith({ init: false, defaultBranch });
    const dir = join(client.dir, unique("empty"));
    await client.ok(["clone", server.url(fullName(repo)), dir], { as: alice });
    return { repo, dir };
  }
  const headOf = (repo: RepoRow) => t.ctx.repos.git.text(["symbolic-ref", "HEAD"], { gitDir: t.ctx.repos.path(repo.id) }).then((out) => out.trim());

  test("pushing the default branch keeps it", async () => {
    const { repo, dir } = await emptyRepo("trunk");
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/trunk"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, repo.id)!.default_branch).toBe("trunk");
    expect(await headOf(repo)).toBe("refs/heads/trunk");
  });

  test("pushing some other branch makes it the default branch, in the database and in HEAD", async () => {
    const { repo, dir } = await emptyRepo("main");
    await commit(dir, { "README.md": "# hello\n" });
    expect((await push(dir, ["HEAD:refs/heads/legacy"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, repo.id)!.default_branch).toBe("legacy");
    expect(await headOf(repo)).toBe("refs/heads/legacy");
    // A fresh clone checks out that branch.
    const fresh = join(client.dir, unique("fresh"));
    await client.ok(["clone", server.url(fullName(repo)), fresh], { as: alice });
    expect(await Bun.file(join(fresh, "README.md")).text()).toBe("# hello\n");
    expect((await client.ok(["branch", "--show-current"], { cwd: fresh })).stdout.trim()).toBe("legacy");
  });

  test("when several branches arrive at once, the configured default branch wins, then the usual names", async () => {
    const first = await emptyRepo("trunk");
    await commit(first.dir);
    expect((await push(first.dir, ["HEAD:refs/heads/a-feature", "HEAD:refs/heads/trunk", "HEAD:refs/heads/main"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, first.repo.id)!.default_branch).toBe("trunk");

    const second = await emptyRepo("release");
    await commit(second.dir);
    expect((await push(second.dir, ["HEAD:refs/heads/a-feature", "HEAD:refs/heads/master", "HEAD:refs/heads/develop"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, second.repo.id)!.default_branch).toBe("master");

    const third = await emptyRepo("release");
    await commit(third.dir);
    expect((await push(third.dir, ["HEAD:refs/heads/only-one"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, third.repo.id)!.default_branch).toBe("only-one");
  });

  test("tags alone choose nothing; the first branch afterwards does; later pushes never change it", async () => {
    const { repo, dir } = await emptyRepo("main");
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/tags/v0"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, repo.id)!.default_branch).toBe("main");
    expect(await t.head(repo, "main")).toBeNull();
    expect((await push(dir, ["HEAD:refs/heads/next"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, repo.id)!.default_branch).toBe("next");
    expect((await push(dir, ["HEAD:refs/heads/main"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, repo.id)!.default_branch).toBe("next");
    expect(await headOf(repo)).toBe("refs/heads/next");
  });

  test("a repository that already has its default branch keeps it", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, alice);
    await commit(dir);
    expect((await push(dir, ["HEAD:refs/heads/other"], alice)).code).toBe(0);
    expect(getRepo(t.ctx.db, repo.id)!.default_branch).toBe("main");
  });
});

describe("size limits and large pushes", () => {
  async function randomFile(dir: string, name: string, size: number) {
    const data = new Uint8Array(size);
    for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(i + 65536, data.length)));
    await Bun.write(join(dir, name), data);
    await client.ok(["add", "."], { cwd: dir });
    await client.ok(["commit", "-m", `Add ${name}`], { cwd: dir });
  }

  test("a pack beyond the instance's push limit is refused by git, and nothing is kept", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    const settings = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...settings, maxPushBytes: 100 * 1024 });
    try {
      events.length = 0;
      await randomFile(dir, "huge.bin", 400 * 1024);
      const refused = await push(dir, ["HEAD:refs/heads/huge"], carol);
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain("pack exceeds maximum allowed size");
      expect(await branchSha(repo, "huge")).toBeNull();
      expect(events).toEqual([]);
      // Within the limit it works.
      await client.ok(["reset", "--hard", "HEAD~1"], { cwd: dir });
      await randomFile(dir, "small.bin", 20 * 1024);
      expect((await push(dir, ["HEAD:refs/heads/small"], carol)).code).toBe(0);
      expect(await branchSha(repo, "small")).not.toBeNull();
    } finally {
      setInstanceSettings(t.ctx.db, settings);
    }
  });

  test("without a limit, large pushes (chunked uploads) work", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    const settings = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...settings, maxPushBytes: null });
    try {
      await randomFile(dir, "large.bin", 5 * 1024 * 1024);
      const result = await push(dir, ["HEAD:refs/heads/large"], carol);
      expect(result.code).toBe(0);
      const sha = (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
      expect(await branchSha(repo, "large")).toBe(sha);
      const back = join(client.dir, unique("back"));
      await client.ok(["clone", "--branch", "large", server.url(fullName(repo)), back], { as: carol });
      expect(await Bun.file(join(back, "large.bin")).exists()).toBe(true);
    } finally {
      setInstanceSettings(t.ctx.db, settings);
    }
  });

  test("a request announcing more than the limit allows is refused outright", async () => {
    const repo = await repoWith();
    const settings = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...settings, maxPushBytes: 1024 });
    try {
      const res = await fetch(`${server.origin}/${fullName(repo)}.git/git-receive-pack`, {
        method: "POST",
        headers: { Authorization: carol.basicAuth(), "Content-Type": "application/x-git-receive-pack-request" },
        body: new Uint8Array(6 * 1024 * 1024),
      });
      expect(res.status).toBe(413);
      expect(await res.text()).toContain("The push is larger than this server accepts (1 KiB)");
    } finally {
      setInstanceSettings(t.ctx.db, settings);
    }
  });
});

describe("protocol versions", () => {
  test("pushes work whatever protocol version the client prefers", async () => {
    const repo = await repoWith();
    const dir = await checkout(repo, carol);
    for (const version of ["0", "1", "2"]) {
      const sha = await commit(dir);
      const result = await push(dir, [`HEAD:refs/heads/v${version}`], carol, { config: { "protocol.version": version } });
      expect([version, result.code]).toEqual([version, 0]);
      expect(await branchSha(repo, `v${version}`)).toBe(sha);
    }
  });
});

describe("concurrent pushes", () => {
  test("pushes of different branches at the same time all succeed", async () => {
    const repo = await repoWith();
    const dirs = await Promise.all(Array.from({ length: 6 }, () => checkout(repo, carol)));
    const shas = await Promise.all(dirs.map((dir, i) => commit(dir, { [`parallel-${i}.txt`]: `${i}\n` })));
    events.length = 0;
    const results = await Promise.all(dirs.map((dir, i) => push(dir, [`HEAD:refs/heads/parallel-${i}`], carol)));
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0, 0, 0]);
    for (const [i, sha] of shas.entries()) expect(await branchSha(repo, `parallel-${i}`)).toBe(sha);
    expect(events.length).toBe(6);
    expect(new Set(events.flatMap((e) => e.updates.map((u) => u.ref))).size).toBe(6);
  });

  test("two pushes creating the same branch: one wins, the other is rejected, the repository stays consistent", async () => {
    const repo = await repoWith();
    const [one, two] = await Promise.all([checkout(repo, carol), checkout(repo, dave)]);
    const [a, b] = await Promise.all([commit(one, { "one.txt": "1\n" }), commit(two, { "two.txt": "2\n" })]);
    events.length = 0;
    const [r1, r2] = await Promise.all([push(one, ["HEAD:refs/heads/contested"], carol), push(two, ["HEAD:refs/heads/contested"], dave)]);
    expect([r1.code === 0, r2.code === 0].filter(Boolean)).toHaveLength(1);
    const winner = r1.code === 0 ? a : b;
    expect(await branchSha(repo, "contested")).toBe(winner);
    expect(events.length).toBe(1);
    expect((await t.ctx.repos.git.run(["fsck", "--connectivity-only"], { gitDir: t.ctx.repos.path(repo.id) })).code).toBe(0);
  });

  test("pushes and fetches at the same time", async () => {
    const repo = await repoWith({ visibility: "public" });
    const writers = await Promise.all([checkout(repo, carol), checkout(repo, dave)]);
    await Promise.all(writers.map((dir, i) => commit(dir, { [`w${i}.txt`]: "x\n" })));
    const readers = Array.from({ length: 4 }, () => client.git(["clone", server.url(fullName(repo)), join(client.dir, unique("reader"))]));
    const pushes = writers.map((dir, i) => push(dir, [`HEAD:refs/heads/mixed-${i}`], i === 0 ? carol : dave));
    const results = await Promise.all([...readers, ...pushes]);
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
