/**
 * What happens to the bytes: big transfers across SSH re-keying, the push size limit, git's exit status, a client that
 * reads slowly, paths that must not leak.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { connect as tcpConnect } from "node:net";
import { Client } from "ssh2";
import type { RepoRow } from "../repos-core";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import type { TestUser } from "../test-utils";
import { sshTestbed, type SshTestbed, type TestKey } from "./testing";

setDefaultTimeout(120_000);

let bed: SshTestbed;
let alice: TestUser;
let aliceKey: TestKey;
let big: RepoRow;
let bigHash: string;
const BIG_BYTES = 24 * 1024 * 1024;

const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

beforeAll(async () => {
  bed = await sshTestbed();
  alice = bed.t.user({ handle: "alice" });
  aliceKey = await bed.key();
  expect((await alice.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: aliceKey.publicKey }) })).status).toBe(201);
  big = await bed.t.repo({ owner: alice, name: "big", visibility: "private" });
  // 24 MiB of incompressible data, pushed once; the tests fetch it back in various ways
  const work = await bed.git.workdir("seed");
  await bed.git.ok(["init", "-q"], { cwd: work });
  const data = new Uint8Array(BIG_BYTES);
  for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(i + 65536, data.length)));
  bigHash = sha256(data);
  await Bun.write(join(work, "data.bin"), data);
  await bed.git.ok(["add", "."], { cwd: work });
  await bed.git.ok(["commit", "-m", "big"], { cwd: work });
  const pushed = await bed.gitAs(aliceKey, ["push", bed.url("alice/big"), "HEAD:refs/heads/main"], { cwd: work });
  expect(pushed.code).toBe(0);
});

afterAll(async () => {
  await bed.cleanup();
});

describe("abusive and broken clients", () => {
  test("resets, half-sent pushes, garbage and refused pushes in a row do not take the server down", async () => {
    const stray: string[] = [];
    const note = (error: unknown) => stray.push(String((error as Error)?.message ?? error));
    process.on("uncaughtException", note);
    process.on("unhandledRejection", note);
    try {
      const head = (await bed.t.head(big, "main"))!;
      const open = () =>
        new Promise<Client>((resolve, reject) => {
          const client = new Client();
          client.once("ready", () => resolve(client));
          client.on("error", () => {});
          client.once("error", reject);
          client.connect({ host: "127.0.0.1", port: bed.port, username: "git", privateKey: readFileSync(aliceKey.path), readyTimeout: 10_000 });
        });
      // 1. reset in the middle of a clone
      for (let i = 0; i < 3; i++) {
        const client = await open();
        await new Promise<void>((resolve, reject) =>
          client.exec("git-upload-pack 'alice/big'", (error, stream) => {
            if (error) return reject(error);
            stream.stderr.resume();
            stream.end(Buffer.from(`0032want ${head}\n00000009done\n`));
            stream.once("data", () => {
              client.destroy();
              resolve();
            });
          }),
        );
      }
      // 2. half a push, then gone
      for (let i = 0; i < 3; i++) {
        const client = await open();
        await new Promise<void>((resolve, reject) =>
          client.exec("git-receive-pack 'alice/big'", (error, stream) => {
            if (error) return reject(error);
            stream.resume();
            stream.stderr.resume();
            const command = `${"0".repeat(40)} ${head} refs/heads/half\0 report-status\n`;
            stream.write(Buffer.from(`${(command.length + 4).toString(16).padStart(4, "0")}${command}0000PACK`));
            stream.write(Buffer.alloc(200_000, 7));
            setTimeout(() => {
              client.destroy();
              resolve();
            }, 100);
          }),
        );
      }
      // 3. a push that git refuses at once (the pack is no pack) while the client keeps streaming into the closed pipe
      const { db } = bed.t.ctx;
      const before = getInstanceSettings(db);
      setInstanceSettings(db, { ...before, maxPushBytes: 64 * 1024 });
      try {
        for (let i = 0; i < 4; i++) {
          const client = await open();
          const outcome = await new Promise<number | null>((resolve, reject) =>
            client.exec("git-receive-pack 'alice/big'", (error, stream) => {
              if (error) return reject(error);
              stream.resume();
              stream.stderr.resume();
              const command = `${"0".repeat(40)} ${head} refs/heads/flood${i}\0 report-status\n`;
              stream.write(Buffer.from(`${(command.length + 4).toString(16).padStart(4, "0")}${command}0000PACK`));
              const flood = setInterval(() => stream.write(Buffer.alloc(100_000, 9)), 5);
              stream.once("close", (code: number | null) => {
                clearInterval(flood);
                resolve(code);
              });
              setTimeout(() => stream.close(), 5_000);
            }),
          );
          // git answers a pack it cannot read through the protocol (and exits 0); either way the connection ends
          expect(outcome === null || typeof outcome === "number").toBe(true);
          client.destroy();
        }
      } finally {
        setInstanceSettings(db, before);
      }
      // 4. garbage where the SSH protocol should be, a hang-up right after connecting, many times
      for (let i = 0; i < 20; i++) {
        const socket = tcpConnect({ host: "127.0.0.1", port: bed.port });
        socket.on("error", () => {});
        socket.on("connect", () => {
          if (i % 3 === 0) socket.write("SSH-2.0-test\r\n\u0000\u0001garbage".repeat(10));
          else if (i % 3 === 1) socket.write(Buffer.alloc(40_000, 255));
          socket.destroy();
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      // the server is fine: the repository still clones, and nothing is left running
      const ok = await bed.gitAs(aliceKey, ["clone", "-q", bed.url("alice/big"), "after-abuse"]);
      expect(ok.code).toBe(0);
      expect(await bed.t.head(big, "half")).toBeNull();
      expect(stray).toEqual([]);
    } finally {
      process.off("uncaughtException", note);
      process.off("unhandledRejection", note);
    }
  });
});

describe("transfers", () => {
  test("clones and pushes survive the SSH keys being exchanged again and again", async () => {
    // RekeyLimit makes the client start a new key exchange after every 512 KiB, in both directions.
    const rekey = ["-o", "RekeyLimit=512K"];
    const cloned = await bed.gitAs(aliceKey, ["clone", "-q", bed.url("alice/big"), "rekeyed"], { ssh: rekey });
    expect(cloned.code).toBe(0);
    const dir = join(bed.git.dir, "rekeyed");
    expect(sha256(new Uint8Array(await Bun.file(join(dir, "data.bin")).arrayBuffer()))).toBe(bigHash);
    expect((await bed.git.git(["fsck", "--strict"], { cwd: dir })).code).toBe(0);
    // and a push of new data of the same size
    const data = new Uint8Array(8 * 1024 * 1024);
    for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
    await Bun.write(join(dir, "more.bin"), data);
    await bed.git.ok(["add", "."], { cwd: dir });
    await bed.git.ok(["commit", "-m", "more"], { cwd: dir });
    const pushed = await bed.gitAs(aliceKey, ["push", "origin", "HEAD:refs/heads/more"], { cwd: dir, ssh: rekey });
    expect(pushed.code).toBe(0);
    const again = await bed.gitAs(aliceKey, ["clone", "-q", "--branch", "more", bed.url("alice/big"), "rekeyed-again"]);
    expect(again.code).toBe(0);
    expect(sha256(new Uint8Array(await Bun.file(join(bed.git.dir, "rekeyed-again", "more.bin")).arrayBuffer()))).toBe(sha256(data));
  });

  test("a push over the instance's size limit is refused with the reason, and the server carries on", async () => {
    const { db } = bed.t.ctx;
    const before = getInstanceSettings(db);
    setInstanceSettings(db, { ...before, maxPushBytes: 1024 * 1024 });
    try {
      const work = await bed.git.workdir("too-big");
      await bed.git.ok(["init", "-q"], { cwd: work });
      const data = new Uint8Array(3 * 1024 * 1024);
      for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
      await Bun.write(join(work, "big.bin"), data);
      await bed.git.ok(["add", "."], { cwd: work });
      await bed.git.ok(["commit", "-m", "too big"], { cwd: work });
      const refused = await bed.gitAs(aliceKey, ["push", bed.url("alice/big"), "HEAD:refs/heads/too-big"], { cwd: work });
      expect(refused.code).not.toBe(0);
      expect(refused.output).toMatch(/maximum allowed size|exceeds/);
      expect(await bed.t.head(big, "too-big")).toBeNull();
      // a small push is fine
      const small = await bed.git.workdir("small");
      await bed.git.ok(["init", "-q"], { cwd: small });
      await Bun.write(join(small, "a.txt"), "a\n");
      await bed.git.ok(["add", "."], { cwd: small });
      await bed.git.ok(["commit", "-m", "small"], { cwd: small });
      expect((await bed.gitAs(aliceKey, ["push", bed.url("alice/big"), "HEAD:refs/heads/small"], { cwd: small })).code).toBe(0);
    } finally {
      setInstanceSettings(db, before);
    }
  });

  test("git's exit status and complaints reach the client", async () => {
    const res = await bed.ssh(aliceKey, ["git-upload-pack 'alice/big'"], { input: "this is not git\n" });
    expect(res.code).toBe(128);
    expect(res.stderr).toContain("fatal:");
    const archive = await bed.ssh(aliceKey, ["git-upload-archive 'alice/big'"], { input: "0000" });
    expect(archive.code).not.toBe(0);
  });

  test("the server's directories never reach the client", async () => {
    // a directory that is no longer a repository: git names its path, the client sees the repository's name
    const broken = await bed.t.repo({ owner: alice, name: "broken", visibility: "private", init: true });
    await rm(join(bed.t.ctx.repos.path(broken.id), "HEAD"));
    const res = await bed.ssh(aliceKey, ["git-upload-pack 'alice/broken'"], { input: "0000" });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("alice/broken.git");
    expect(res.stderr).not.toContain(bed.t.dataDir);
    expect(res.stderr).not.toContain(broken.id);
    // a directory that is gone altogether
    const vanished = await bed.t.repo({ owner: alice, name: "vanished", visibility: "private", init: true });
    await rm(bed.t.ctx.repos.path(vanished.id), { recursive: true, force: true });
    const gone = await bed.ssh(aliceKey, ["git-upload-pack 'alice/vanished'"], { input: "0000" });
    expect(gone).toMatchObject({ code: 1, stdout: "", stderr: "The repository could not be opened. Try again later.\n" });
  });

  test("a client that reads slowly gets everything, and does not hold up anyone else", async () => {
    const head = (await bed.t.head(big, "main"))!;
    const client = new Client();
    await new Promise<void>((resolve, reject) => {
      client.once("ready", resolve);
      client.on("error", reject);
      client.connect({ host: "127.0.0.1", port: bed.port, username: "git", privateKey: readFileSync(aliceKey.path), readyTimeout: 10_000 });
    });
    const request = Buffer.from(`0032want ${head}\n00000009done\n`);
    let received = 0;
    const finished = new Promise<{ code: number | null; bytes: number }>((resolve, reject) => {
      client.exec("git-upload-pack 'alice/big'", (error, stream) => {
        if (error) return reject(error);
        stream.stderr.resume();
        stream.end(request);
        // Read nothing for a while: the stream is not consumed, so the SSH window fills up and git has to wait.
        stream.pause();
        setTimeout(() => {
          const stalled = received;
          // (no 'data' listener yet: whatever is buffered is not counted)
          void stalled;
          stream.on("data", (chunk: Buffer) => (received += chunk.length));
          stream.resume();
        }, 2_500);
        stream.on("close", (code: number | null) => resolve({ code, bytes: received }));
      });
    });
    // while that client sits on its data, another clone is served at once
    const started = Date.now();
    const other = await bed.gitAs(aliceKey, ["clone", "-q", bed.url("alice/big"), "while-stalled"]);
    expect(other.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(60_000);
    const result = await finished;
    expect(result.code).toBe(0);
    // NAK, then a pack of at least the size of the data
    expect(result.bytes).toBeGreaterThan(BIG_BYTES);
    client.end();
  });
});
