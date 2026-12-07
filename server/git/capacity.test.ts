/**
 * GIT_MAX_CONCURRENCY and GIT_MAX_CONCURRENCY_PER_CLIENT with real git processes: processes are held open by clients
 * that never finish their request (deterministic: the slot count is read from the limiter, nothing depends on timing),
 * over HTTP with the real git client, through the service runner SSH uses, and over SSH with the real ssh client.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import type { Principal } from "../access";
import { getUser } from "../users-core";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { SSH_OPTIONS, sshTestbed, type SshTestbed, type TestKey } from "../ssh/testing";
import { GitBusyError, gitLimiter } from "./limits";
import { gitRuntime, stopGitRuntime } from "./runtime";
import { authorizeGitService, type GitServiceRequest, spawnGitService } from "./service";
import { type GitClient, gitClient, type GitServer, serveApp } from "./testing";

setDefaultTimeout(30_000);

const pkt = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await Bun.sleep(10);
  }
}

/** Collects what is logged with console.warn until restore() (the limiter logs refusals there). */
function captureWarnings() {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  return { lines, restore: () => void (console.warn = original) };
}

interface Held {
  /** Ends the request body: git sees the end of its input and exits. */
  finish(): Promise<void>;
  /** The client goes away. */
  abort(): void;
}

