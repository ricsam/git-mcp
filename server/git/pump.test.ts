/**
 * Git ending while a request body is still arriving (a push refused early, an oversize pack, a request git rejects as
 * malformed): writing to a closed pipe fails with EPIPE, and a rejected promise nobody handles ends the whole Bun
 * process. `bun test` fails a test during which an unhandled rejection happens, so these tests only have to run the
 * scenarios to a quiet end.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { type PumpOptions, pumpBody } from "./http";
import { type GitClient, gitClient, type GitServer, serveApp } from "./testing";

let t: TestApp;
let server: GitServer;
let client: GitClient;
let alice: TestUser;
let counter = 0;

beforeAll(async () => {
  t = await testApp();
  server = serveApp(t);
  client = await gitClient();
  alice = t.user({ handle: "alice" });
});

afterAll(async () => {
  await server.stop();
  await client.cleanup();
  await t.cleanup();
});

const pkt = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;
const ZERO = "0".repeat(40);

/** A receive-pack request body creating a branch with a pack of about `size` random bytes (plus the command). */
async function pushBody(size: number) {
  const repo = await t.repo({ owner: alice, name: `pump-${++counter}`, init: true });
  const dir = join(client.dir, `work-${counter}`);
  await client.ok(["clone", server.url(`alice/${repo.name}`), dir], { as: alice });
  const data = new Uint8Array(size);
  for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(i + 65536, data.length)));
  await Bun.write(join(dir, "big.bin"), data);
  await client.ok(["add", "."], { cwd: dir });
  await client.ok(["commit", "-m", "Add big.bin"], { cwd: dir });
  const sha = (await client.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  const base = (await t.head(repo, "main"))!;
  const pack = await client.bytes(["pack-objects", "--stdout", "--revs", "-q"], { cwd: dir, input: `${sha}\n^${base}\n` });
  const command = new TextEncoder().encode(pkt(`${ZERO} ${sha} refs/heads/big\0 report-status side-band-64k agent=test\n`) + "0000");
  const body = new Uint8Array(command.length + pack.length);
  body.set(command);
  body.set(pack, command.length);
  return { repo, body, sha };
}

/** The body as a stream that keeps delivering after git has had time to give up: small chunks with pauses between. */
function slowly(body: Uint8Array, chunkBytes = 32 * 1024, pauseMs = 4): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= body.length) return controller.close();
      if (offset > 0) await Bun.sleep(pauseMs);
      controller.enqueue(body.subarray(offset, Math.min(offset + chunkBytes, body.length)));
      offset += chunkBytes;
    },
  });
}

const post = (repoName: string, body: BodyInit, headers: Record<string, string> = {}) =>
  fetch(`${server.origin}/alice/${repoName}.git/git-receive-pack`, {
    method: "POST",
    headers: { Authorization: alice.basicAuth(), "Content-Type": "application/x-git-receive-pack-request", ...headers },
    body,
    // @ts-expect-error Bun's fetch accepts duplex for streamed bodies
    duplex: "half",
  }).then(
    (res) => res.arrayBuffer().then((bytes) => ({ status: res.status, text: Buffer.from(bytes).toString("latin1") })),
    (error: Error) => ({ status: 0, text: String(error) }),
  );

async function healthy() {
  // The server still answers git requests after the incident.
  const result = await client.git(["ls-remote", server.url("alice/healthy")], { as: alice });
  expect(result.code).toBe(0);
}

