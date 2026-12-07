/**
 * Pushes whose client goes away, and shutting down while pushes are under way: nothing half-done is left behind, a push
 * that was received completely is recorded (refs, pushed state, push event) even if its client never hears about it,
 * and the hook server finishes the pushes in progress before it stops.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ZERO_SHA } from "../../shared/refs";
import type { PushEvent } from "../events";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { gitRuntime, stopGitRuntime } from "./runtime";
import { type GitClient, gitClient, type GitServer, serveApp } from "./testing";

let t: TestApp;
let server: GitServer;
let client: GitClient;
let alice: TestUser;
let counter = 0;
const events: PushEvent[] = [];

beforeAll(async () => {
  t = await testApp();
  server = serveApp(t);
  client = await gitClient();
  alice = t.user({ handle: "alice" });
  t.ctx.events.on("push", (event) => void events.push(event));
});

afterAll(async () => {
  await server.stop();
  await client.cleanup();
  await stopGitRuntime(t.ctx);
  await t.cleanup();
});

const pkt = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

interface Prepared {
  repo: RepoRow;
  /** The raw body of a receive-pack request creating `ref`: the command and the pack. */
  body: Uint8Array<ArrayBuffer>;
  sha: string;
  ref: string;
}

/**
 * A repository with a clone, one new local commit, and the request body git would send to push it: creating
 * refs/heads/abandoned, or (fastForward) moving main.
 */
async function prepare(options: { fastForward?: boolean } = {}): Promise<Prepared> {
  const repo = await t.repo({ owner: alice, name: `abandon-${++counter}`, init: true });
  const dir = join(client.dir, `work-${counter}`);
  await client.ok(["clone", server.url(`alice/${repo.name}`), dir], { as: alice });
  await Bun.write(join(dir, "big.bin"), crypto.getRandomValues(new Uint8Array(1_500_000)));
  await client.ok(["add", "."], { cwd: dir });
  await client.ok(["commit", "-m", "Add big.bin"], { cwd: dir });
  const sha = (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  const base = (await t.head(repo, "main"))!;
  const pack = await client.bytes(["pack-objects", "--stdout", "--revs", "-q"], { cwd: dir, input: `${sha}\n^${base}\n` });
  const ref = options.fastForward ? "refs/heads/main" : "refs/heads/abandoned";
  const command = new TextEncoder().encode(pkt(`${options.fastForward ? base : ZERO_SHA} ${sha} ${ref}\0 report-status side-band-64k agent=test\n`) + "0000");
  const body = new Uint8Array(command.length + pack.length);
  body.set(command);
  body.set(pack, command.length);
  return { repo, body, sha, ref };
}

const post = (repo: RepoRow, body: BodyInit, signal?: AbortSignal) =>
  fetch(`${server.origin}/alice/${repo.name}.git/git-receive-pack`, {
    method: "POST",
    headers: { Authorization: alice.basicAuth(), "Content-Type": "application/x-git-receive-pack-request" },
    body,
    signal,
    // @ts-expect-error Bun's fetch accepts duplex for streamed bodies
    duplex: "half",
  });

/** The git processes serving a repository right now. */
async function gitProcesses(repo: RepoRow): Promise<string[]> {
  const out = Bun.spawnSync(["ps", "-eo", "pid=,args="], { stdout: "pipe" }).stdout.toString();
  return out.split("\n").filter((line) => line.includes(`${repo.id}.git`) && /upload-pack|receive-pack/.test(line));
}

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await Bun.sleep(20);
  }
}