describe("over HTTP", () => {
  let t: TestApp;
  let server: GitServer;
  let client: GitClient;
  let alice: TestUser, bob: TestUser, carol: TestUser;
  let open: RepoRow, secret: RepoRow;
  let head: string;
  const held: Held[] = [];
  const limiter = () => gitLimiter(t.ctx);
  const active = (count: number) => until(() => limiter().active, (value) => value === count).then((value) => expect(value).toBe(count));

  beforeAll(async () => {
    // 4 processes in total, 2 per client: anonymous requests may use 3 of the 4 slots.
    t = await testApp({ GIT_MAX_CONCURRENCY: "4", GIT_MAX_CONCURRENCY_PER_CLIENT: "2", TRUST_PROXY: "1" });
    server = serveApp(t);
    client = await gitClient();
    alice = t.user({ handle: "alice" });
    bob = t.user({ handle: "bob" });
    carol = t.user({ handle: "carol" });
    open = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
    secret = await t.repo({ owner: alice, name: "secret", visibility: "private", init: true });
    head = (await t.head(open, "main"))!;
    t.collaborator(secret, bob, "write");
  });

  afterEach(async () => {
    for (const hold of held.splice(0)) hold.abort();
    await until(() => limiter().active, (value) => value === 0);
  });

  afterAll(async () => {
    await server.stop();
    await client.cleanup();
    await stopGitRuntime(t.ctx);
    await t.cleanup();
  });

  /** A fetch that never finishes: git waits for the rest of the request, holding its slot. */
  function hold(fullName: string, options: { as?: TestUser; address?: string } = {}): Held {
    const controller = new AbortController();
    let close = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode(pkt(`want ${head} ofs-delta\n`)));
        close = () => {
          try {
            stream.close();
          } catch {
            // already closed
          }
        };
      },
    });
    const response = fetch(`${server.origin}/${fullName}.git/git-upload-pack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-git-upload-pack-request",
        ...(options.as ? { Authorization: options.as.basicAuth() } : {}),
        ...(options.address ? { "X-Forwarded-For": options.address } : {}),
      },
      body,
      signal: controller.signal,
      // @ts-expect-error Bun's fetch accepts duplex for streamed bodies
      duplex: "half",
    }).then(
      (res) => res.arrayBuffer().catch(() => null),
      () => null,
    );
    const hold: Held = {
      finish: async () => {
        close();
        await response;
      },
      abort: () => controller.abort(),
    };
    held.push(hold);
    return hold;
  }

  /** An info/refs request (what every fetch starts with), as the client would send it. */
  async function probe(fullName: string, options: { as?: TestUser; address?: string; service?: string; method?: string } = {}) {
    const res = await fetch(`${server.origin}/${fullName}.git/info/refs?service=${options.service ?? "git-upload-pack"}`, {
      method: options.method,
      headers: { ...(options.as ? { Authorization: options.as.basicAuth() } : {}), ...(options.address ? { "X-Forwarded-For": options.address } : {}) },
    });
    return { status: res.status, retryAfter: res.headers.get("Retry-After"), type: res.headers.get("Content-Type"), challenge: res.headers.get("WWW-Authenticate"), text: await res.text() };
  }

  test("a signed-in user cannot run more than their share; other people are not affected", async () => {
    hold("alice/open", { as: alice });
    hold("alice/open", { as: alice });
    await active(2);
    const refused = await probe("alice/open", { as: alice });
    expect(refused.status).toBe(503);
    expect(refused.retryAfter).toBe("5");
    expect(refused.type).toStartWith("text/plain");
    expect(refused.text).toBe("You already have 2 git operations running, the most the server allows at once. Wait for one to finish and try again.\n");
    // The POST of a fetch is refused the same way.
    const post = await fetch(`${server.origin}/alice/open.git/git-upload-pack`, { method: "POST", headers: { Authorization: alice.basicAuth(), "Content-Type": "application/x-git-upload-pack-request" }, body: "0000" });
    expect(post.status).toBe(503);
    expect(post.headers.get("Retry-After")).toBe("5");
    // git shows the message.
    const result = await client.git(["ls-remote", server.url("alice/open")], { as: alice });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("remote: You already have 2 git operations running");
    expect(result.output).toContain("503");
    expect(limiter().active).toBe(2);
    // Another person is fine, and so is the same person once a process ended.
    expect((await client.git(["ls-remote", server.url("alice/open")], { as: bob })).code).toBe(0);
    await held[0]!.finish();
    await active(1);
    expect((await client.git(["ls-remote", server.url("alice/open")], { as: alice })).code).toBe(0);
  });

  test("a full server refuses everyone who is allowed in, and tells the others what it always did", async () => {
    hold("alice/open", { as: alice });
    hold("alice/open", { as: alice });
    hold("alice/open", { as: bob });
    hold("alice/open", { as: bob });
    await active(4);
    const busy = await probe("alice/open", { as: carol });
    expect(busy).toMatchObject({ status: 503, retryAfter: "5" });
    expect(busy.text).toBe("The server is busy: too many git operations are running at once. Try again in a few seconds.\n");
    expect((await probe("alice/open", { as: carol, service: "git-receive-pack" })).status).toBe(403); // not allowed to push: still told so
    expect((await probe("alice/open", { address: "203.0.113.50" })).status).toBe(503); // anonymous, public repository
    // Nobody learns about load by asking for what they may not see.
    const hidden = await probe("alice/secret", { address: "203.0.113.50" });
    expect(hidden.status).toBe(401);
    expect(hidden.challenge).toBe('Basic realm="git-mcp"');
    expect((await probe("alice/secret", { as: carol })).status).toBe(404);
    expect((await probe("alice/nothing", { as: carol })).status).toBe(404);
    expect((await probe("alice/nothing", { address: "203.0.113.50" })).status).toBe(401);
    // git's own output.
    const result = await client.git(["clone", server.url("alice/open"), join(client.dir, "full")], { as: carol });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("remote: The server is busy: too many git operations are running at once. Try again in a few seconds.");
    // One process ends: there is room again.
    await held[2]!.finish();
    await active(3);
    expect((await probe("alice/open", { as: carol })).status).toBe(200);
  });

  test("anonymous clients are counted per address and cannot lock signed-in users out", async () => {
    hold("alice/open", { address: "203.0.113.1" });
    hold("alice/open", { address: "203.0.113.1" });
    await active(2);
    const sameAddress = await probe("alice/open", { address: "203.0.113.1" });
    expect(sameAddress.status).toBe(503);
    expect(sameAddress.text).toContain("Too many git operations are running from your address (at most 2 at once without signing in)");
    // Another address has its own share; together anonymous clients may use three of the four slots.
    hold("alice/open", { address: "203.0.113.2" });
    await active(3);
    const share = await probe("alice/open", { address: "203.0.113.3" });
    expect(share.status).toBe(503);
    expect(share.text).toBe("The server is busy with anonymous requests. Try again in a few seconds, or sign in with a personal access token.\n");
    // Signed-in users have the last slot, whatever address they come from.
    expect((await probe("alice/open", { as: alice, address: "203.0.113.1" })).status).toBe(200);
    // The probe's own git process may still hold its slot for a moment: wait until it is gone, or active(4) below could
    // count it instead of the held fetch and let bob in.
    await active(3);
    hold("alice/open", { as: alice, address: "203.0.113.1" });
    await active(4);
    const full = await probe("alice/open", { as: bob });
    expect(full.status).toBe(503);
    expect(full.text).toContain("The server is busy: too many git operations are running at once");
  });

  test("a push is refused at the advertisement when there is no room: nothing is registered and nothing changes", async () => {
    const runtime = gitRuntime(t.ctx);
    hold("alice/open", { as: carol });
    hold("alice/open", { as: carol });
    hold("alice/open", { as: bob });
    hold("alice/open", { as: bob });
    await active(4);
    // alice has no process of her own, but the server is full.
    const refused = await probe("alice/secret", { as: alice, service: "git-receive-pack" });
    expect(refused).toMatchObject({ status: 503, retryAfter: "5" });
    expect(runtime.pushes.size).toBe(0);
    const request = await fetch(`${server.origin}/alice/secret.git/git-receive-pack`, {
      method: "POST",
      headers: { Authorization: alice.basicAuth(), "Content-Type": "application/x-git-receive-pack-request" },
      body: "0000",
    });
    expect(request.status).toBe(503);
    expect(runtime.pushes.size).toBe(0);
  });

  test("slots come back when a client goes away, when a request ends and after fetches, pushes and refusals", async () => {
    const h = hold("alice/open", { as: alice });
    await active(1);
    h.abort();
    await active(0);
    const work = join(client.dir, "cycle");
    expect((await client.git(["clone", server.url("alice/secret"), work], { as: bob })).code).toBe(0);
    await Bun.write(join(work, "x.txt"), "x\n");
    await client.ok(["add", "."], { cwd: work });
    await client.ok(["commit", "-m", "x"], { cwd: work });
    expect((await client.git(["push", "origin", "HEAD:refs/heads/cycle"], { cwd: work, as: bob })).code).toBe(0);
    expect((await client.git(["push", "origin", "HEAD:refs/pull/1/head"], { cwd: work, as: bob })).code).not.toBe(0); // refused by the hook
    expect((await client.git(["push", "origin", "HEAD:refs/heads/nope"], { cwd: work, as: carol })).code).not.toBe(0); // refused at the advertisement
    expect((await client.git(["ls-remote", server.url("alice/open")])).code).toBe(0);
    await active(0);
    expect(limiter().clients).toBe(0);
  });

  test("a client that finishes its request normally gives the slot back too", async () => {
    const h = hold("alice/open", { as: alice });
    await active(1);
    await h.finish();
    await active(0);
  });
});

describe("hooks are not counted", () => {
  test("a push takes one slot, however often its hooks call the server; the slot is held until its post-receive work ends", async () => {
    const t = await testApp({ GIT_MAX_CONCURRENCY: "1", GIT_MAX_CONCURRENCY_PER_CLIENT: "1" });
    const server = serveApp(t);
    const client = await gitClient();
    try {
      const alice = t.user({ handle: "alice" });
      const repo = await t.repo({ owner: alice, name: "one-slot", init: true });
      const limiter = gitLimiter(t.ctx);
      const seen: number[] = [];
      t.ctx.events.on("push", async () => {
        seen.push(limiter.active);
        await Bun.sleep(50);
      });
      const dir = join(client.dir, "work");
      await client.ok(["clone", server.url("alice/one-slot"), dir], { as: alice });
      for (let i = 0; i < 3; i++) {
        await Bun.write(join(dir, `f${i}.txt`), `${i}\n`);
        await client.ok(["add", "."], { cwd: dir });
        await client.ok(["commit", "-m", `c${i}`], { cwd: dir });
        const result = await client.git(["push", "origin", `HEAD:refs/heads/b${i}`], { cwd: dir, as: alice });
        expect([i, result.code]).toEqual([i, 0]);
      }
      // pre-receive and post-receive both called back while the push held the only slot.
      expect(seen).toEqual([1, 1, 1]);
      expect(limiter.active).toBe(0);
      expect(await t.head(repo, "b2")).not.toBeNull();
    } finally {
      await server.stop();
      await client.cleanup();
      await stopGitRuntime(t.ctx);
      await t.cleanup();
    }
  });
});

describe("the service runner (what SSH uses)", () => {
  let t: TestApp;
  let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser;
  let repo: RepoRow, secret: RepoRow;

  beforeAll(async () => {
    t = await testApp({ GIT_MAX_CONCURRENCY: "2", GIT_MAX_CONCURRENCY_PER_CLIENT: "2" });
    alice = t.user({ handle: "alice" });
    bob = t.user({ handle: "bob" });
    carol = t.user({ handle: "carol" });
    dave = t.user({ handle: "dave" });
    repo = await t.repo({ owner: alice, name: "shared", visibility: "internal", init: true });
    secret = await t.repo({ owner: alice, name: "secret", visibility: "private", init: true });
    t.collaborator(repo, dave, "write");
  });

  afterAll(async () => {
    await stopGitRuntime(t.ctx);
    await t.cleanup();
  });

  const as = (who: TestUser): Principal => ({ kind: "user", user: getUser(t.ctx.db, who.user.id)! });
  const request = (who: Principal, service: GitServiceRequest["service"] = "upload-pack", target: RepoRow = repo): GitServiceRequest => ({ repo: target, principal: who, service, transport: "ssh", remoteAddress: "203.0.113.7" });
  const limiter = () => gitLimiter(t.ctx);

  /** A plain upload-pack (as SSH runs it): it advertises, then waits for the client; stdin stays open until finish(). */
  async function start(who: Principal, service: GitServiceRequest["service"] = "upload-pack", target: RepoRow = repo) {
    const spawned = spawnGitService(t.ctx, request(who, service, target), { statelessRpc: false });
    const output = new Response(spawned.proc.stdout).text();
    const errors = new Response(spawned.proc.stderr).text();
    return {
      spawned,
      async finish() {
        try {
          await spawned.proc.stdin.end();
        } catch {
          // already closed
        }
        await Promise.all([output, errors, spawned.done]);
      },
    };
  }

  test("a request that is allowed but finds no room is told so, before anything is started; ending a process makes room", async () => {
    const first = await start(as(alice));
    const second = await start(as(bob));
    expect(limiter().active).toBe(2);

    const decision = authorizeGitService(t.ctx, request(as(carol)));
    expect(decision).toEqual({ ok: false, status: 503, message: "The server is busy: too many git operations are running at once. Try again in a few seconds.", retryAfter: 5 });
    let thrown: unknown;
    try {
      spawnGitService(t.ctx, request(as(carol)), { statelessRpc: false });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GitBusyError);
    expect(thrown).toMatchObject({ scope: "server", retryAfterSeconds: 5, message: "The server is busy: too many git operations are running at once. Try again in a few seconds." });
    expect(limiter().active).toBe(2);

    await first.finish();
    expect(limiter().active).toBe(1);
    expect(authorizeGitService(t.ctx, request(as(carol)))).toEqual({ ok: true });
    const third = await start(as(carol));
    await Promise.all([second.finish(), third.finish()]);
    expect(limiter().active).toBe(0);
  });

  test("being refused is not an answer about access: who may not use the repository is told that first", async () => {
    const first = await start(as(alice));
    const second = await start(as(bob));
    expect(authorizeGitService(t.ctx, request(as(carol), "upload-pack", secret))).toEqual({ ok: false, status: 404, message: "Repository not found" });
    expect(authorizeGitService(t.ctx, request({ kind: "anonymous" }, "upload-pack", secret))).toMatchObject({ ok: false, status: 401 });
    expect(authorizeGitService(t.ctx, request(as(carol), "receive-pack"))).toMatchObject({ ok: false, status: 403 }); // read-only
    expect(authorizeGitService(t.ctx, request(as(dave), "receive-pack"))).toMatchObject({ ok: false, status: 503 }); // may push, no room
    await Promise.all([first.finish(), second.finish()]);
  });

  test("a push that is refused registers nothing; one that starts is registered until it ends", async () => {
    const runtime = gitRuntime(t.ctx);
    const first = await start(as(alice));
    const second = await start(as(bob));
    const before = runtime.pushes.size;
    expect(() => spawnGitService(t.ctx, request(as(dave), "receive-pack"), { statelessRpc: false })).toThrow(GitBusyError);
    expect(runtime.pushes.size).toBe(before);
    await Promise.all([first.finish(), second.finish()]);
    const push = await start(as(dave), "receive-pack");
    expect(runtime.pushes.size).toBe(before + 1);
    await push.finish();
    expect(runtime.pushes.size).toBe(before);
    expect(limiter().active).toBe(0);
  });

  test("a deploy key is a client of its own, and so is each user; signed-in clients each have their share", async () => {
    const deployKey = (keyId: string): Principal => ({ kind: "deploy_key", keyId, repoId: repo.id, readOnly: true });
    const first = await start(deployKey("key-1"));
    const second = await start(deployKey("key-1"));
    // The deploy key is at its own limit (2) and the server is full.
    expect(authorizeGitService(t.ctx, request(deployKey("key-1")))).toMatchObject({ ok: false, status: 503, message: expect.stringContaining("You already have 2 git operations running") });
    await first.finish();
    // One slot is free now, for the same key or any other client.
    const again = await start(deployKey("key-1"));
    await Promise.all([second.finish(), again.finish()]);
    expect(limiter().active).toBe(0);
  });

  test("the slot is given back when git cannot even be started", async () => {
    const git = t.ctx.repos.git;
    const original = git.spawn.bind(git);
    git.spawn = (() => {
      throw new Error("no such program");
    }) as typeof git.spawn;
    try {
      expect(() => spawnGitService(t.ctx, request(as(alice), "receive-pack"), { statelessRpc: false })).toThrow("no such program");
    } finally {
      git.spawn = original;
    }
    expect(limiter().active).toBe(0);
    expect(gitRuntime(t.ctx).pushes.size).toBe(0);
  });

  test("kill() ends a fetch and gives its slot back at once", async () => {
    const held = await start(as(alice));
    expect(limiter().active).toBe(1);
    held.spawned.kill();
    await held.finish();
    expect(limiter().active).toBe(0);
  });
});

describe("over SSH", () => {
  let bed: SshTestbed;
  let alice: TestUser, bob: TestUser;
  let aliceKey: TestKey, bobKey: TestKey;
  const limiter = () => gitLimiter(bed.t.ctx);

  beforeAll(async () => {
    bed = await sshTestbed({ GIT_MAX_CONCURRENCY: "1", GIT_MAX_CONCURRENCY_PER_CLIENT: "1" });
    alice = bed.t.user({ handle: "alice" });
    bob = bed.t.user({ handle: "bob" });
    await bed.t.repo({ owner: alice, name: "open", visibility: "public", init: true });
    [aliceKey, bobKey] = await Promise.all([bed.key(), bed.key()]);
    for (const [user, key] of [[alice, aliceKey], [bob, bobKey]] as const) {
      const res = await user.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: key.publicKey }) });
      if (res.status !== 201) throw new Error(`could not add the key: ${res.status} ${await res.text()}`);
    }
  });

  afterAll(async () => {
    await bed.cleanup();
  });

  test("a refused command prints the message on stderr and exits with status 1; it works again when the slot is free", async () => {
    const warnings = captureWarnings();
    // A fetch that stays open: stdin of `ssh` is not closed.
    const holder = Bun.spawn(["ssh", ...SSH_OPTIONS, "-i", aliceKey.path, "-p", String(bed.port), "git@127.0.0.1", "git-upload-pack 'alice/open.git'"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const holderOutput = Promise.all([new Response(holder.stdout).text(), new Response(holder.stderr).text()]);
    try {
      expect(await until(() => limiter().active, (value) => value === 1)).toBe(1);

      // The same user again: their own limit is what they hear about.
      const again = await bed.ssh(aliceKey, ["git-upload-pack 'alice/open.git'"]);
      expect(again.code).toBe(1);
      expect(again.stderr).toBe("You already have 1 git operations running, the most the server allows at once. Wait for one to finish and try again.\n");
      expect(again.stdout).toBe("");

      // Someone else: the server is full.
      const other = await bed.ssh(bobKey, ["git-upload-pack 'alice/open.git'"]);
      expect(other.code).toBe(1);
      expect(other.stderr).toBe("The server is busy: too many git operations are running at once. Try again in a few seconds.\n");
      const clone = await bed.gitAs(bobKey, ["clone", bed.url("alice/open"), join(bed.git.dir, "refused")]);
      expect(clone.code).not.toBe(0);
      expect(clone.output).toContain("The server is busy: too many git operations are running at once. Try again in a few seconds.");
      expect(limiter().active).toBe(1);
      expect(warnings.lines.some((line) => line.includes("git: refused") && line.includes("over ssh") && line.includes("GIT_MAX_CONCURRENCY"))).toBe(true);
    } finally {
      warnings.restore();
      holder.stdin.end();
      await Promise.race([holderOutput, Bun.sleep(5_000)]);
      holder.kill();
    }
    expect(await until(() => limiter().active, (value) => value === 0)).toBe(0);
    const cloned = await bed.gitAs(bobKey, ["clone", bed.url("alice/open"), join(bed.git.dir, "allowed")]);
    expect(cloned.code).toBe(0);
    expect(limiter().active).toBe(0);
  });
});

describe("the log", () => {
  test("refusals are logged with the setting to raise, once in a while: a flood does not flood the log", async () => {
    const t = await testApp({ GIT_MAX_CONCURRENCY: "1", GIT_MAX_CONCURRENCY_PER_CLIENT: "1" });
    const warnings = captureWarnings();
    try {
      const alice = t.user({ handle: "alice" });
      const bob = t.user({ handle: "bob" });
      const repo = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
      const first = spawnGitService(t.ctx, { repo, principal: { kind: "user", user: getUser(t.ctx.db, alice.user.id)! }, service: "upload-pack", transport: "http" }, { statelessRpc: false });
      const bobRequest: GitServiceRequest = { repo, principal: { kind: "user", user: getUser(t.ctx.db, bob.user.id)! }, service: "upload-pack", transport: "ssh" };
      for (let i = 0; i < 30; i++) expect(authorizeGitService(t.ctx, bobRequest)).toMatchObject({ ok: false, status: 503 });
      expect(() => spawnGitService(t.ctx, bobRequest, { statelessRpc: false })).toThrow(GitBusyError);
      expect(warnings.lines).toEqual([`git: refused upload-pack over ssh of repository ${repo.id} with 503: the server runs 1 of at most 1 (GIT_MAX_CONCURRENCY)`]);
      // Another kind of refusal is logged on its own.
      const aliceAgain = authorizeGitService(t.ctx, { ...bobRequest, principal: { kind: "user", user: getUser(t.ctx.db, alice.user.id)! } });
      expect(aliceAgain).toMatchObject({ ok: false, status: 503 });
      expect(warnings.lines).toHaveLength(2);
      expect(warnings.lines[1]).toContain(`user ${alice.user.id} runs 1 of at most 1 (GIT_MAX_CONCURRENCY_PER_CLIENT)`);
      first.kill();
      await first.done;
    } finally {
      warnings.restore();
      await stopGitRuntime(t.ctx);
      await t.cleanup();
    }
  });
});