describe("git ends while the request body is still streaming", () => {
  beforeAll(async () => {
    await t.repo({ owner: alice, name: "healthy", init: true });
  });

  test("a pack beyond the push limit: git stops reading long before the client stops sending", async () => {
    const settings = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...settings, maxPushBytes: 100 * 1024 });
    try {
      const { repo, body } = await pushBody(3 * 1024 * 1024);
      const answer = await post(repo.name, slowly(body));
      // Either git's answer got through or the connection was cut once the answer was sent; never a crash.
      if (answer.status === 200) expect(answer.text).toContain("pack exceeds maximum allowed size");
      expect(await t.head(repo, "big")).toBeNull();
      await Bun.sleep(200);
    } finally {
      setInstanceSettings(t.ctx.db, settings);
    }
    await healthy();
  });

  test("a request git rejects as malformed, followed by megabytes more", async () => {
    const repo = await t.repo({ owner: alice, name: `pump-garbage-${++counter}`, init: true });
    const garbage = new Uint8Array(4 * 1024 * 1024).fill(0x7a); // "zzzz" is not a pkt-line length
    const answer = await post(repo.name, slowly(garbage));
    expect([0, 400]).toContain(answer.status);
    await Bun.sleep(200);
    await healthy();
  });

  test("a request git cannot start on (the repository vanished) while the body arrives", async () => {
    const { repo, body } = await pushBody(2 * 1024 * 1024);
    const gitDir = t.ctx.repos.path(repo.id);
    // Make git fail at once: a repository directory it cannot enter.
    await Bun.$`mv ${gitDir} ${gitDir}.moved`.quiet();
    try {
      const answer = await post(repo.name, slowly(body));
      expect([0, 200, 400, 500]).toContain(answer.status);
      await Bun.sleep(200);
    } finally {
      await Bun.$`mv ${gitDir}.moved ${gitDir}`.quiet();
    }
    await healthy();
  });

  test("many early endings in a row", async () => {
    const settings = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...settings, maxPushBytes: 64 * 1024 });
    try {
      const { repo, body } = await pushBody(1_500_000);
      const answers = await Promise.all(Array.from({ length: 6 }, () => post(repo.name, slowly(body, 16 * 1024, 2))));
      for (const answer of answers) expect([0, 200]).toContain(answer.status);
      await Bun.sleep(300);
      expect(await t.head(repo, "big")).toBeNull();
    } finally {
      setInstanceSettings(t.ctx.db, settings);
    }
    await healthy();
  });
});

/** A stand-in for git's stdin that records what happens to it. */
function fakeSink(behavior: { write?: (chunk: Uint8Array) => unknown; flush?: () => unknown; end?: () => unknown } = {}) {
  const written: Uint8Array[] = [];
  const log = { ended: 0, writes: 0, flushes: 0 };
  const sink = {
    written,
    log,
    write(chunk: Uint8Array) {
      log.writes++;
      if (behavior.write) return behavior.write(chunk);
      written.push(chunk);
      return chunk.byteLength;
    },
    flush() {
      log.flushes++;
      return behavior.flush ? behavior.flush() : 0;
    },
    end() {
      log.ended++;
      return behavior.end ? behavior.end() : 0;
    },
  };
  return sink as typeof sink & Parameters<typeof pumpBody>[1];
}

/** A body that delivers `count` chunks of `size` bytes and tells whether it was cancelled. */
function body(count: number, size = 1024) {
  let sent = 0;
  const state = { cancelled: false, sent: () => sent };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= count) return controller.close();
      controller.enqueue(new Uint8Array(size).fill(sent + 1));
      sent++;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

const options = (extra: Partial<PumpOptions> = {}): PumpOptions => ({ gunzip: false, maxBytes: Number.POSITIVE_INFINITY, message: "too large", stopped: () => false, ...extra });
const epipe = () => Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE", syscall: "write" });
/** Gives a rejection nobody handles time to surface (the test fails if one does). */
const settle = () => Bun.sleep(30);