describe("clients that go away during a push", () => {
  test("a push that was received completely is not stopped when its client disconnects while the server checks it", async () => {
    const { repo, body, sha } = await prepare({ fastForward: true });
    // Checking a fast-forward takes a moment (the server asks git whether the old head is an ancestor).
    const git = t.ctx.repos.git;
    const original = git.test.bind(git);
    git.test = async (args, options) => {
      if (args[0] === "merge-base") await Bun.sleep(500);
      return original(args, options);
    };
    events.length = 0;
    try {
      const controller = new AbortController();
      const request = post(repo, body, controller.signal).catch((error) => error);
      await Bun.sleep(150);
      expect((await gitProcesses(repo)).length).toBeGreaterThan(0);
      controller.abort();
      await request;
      expect(await t.head(repo, "main")).not.toBe(sha); // still being checked
      await until(() => gitProcesses(repo), (processes) => processes.length === 0);
    } finally {
      git.test = original;
    }
    expect(await t.head(repo, "main")).toBe(sha);
    expect(events.map((event) => event.updates)).toEqual([[{ ref: "refs/heads/main", oldSha: expect.any(String), newSha: sha }]]);
    expect(gitRuntime(t.ctx).pushes.size).toBe(0);
  });

  test("nor while its processing after the update runs", async () => {
    const { repo, body, sha, ref } = await prepare();
    // Make the processing after the ref update slow, so there is time to disconnect.
    let finished = false;
    let started!: () => void;
    const inHook = new Promise<void>((resolve) => (started = resolve));
    const off = t.ctx.events.on("push", async (event) => {
      if (event.repoId !== repo.id) return;
      started();
      await Bun.sleep(400);
      finished = true;
    });
    events.length = 0;
    try {
      const controller = new AbortController();
      const res = await post(repo, body, controller.signal);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      await reader.read(); // git's report arrives before its post-receive hook runs
      await inHook;
      controller.abort();
      expect(finished).toBe(false);
      await until(() => gitProcesses(repo), (processes) => processes.length === 0);
    } finally {
      off();
    }
    expect(finished).toBe(true);
    expect(await t.head(repo, "abandoned")).toBe(sha);
    expect(events).toEqual([{ repoId: repo.id, actorId: alice.user.id, updates: [{ ref, oldSha: ZERO_SHA, newSha: sha }], source: "push" }]);
    expect(await gitProcesses(repo)).toEqual([]);
    expect(gitRuntime(t.ctx).pushes.size).toBe(0);
  });

  test("a push cut off before the pack is complete changes nothing and leaves no process behind", async () => {
    const { repo, body } = await prepare();
    events.length = 0;
    const controller = new AbortController();
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        if (sent) {
          // Hold the connection open with the pack unfinished until the test cuts it.
          await Bun.sleep(100);
          return;
        }
        sent = true;
        streamController.enqueue(body.subarray(0, Math.floor(body.length / 2)));
      },
    });
    const request = post(repo, stream, controller.signal).catch((error) => error);
    await Bun.sleep(300);
    expect((await gitProcesses(repo)).length).toBeGreaterThan(0);
    controller.abort();
    await request;
    const remaining = await until(() => gitProcesses(repo), (processes) => processes.length === 0);
    expect(remaining).toEqual([]);
    expect(await t.head(repo, "abandoned")).toBeNull();
    expect(events).toEqual([]);
    expect(gitRuntime(t.ctx).pushes.size).toBe(0);
    // Nothing of the half pack stays in the repository.
    const leftovers = (await Bun.$`find ${t.ctx.repos.path(repo.id)}/objects -name 'tmp_objdir-*' -o -name 'tmp_pack_*'`.text()).trim();
    expect(leftovers).toBe("");
  });
});

describe("shutting down", () => {
  test("pushes in progress finish and are recorded; a push that starts meanwhile is told to try again", async () => {
    const first = await prepare();
    const second = await prepare();
    const runtime = gitRuntime(t.ctx);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const inHook = new Promise<void>((resolve) => (started = resolve));
    const off = t.ctx.events.on("push", async (event) => {
      if (event.repoId !== first.repo.id) return;
      started();
      await gate;
    });
    events.length = 0;
    try {
      const firstPush = post(first.repo, first.body).then(async (res) => ({ status: res.status, text: await res.text() }));
      await inHook;
      const stopping = stopGitRuntime(t.ctx, { graceMs: 15_000 });
      expect(runtime.isDraining).toBe(true);

      const refused = await post(second.repo, second.body).then((res) => res.arrayBuffer());
      expect(Buffer.from(refused).toString("latin1")).toContain("The server is shutting down; try again in a moment");
      expect(await t.head(second.repo, "abandoned")).toBeNull();

      release();
      const result = await firstPush;
      expect(result.status).toBe(200);
      await stopping;
      expect(runtime.running).toBe(false);
      expect(await t.head(first.repo, "abandoned")).toBe(first.sha);
      expect(events.map((event) => event.repoId)).toEqual([first.repo.id]);
    } finally {
      off();
      release();
    }
    // A later push starts the runtime again.
    const third = await prepare();
    expect((await post(third.repo, third.body).then((res) => res.arrayBuffer()).then((bytes) => Buffer.from(bytes).toString("latin1"))).includes("ok refs/heads/abandoned")).toBe(true);
    expect(await t.head(third.repo, "abandoned")).toBe(third.sha);
    expect(runtime.running).toBe(true);
  });
});
