/**
 * The push pipeline's parts below git: the hook programs git starts, the Unix-socket server they call, the push
 * registry, the quarantine environment and the way the runtime starts and stops.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ZERO_SHA } from "../../shared/refs";
import { getRepo, type RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { getUser } from "../users-core";
import { parseUpdates } from "./hook";
import { quarantineEnv } from "./receive";
import { gitRuntime, HOOK_NAMES, hookScript, stopGitRuntime } from "./runtime";
import { type GitClient, gitClient, type GitServer, serveApp } from "./testing";

let t: TestApp;
let server: GitServer;
let client: GitClient;
let alice: TestUser, bob: TestUser;
let repo: RepoRow;
const HOOK_PROGRAM = join(import.meta.dir, "hook.ts");
const A = "a".repeat(40);
const B = "b".repeat(40);

beforeAll(async () => {
  t = await testApp();
  server = serveApp(t);
  client = await gitClient();
  alice = t.user({ handle: "alice" });
  bob = t.user({ handle: "bob" });
  repo = await t.repo({ owner: alice, name: "hooked", init: true });
  t.collaborator(repo, bob, "write");
});

afterAll(async () => {
  await server.stop();
  await client.cleanup();
  await stopGitRuntime(t.ctx);
  await t.cleanup();
});

/** Runs the hook program as git would (through its own script is covered by the push tests). */
async function runHook(name: string, env: Record<string, string>, input = "") {
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", HOOK_PROGRAM, name], {
    env: { PATH: process.env.PATH ?? "", HOME: client.dir, ...env },
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

/** Calls the hook server the way the hook program does. */
async function callHook(name: string, body: unknown, method = "POST") {
  const runtime = gitRuntime(t.ctx);
  runtime.ensureStarted();
  const res = await fetch(`http://git-mcp.invalid/${name}`, { unix: runtime.socketPath, method, body: method === "POST" ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as { ok: boolean; message?: string } };
}

const principalOf = (user: TestUser) => ({ kind: "user" as const, user: getUser(t.ctx.db, user.user.id)! });

describe("the hook programs", () => {
  test("they parse the lines git feeds them", () => {
    expect(parseUpdates(`${A} ${B} refs/heads/main\n${ZERO_SHA} ${B} refs/tags/v 1\n`)).toEqual([
      { oldSha: A, newSha: B, ref: "refs/heads/main" },
      { oldSha: ZERO_SHA, newSha: B, ref: "refs/tags/v 1" },
    ]);
    expect(parseUpdates("")).toEqual([]);
  });

  test("started without a push context they refuse (nothing updates a repository around the server)", async () => {
    for (const name of HOOK_NAMES) {
      const result = await runHook(name, {}, `${A} ${B} refs/heads/main\n`);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("can only be updated through the git-mcp server");
    }
    expect((await runHook("update", { GITMCP_HOOK_SOCKET: "/nonexistent", GITMCP_PUSH_TOKEN: "x" })).code).toBe(1);
  });

  test("when the server cannot be reached, pre-receive rejects (fail closed) and says why", async () => {
    const env = { GITMCP_HOOK_SOCKET: join(client.dir, "nobody-listens.sock"), GITMCP_PUSH_TOKEN: "a".repeat(32) };
    const pre = await runHook("pre-receive", env, `${A} ${B} refs/heads/main\n`);
    expect(pre.code).toBe(1);
    expect(pre.stderr).toContain("could not verify this push, so it was rejected");
    const post = await runHook("post-receive", env, `${A} ${B} refs/heads/main\n`);
    expect(post.code).toBe(1);
    expect(post.stderr).toContain("could not be recorded");
  });

  test("with the server, the answer decides: an accepted update exits 0, a refused one 1 with the reason", async () => {
    const runtime = gitRuntime(t.ctx);
    runtime.ensureStarted();
    const push = runtime.register({ repoId: repo.id, principal: principalOf(alice), transport: "http" });
    const env = { GITMCP_HOOK_SOCKET: runtime.socketPath, GITMCP_PUSH_TOKEN: push.token };
    try {
      const fine = await runHook("pre-receive", env, `${ZERO_SHA} ${B} refs/heads/fine\n`);
      expect(fine).toMatchObject({ code: 0, stderr: "" });
      const refused = await runHook("pre-receive", env, `${ZERO_SHA} ${B} refs/pull/1/head\n`);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("git-mcp: refs/pull/1/head cannot be pushed");
    } finally {
      await runtime.release(push);
    }
  });

  test("the generated scripts start the hook program from a fixed directory", () => {
    const script = hookScript("pre-receive", "/data/hooks", "/usr/local/bin/bun", "/app/server/git/hook.ts");
    expect(script).toBe(`#!/bin/sh\n# Written by git-mcp when it starts (server/git/runtime.ts); changes are overwritten.\ncd '/data/hooks' || exit 1\nexec '/usr/local/bin/bun' --no-env-file --no-install '/app/server/git/hook.ts' pre-receive\n`);
    expect(hookScript("post-receive", "/it's/here", "/b/bun", "/e.ts")).toContain("cd '/it'\\''s/here'");
  });
});

describe("the hook server", () => {
  test("it only answers POST /pre-receive and /post-receive with a valid body and a known push", async () => {
    expect((await callHook("pre-receive", {}, "GET")).status).toBe(404);
    expect((await callHook("update", {})).status).toBe(404);
    expect((await callHook("pre-receive", { token: "short", updates: [] })).status).toBe(400);
    expect((await callHook("pre-receive", { token: "t".repeat(32), updates: [{ oldSha: "nope", newSha: B, ref: "refs/heads/x" }] })).status).toBe(400);
    expect((await callHook("pre-receive", { token: "t".repeat(32), updates: [{ oldSha: A, newSha: B, ref: "refs/heads/x\u0000y" }] })).status).toBe(400);
    const unknown = await callHook("pre-receive", { token: "t".repeat(32), updates: [{ oldSha: A, newSha: B, ref: "refs/heads/x" }] });
    expect(unknown.status).toBe(403);
    expect(unknown.body.ok).toBe(false);
  });

  test("a push context stops working when the push is over", async () => {
    const runtime = gitRuntime(t.ctx);
    runtime.ensureStarted();
    const push = runtime.register({ repoId: repo.id, principal: principalOf(alice), transport: "http" });
    const update = { oldSha: ZERO_SHA, newSha: B, ref: "refs/heads/later" };
    expect((await callHook("pre-receive", { token: push.token, updates: [update] })).body.ok).toBe(true);
    await runtime.release(push);
    expect((await callHook("pre-receive", { token: push.token, updates: [update] })).status).toBe(403);
    expect(runtime.pushes.size).toBe(0);
  });

  test("rules are evaluated for the repository and principal the push was registered with, as they are now", async () => {
    const runtime = gitRuntime(t.ctx);
    runtime.ensureStarted();
    const carol = t.user({ handle: "carol" });
    t.collaborator(repo, carol, "write");
    const push = runtime.register({ repoId: repo.id, principal: principalOf(carol), transport: "http" });
    const create = { oldSha: ZERO_SHA, newSha: B, ref: "refs/heads/rules-check" };
    try {
      expect((await callHook("pre-receive", { token: push.token, updates: [create] })).body.ok).toBe(true);
      // Access taken away while the push is under way: the next check sees it.
      t.ctx.db.query("UPDATE repo_members SET role = 'read' WHERE repo_id = ? AND user_id = ?").run(repo.id, carol.user.id);
      const reduced = await callHook("pre-receive", { token: push.token, updates: [create] });
      expect(reduced.body).toMatchObject({ ok: false });
      expect(reduced.body.message).toContain("write access");
      t.ctx.db.query("UPDATE repo_members SET role = 'write' WHERE repo_id = ? AND user_id = ?").run(repo.id, carol.user.id);
      t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(carol.user.id);
      expect((await callHook("pre-receive", { token: push.token, updates: [create] })).body).toMatchObject({ ok: false, message: "You no longer have access to this repository" });
      t.ctx.db.query("DELETE FROM users WHERE id = ?").run(carol.user.id);
      expect((await callHook("pre-receive", { token: push.token, updates: [create] })).body).toMatchObject({ ok: false, message: "Your access to this repository was revoked" });
    } finally {
      await runtime.release(push);
    }
  });

  test("a deploy key that was removed or made read-only stops being able to push", async () => {
    const runtime = gitRuntime(t.ctx);
    runtime.ensureStarted();
    const now = new Date().toISOString();
    t.ctx.db.query("INSERT INTO deploy_keys (id, repo_id, title, key_type, public_key, fingerprint, read_only, created_at) VALUES ('dk1', ?, 'ci', 'ssh-ed25519', 'k', 'SHA256:dk1', 0, ?)").run(repo.id, now);
    const push = runtime.register({ repoId: repo.id, principal: { kind: "deploy_key", keyId: "dk1", repoId: repo.id, readOnly: false }, transport: "ssh" });
    const create = { oldSha: ZERO_SHA, newSha: B, ref: "refs/heads/by-key" };
    try {
      expect((await callHook("pre-receive", { token: push.token, updates: [create] })).body.ok).toBe(true);
      t.ctx.db.query("UPDATE deploy_keys SET read_only = 1 WHERE id = 'dk1'").run();
      expect((await callHook("pre-receive", { token: push.token, updates: [create] })).body.ok).toBe(false);
      t.ctx.db.query("DELETE FROM deploy_keys WHERE id = 'dk1'").run();
      expect((await callHook("pre-receive", { token: push.token, updates: [create] })).body).toMatchObject({ ok: false, message: "Your access to this repository was revoked" });
    } finally {
      await runtime.release(push);
    }
  });

  test("post-receive records the push: default branch, pushed state and a push event", async () => {
    const runtime = gitRuntime(t.ctx);
    runtime.ensureStarted();
    const fresh = await t.repo({ owner: alice, name: "recorded" });
    const sha = await t.commit(fresh, { branch: "elsewhere", files: { "a.txt": "a\n" }, emit: false });
    expect(getRepo(t.ctx.db, fresh.id)!.pushed_at).not.toBeNull(); // t.commit marks pushes; reset to see the hook do it
    t.ctx.db.query("UPDATE repositories SET is_empty = 1, pushed_at = NULL WHERE id = ?").run(fresh.id);
    const seen: unknown[] = [];
    const off = t.ctx.events.on("push", (event) => void seen.push(event));
    const push = runtime.register({ repoId: fresh.id, principal: principalOf(alice), transport: "http" });
    try {
      const answer = await callHook("post-receive", { token: push.token, updates: [{ oldSha: ZERO_SHA, newSha: sha, ref: "refs/heads/elsewhere" }] });
      expect(answer.body.ok).toBe(true);
    } finally {
      off();
      await runtime.release(push);
    }
    expect(getRepo(t.ctx.db, fresh.id)).toMatchObject({ default_branch: "elsewhere", is_empty: 0 });
    expect(getRepo(t.ctx.db, fresh.id)!.pushed_at).not.toBeNull();
    expect(seen).toEqual([{ repoId: fresh.id, actorId: alice.user.id, updates: [{ ref: "refs/heads/elsewhere", oldSha: ZERO_SHA, newSha: sha }], source: "push" }]);
  });
});

describe("the quarantine environment", () => {
  const gitDir = () => t.ctx.repos.path(repo.id);
  const objects = () => join(gitDir(), "objects");

  test("no quarantine means no extra environment", () => {
    expect(quarantineEnv(gitDir(), {})).toEqual({});
  });

  test("git's own quarantine directory is accepted, in the shapes git reports it", () => {
    const quarantine = `${gitDir()}/./objects/tmp_objdir-incoming-AbC123`;
    const env = quarantineEnv(gitDir(), { GIT_OBJECT_DIRECTORY: quarantine, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${gitDir()}/./objects`, GIT_QUARANTINE_PATH: quarantine });
    expect(env).toEqual({ GIT_OBJECT_DIRECTORY: join(objects(), "tmp_objdir-incoming-AbC123"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects(), GIT_QUARANTINE_PATH: join(objects(), "tmp_objdir-incoming-AbC123") });
    // Older git versions name it incoming-XXXXXX.
    expect(quarantineEnv(gitDir(), { GIT_QUARANTINE_PATH: join(objects(), "incoming-AbC123") })).not.toBeNull();
  });

  test("anything pointing elsewhere is refused", () => {
    const good = join(objects(), "tmp_objdir-incoming-AbC123");
    const other = join(t.ctx.repos.reposDir, "zz", "00000000-0000-0000-0000-000000000000.git", "objects");
    const refused: Record<string, string>[] = [
      { GIT_QUARANTINE_PATH: "/etc" },
      { GIT_QUARANTINE_PATH: objects() },
      { GIT_QUARANTINE_PATH: join(other, "tmp_objdir-incoming-AbC123") },
      { GIT_QUARANTINE_PATH: join(objects(), "..", "..", "tmp_objdir-incoming-AbC123") },
      { GIT_QUARANTINE_PATH: join(objects(), "pack") },
      { GIT_QUARANTINE_PATH: join(objects(), "tmp_objdir-incoming-AbC123", "nested") },
      { GIT_QUARANTINE_PATH: `${good}/../../elsewhere` },
      { GIT_QUARANTINE_PATH: good, GIT_OBJECT_DIRECTORY: join(objects(), "tmp_objdir-incoming-Other") },
      { GIT_QUARANTINE_PATH: good, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${objects()}:${other}` },
      { GIT_QUARANTINE_PATH: good, GIT_ALTERNATE_OBJECT_DIRECTORIES: other },
      { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects() },
    ];
    for (const env of refused) expect([env, quarantineEnv(gitDir(), env)]).toEqual([env, null]);
  });
});

describe("the runtime", () => {
  test("it starts lazily on the first push, writes the hooks and listens on a private socket; stopping removes the socket", async () => {
    const app = await testApp();
    const web = serveApp(app);
    const git = await gitClient();
    try {
      const owner = app.user({ handle: "owner" });
      const created = await app.repo({ owner, name: "lazy", init: true });
      const runtime = gitRuntime(app.ctx);
      expect(runtime.running).toBe(false);
      expect(existsSync(join(app.dataDir, "hooks"))).toBe(false);

      // Fetching does not need it.
      await git.ok(["clone", web.url("owner/lazy"), "c"], { as: owner });
      expect(runtime.running).toBe(false);

      const dir = join(git.dir, "c");
      await Bun.write(join(dir, "x.txt"), "x\n");
      await git.ok(["add", "."], { cwd: dir });
      await git.ok(["commit", "-m", "x"], { cwd: dir });
      await git.ok(["push", "origin", "HEAD:refs/heads/x"], { cwd: dir, as: owner });
      expect(runtime.running).toBe(true);
      for (const name of HOOK_NAMES) {
        const path = join(app.dataDir, "hooks", name);
        expect(statSync(path).mode & 0o777).toBe(0o755);
        expect(readFileSync(path, "utf8")).toContain(`'${HOOK_PROGRAM}' ${name}`);
      }
      const socket = runtime.socketPath;
      expect(socket).toBe(join(app.dataDir, "run", "hooks.sock"));
      expect(statSync(socket).mode & 0o077).toBe(0);
      expect(statSync(join(app.dataDir, "run")).mode & 0o077).toBe(0);
      expect(runtime.pushes.size).toBe(0);

      await stopGitRuntime(app.ctx);
      expect(runtime.running).toBe(false);
      expect(existsSync(socket)).toBe(false);

      // The next push starts it again.
      await Bun.write(join(dir, "y.txt"), "y\n");
      await git.ok(["add", "."], { cwd: dir });
      await git.ok(["commit", "-m", "y"], { cwd: dir });
      await git.ok(["push", "origin", "HEAD:refs/heads/y"], { cwd: dir, as: owner });
      expect(runtime.running).toBe(true);
      expect(await app.head(created, "y")).not.toBeNull();
    } finally {
      await web.stop();
      await git.cleanup();
      await stopGitRuntime(app.ctx);
      await app.cleanup();
    }
  });

  test("a data directory with a long path still gets a working socket (unix socket paths are short)", async () => {
    const base = await mkdtemp(join(tmpdir(), "git-mcp-long-"));
    const long = join(base, "a".repeat(60), "b".repeat(60), "data");
    mkdirSync(long, { recursive: true });
    const app = await testApp({ DATA_DIR: long });
    const web = serveApp(app);
    const git = await gitClient();
    try {
      const owner = app.user({ handle: "owner" });
      const created = await app.repo({ owner, name: "long", init: true });
      await git.ok(["clone", web.url("owner/long"), "c"], { as: owner });
      const dir = join(git.dir, "c");
      await Bun.write(join(dir, "x.txt"), "x\n");
      await git.ok(["add", "."], { cwd: dir });
      await git.ok(["commit", "-m", "x"], { cwd: dir });
      await git.ok(["push", "origin", "HEAD:refs/heads/x"], { cwd: dir, as: owner });
      expect(await app.head(created, "x")).not.toBeNull();
      const runtime = gitRuntime(app.ctx);
      expect(Buffer.byteLength(runtime.socketPath)).toBeLessThan(100);
      expect(runtime.socketPath.startsWith(long)).toBe(false);
      const socket = runtime.socketPath;
      await stopGitRuntime(app.ctx);
      expect(existsSync(socket)).toBe(false);
    } finally {
      await web.stop();
      await git.cleanup();
      await stopGitRuntime(app.ctx);
      await app.cleanup();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("when the data directory cannot hold the socket, a private directory in the temp directory is used", async () => {
    const app = await testApp();
    const web = serveApp(app);
    const git = await gitClient();
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (message: string) => void warnings.push(String(message));
    try {
      await writeFile(join(app.dataDir, "run"), "not a directory"); // listening in DATA_DIR/run is impossible now
      const owner = app.user({ handle: "owner" });
      const created = await app.repo({ owner, name: "fallback", init: true });
      await git.ok(["clone", web.url("owner/fallback"), "c"], { as: owner });
      const dir = join(git.dir, "c");
      await Bun.write(join(dir, "x.txt"), "x\n");
      await git.ok(["add", "."], { cwd: dir });
      await git.ok(["commit", "-m", "x"], { cwd: dir });
      await git.ok(["push", "origin", "HEAD:refs/heads/x"], { cwd: dir, as: owner });
      expect(await app.head(created, "x")).not.toBeNull();
      const runtime = gitRuntime(app.ctx);
      expect(runtime.socketPath.startsWith(tmpdir())).toBe(true);
      expect(statSync(join(runtime.socketPath, "..")).mode & 0o077).toBe(0);
      expect(warnings.join("\n")).toContain("using the temp directory instead");
      const socket = runtime.socketPath;
      await stopGitRuntime(app.ctx);
      expect(existsSync(socket)).toBe(false);
    } finally {
      console.warn = warn;
      await web.stop();
      await git.cleanup();
      await stopGitRuntime(app.ctx);
      await app.cleanup();
    }
  });

  test("hooks and settings inside a repository never run or apply: the server's hooks and rules do", async () => {
    const target = await t.repo({ owner: alice, name: "hostile", init: true });
    const gitDir = t.ctx.repos.path(target.id);
    const marker = join(client.dir, "hostile-marker");
    const script = `#!/bin/sh\necho "$0" >> '${marker}'\nexit 0\n`;
    await mkdir(join(gitDir, "hooks"), { recursive: true });
    const evil = join(client.dir, "evil-hooks");
    await mkdir(evil, { recursive: true });
    for (const name of ["pre-receive", "update", "post-receive", "post-update", "reference-transaction", "pre-auto-gc"]) {
      for (const dir of [join(gitDir, "hooks"), evil]) {
        await writeFile(join(dir, name), script);
        await chmod(join(dir, name), 0o755);
      }
    }
    await t.ctx.repos.git.run(["config", "core.hooksPath", evil], { gitDir });
    await t.ctx.repos.git.run(["config", "receive.denyNonFastForwards", "true"], { gitDir });
    await t.ctx.repos.git.run(["config", "receive.denyDeletes", "true"], { gitDir });
    const dir = join(client.dir, "hostile-work");
    await client.ok(["clone", server.url("alice/hostile"), dir], { as: alice });
    await Bun.write(join(dir, "n.txt"), "n\n");
    await client.ok(["add", "."], { cwd: dir });
    await client.ok(["commit", "-m", "n"], { cwd: dir });
    expect((await client.git(["push", "origin", "HEAD:refs/heads/ok"], { cwd: dir, as: alice })).code).toBe(0);
    // The repository's own deny rules do not apply (ours do): force push and deletion of an ordinary branch are allowed.
    await client.ok(["commit", "--amend", "-m", "rewritten"], { cwd: dir });
    expect((await client.git(["push", "--force", "origin", "HEAD:refs/heads/ok"], { cwd: dir, as: alice })).code).toBe(0);
    expect((await client.git(["push", "origin", ":refs/heads/ok"], { cwd: dir, as: alice })).code).toBe(0);
    // And the rules of the server still hold.
    expect((await client.git(["push", "origin", "HEAD:refs/pull/1/head"], { cwd: dir, as: alice })).code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});