describe("pumpBody", () => {
  test("hands the whole body to git in order, then ends its input", async () => {
    const { stream } = body(5, 100);
    const sink = fakeSink();
    expect(await pumpBody(stream, sink, options())).toBeNull();
    expect(sink.written.map((chunk) => chunk[0])).toEqual([1, 2, 3, 4, 5]);
    expect(sink.log).toEqual({ ended: 1, writes: 5, flushes: 5 });
  });

  test("waits for each write before reading the next chunk (back-pressure)", async () => {
    const { stream, state } = body(4, 10);
    let release!: () => void;
    const sink = fakeSink({ write: () => new Promise<number>((resolve) => (release = () => resolve(10))) });
    const done = pumpBody(stream, sink, options());
    await settle();
    expect(sink.log.writes).toBe(1);
    expect(state.sent()).toBeLessThanOrEqual(2); // the next chunk was not pulled ahead
    for (let i = 0; i < 4; i++) {
      await settle();
      release();
    }
    expect(await done).toBeNull();
    expect(sink.log.writes).toBe(4);
  });

  test("a write that fails with EPIPE after git is gone ends quietly: the rest is dropped, git's output decides", async () => {
    const { stream, state } = body(50);
    const sink = fakeSink({ write: () => Promise.reject(epipe()) });
    expect(await pumpBody(stream, sink, options())).toBeNull();
    await settle();
    expect(state.cancelled).toBe(true);
    expect(sink.log.ended).toBe(1);
    expect(sink.log.writes).toBe(1);
  });

  test("a write promise that rejects while flush succeeds leaves no unhandled rejection", async () => {
    const { stream } = body(3);
    const sink = fakeSink({ write: () => Promise.reject(epipe()), flush: () => Promise.resolve(0) });
    expect(await pumpBody(stream, sink, options())).toBeNull();
    await settle();
  });

  test("a write that rejects later than the flush leaves no unhandled rejection", async () => {
    const { stream } = body(3);
    const sink = fakeSink({ write: () => new Promise((_, reject) => setTimeout(() => reject(epipe()), 5)), flush: () => Promise.resolve(0) });
    expect(await pumpBody(stream, sink, options())).toBeNull();
    await settle();
  });

  test("writes that throw, flushes that reject and ends that fail are all absorbed", async () => {
    for (const behavior of [
      { write: () => { throw epipe(); } },
      { flush: () => Promise.reject(epipe()) },
      { flush: () => { throw epipe(); } },
      { end: () => Promise.reject(epipe()) },
      { end: () => { throw epipe(); } },
      { write: () => Promise.reject(epipe()), flush: () => Promise.reject(epipe()), end: () => Promise.reject(epipe()) },
    ]) {
      const { stream } = body(3);
      expect(await pumpBody(stream, fakeSink(behavior), options())).toBeNull();
      await settle();
    }
  });

  test("it stops reading once git has ended", async () => {
    const { stream, state } = body(100);
    let chunks = 0;
    const sink = fakeSink();
    const result = await pumpBody(stream, sink, options({ stopped: () => ++chunks > 2 }));
    expect(result).toBeNull();
    expect(sink.log.writes).toBe(2);
    expect(state.cancelled).toBe(true);
    expect(sink.log.ended).toBe(1);
  });

  test("a body beyond the limit is a 413 and is cancelled; git's input is closed", async () => {
    const { stream, state } = body(100, 1000);
    const sink = fakeSink();
    const result = await pumpBody(stream, sink, options({ maxBytes: 3500, message: "The push is larger than this server accepts" }));
    expect(result?.status).toBe(413);
    expect(await result?.text()).toContain("The push is larger than this server accepts");
    expect(state.cancelled).toBe(true);
    expect(sink.log.ended).toBe(1);
    expect(sink.log.writes).toBe(3);
  });

  test("a body that fails to arrive is a 400", async () => {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      pull() {
        throw new Error("connection reset");
      },
    });
    const sink = fakeSink();
    const result = await pumpBody(failing, sink, options());
    expect(result?.status).toBe(400);
    expect(sink.log.ended).toBe(1);
  });

  test("gzip bodies are inflated; broken ones are a 400; the limit counts inflated bytes", async () => {
    const original = Buffer.alloc(300_000, "git ");
    const compressed = new Blob([new Uint8Array(gzipSync(original))]).stream() as ReadableStream<Uint8Array>;
    const sink = fakeSink();
    expect(await pumpBody(compressed, sink, options({ gunzip: true }))).toBeNull();
    expect(Buffer.concat(sink.written).equals(original)).toBe(true);

    const broken = new Blob(["definitely not gzip"]).stream() as ReadableStream<Uint8Array>;
    expect((await pumpBody(broken, fakeSink(), options({ gunzip: true })))?.status).toBe(400);

    const bomb = new Blob([new Uint8Array(gzipSync(Buffer.alloc(2_000_000)))]).stream() as ReadableStream<Uint8Array>;
    expect((await pumpBody(bomb, fakeSink(), options({ gunzip: true, maxBytes: 100_000 })))?.status).toBe(413);
    await settle();
  });

  test("no body at all just closes git's input", async () => {
    const sink = fakeSink();
    expect(await pumpBody(null, sink, options())).toBeNull();
    expect(sink.log).toEqual({ ended: 1, writes: 0, flushes: 0 });
  });
});
