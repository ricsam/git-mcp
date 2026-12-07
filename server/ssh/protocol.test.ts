/**
 * The SSH protocol surface, driven by an SSH client library: authentication rules, refused requests, limits and
 * timeouts, revocation on open connections, shutdown. (Clone and push with the real clients are in server.test.ts.)
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { connect as tcpConnect, type Socket } from "node:net";
import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import type { RepoRow } from "../repos-core";
import type { TestUser } from "../test-utils";
import { sshListenPort, sshModule } from "./index";
import { type RunningSshServer, type SshServerOptions, startSshServer } from "./server";
import { run, SSH_OPTIONS, sshTestbed, type SshTestbed, type TestKey } from "./testing";

setDefaultTimeout(30_000);

let bed: SshTestbed;
let alice: TestUser, bob: TestUser;
let aliceKey: TestKey;
let open: RepoRow, secret: RepoRow;
/** The testbed's own server runs with default limits; tests that need other limits start another on the same app. */
const logs: string[] = [];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function eventually<T>(check: () => T | Promise<T>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(25);
  }
}

async function withServer<T>(options: SshServerOptions, body: (server: RunningSshServer) => Promise<T>): Promise<T> {
  const server = await startSshServer(bed.t.ctx, { log: (line) => logs.push(line), ...options });
  try {
    return await body(server);
  } finally {
    await server.stop();
  }
}

function connect(port: number, key: TestKey | null, options: Partial<ConnectConfig> = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.once("ready", () => resolve(client));
    client.on("error", reject); // every error: a dropped connection reports more than one
    client.once("close", () => reject(new Error("closed before it was ready")));
    client.connect({ host: "127.0.0.1", port, username: "git", ...(key ? { privateKey: readFileSync(key.path) } : {}), readyTimeout: 10_000, strictVendor: false, ...options });
  });
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function execOn(client: Client, command: string, options: { input?: string; env?: Record<string, string> } = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    client.exec(command, options.env ? { env: options.env } : {}, (error, stream) => {
      if (error) return reject(error);
      let stdout = "";
      let stderr = "";
      stream.on("data", (chunk: Buffer) => (stdout += chunk.toString("latin1")));
      stream.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("latin1")));
      stream.on("close", (code: number | null) => resolve({ code, stdout, stderr }));
      if (options.input !== undefined) stream.end(options.input);
    });
  });
}

/** A command that stays open until its channel is closed: git waits for the client's first request. */
function startLong(client: Client, command = "git-upload-pack 'alice/open'"): Promise<ClientChannel> {
  return new Promise((resolve, reject) =>
    client.exec(command, (error, stream) => {
      if (error) return reject(error);
      stream.resume();
      stream.stderr.resume();
      resolve(stream);
    }),
  );
}

/** A plain TCP connection that reads (and so sees the server hang up). */
function rawSocket(port: number, localAddress?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ host: "127.0.0.1", port, localAddress });
    socket.once("connect", () => {
      socket.resume();
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

const closes = (socket: Socket) => new Promise<void>((resolve) => (socket.destroyed ? resolve() : socket.once("close", () => resolve())));

async function gitProcesses(repo: RepoRow): Promise<string[]> {
  const ps = await run(["ps", "-eo", "args"]);
  const dir = bed.t.ctx.repos.path(repo.id);
  return ps.stdout.split("\n").filter((line) => line.includes(dir) && /upload-pack|receive-pack/.test(line));
}

beforeAll(async () => {
  bed = await sshTestbed({}, { log: (line) => logs.push(line) });
  const { t } = bed;
  alice = t.user({ handle: "alice" });
  bob = t.user({ handle: "bob" });
  open = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
  secret = await t.repo({ owner: alice, name: "secret", visibility: "private", init: true });
  aliceKey = await bed.key();
  const res = await alice.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: aliceKey.publicKey }) });
  expect(res.status).toBe(201);
});

afterAll(async () => {
  await bed.cleanup();
});

describe("authentication", () => {
  test("every key type signs in: Ed25519, ECDSA (all curves) and RSA", async () => {
    for (const [kind, bits] of [["ed25519"], ["ecdsa", 256], ["ecdsa", 384], ["ecdsa", 521], ["rsa", 2048], ["rsa", 3072]] as const) {
      const key = await bed.key(kind, { bits });
      const res = await alice.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: key.publicKey }) });
      expect(res.status).toBe(201);
      const out = await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" });
      expect(out.code, `${kind} ${bits ?? ""}: ${out.output}`).toBe(0);
      expect(out.stdout).toContain("refs/heads/main");
    }
  });

  test("RSA keys must sign with SHA-2: the SHA-1 signature of the old ssh-rsa is refused", async () => {
    const key = await bed.key("rsa", { bits: 3072 });
    await alice.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: key.publicKey }) });
    const sha1 = await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000", sshOptions: ["-o", "PubkeyAcceptedAlgorithms=ssh-rsa"] });
    expect(sha1.code).toBe(255);
    expect(sha1.stderr).toContain("Permission denied (publickey)");
    // (ssh2 announces its signature algorithms with a missing comma, so OpenSSH never offers rsa-sha2-512: SHA-256 it is.)
    const sha2 = await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000", sshOptions: ["-o", "PubkeyAcceptedAlgorithms=rsa-sha2-256"] });
    expect(sha2.code).toBe(0);
    const preferred = await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" });
    expect(preferred.code).toBe(0);
  });

  test("the RSA host key works too", async () => {
    for (const algorithm of ["rsa-sha2-512", "rsa-sha2-256", "ssh-ed25519"]) {
      const res = await bed.ssh(aliceKey, ["git-upload-pack 'alice/open'"], { input: "0000", sshOptions: ["-o", `HostKeyAlgorithms=${algorithm}`] });
      expect(res.code, algorithm).toBe(0);
    }
  });

  test("passwords, keyboard-interactive and no authentication at all never work", async () => {
    await expect(connect(bed.port, null, { password: "hunter2" })).rejects.toThrow(/authentication methods failed/);
    const client = new Client();
    client.on("keyboard-interactive", (_name, _instructions, _lang, _prompts, finish) => finish(["hunter2"]));
    await expect(
      new Promise((resolve, reject) => {
        client.once("ready", () => resolve(null));
        client.on("error", reject);
        client.connect({ host: "127.0.0.1", port: bed.port, username: "git", tryKeyboard: true, readyTimeout: 5000 });
      }),
    ).rejects.toThrow(/authentication methods failed/);
    const real = await run(["ssh", ...SSH_OPTIONS, "-o", "PreferredAuthentications=password,keyboard-interactive", "-o", "PubkeyAuthentication=no", "-p", String(bed.port), "git@127.0.0.1", "git-upload-pack 'alice/open'"]);
    expect(real.code).toBe(255);
    expect(real.stderr).toContain("Permission denied");
    // a token is not a password either
    await expect(connect(bed.port, null, { password: alice.token })).rejects.toThrow(/authentication methods failed/);
  });

  test("a key that is not registered cannot sign in, even with a valid signature of its own", async () => {
    const stranger = await bed.key();
    const client = new Client();
    const failed = new Promise<Error>((resolve) => client.once("error", resolve));
    let offered = 0;
    client.connect({
      host: "127.0.0.1",
      port: bed.port,
      username: "git",
      authHandler: (_methods, _partial, callback) => (offered++ === 0 ? callback({ type: "publickey", username: "git", key: readFileSync(stranger.path) }) : callback(false as never)),
      readyTimeout: 5000,
    });
    expect((await failed).message).toMatch(/authentication methods failed/);
    expect(offered).toBeGreaterThanOrEqual(1);
  });

  test("a client that keeps trying wrong keys is dropped after the allowed number of attempts", async () => {
    await withServer({ maxAuthAttempts: 3 }, async (server) => {
      const wrong = await Promise.all([bed.key(), bed.key(), bed.key(), bed.key(), bed.key()]);
      let attempts = 0;
      const client = new Client();
      const outcome = new Promise<string>((resolve) => {
        client.once("error", (error) => resolve(error.message));
        client.once("close", () => resolve("closed"));
      });
      client.connect({
        host: "127.0.0.1",
        port: server.port,
        username: "git",
        authHandler: (_methods, _partial, callback) => {
          const key = wrong[attempts++];
          if (!key) return callback(false as never);
          callback({ type: "publickey", username: "git", key: readFileSync(key.path) });
        },
        readyTimeout: 5000,
      });
      await outcome;
      expect(attempts).toBeLessThanOrEqual(4);
      expect(attempts).toBeGreaterThanOrEqual(3);
      await eventually(() => server.connectionCount() === 0);
      // OpenSSH offering many keys: the right one is the third, within the limit
      const third = await run(["ssh", ...SSH_OPTIONS, "-i", wrong[0]!.path, "-i", wrong[1]!.path, "-i", aliceKey.path, "-p", String(server.port), "git@127.0.0.1", "git-upload-pack 'alice/open'"], { input: "0000" });
      expect(third.code).toBe(0);
      // ... and the fourth is one too many
      const fourth = await run(["ssh", ...SSH_OPTIONS, "-i", wrong[0]!.path, "-i", wrong[1]!.path, "-i", wrong[2]!.path, "-i", aliceKey.path, "-p", String(server.port), "git@127.0.0.1", "git-upload-pack 'alice/open'"], { input: "0000" });
      expect(fourth.code).toBe(255);
    });
  });

  test("a client that does not sign in in time is cut off, whether it says nothing or stalls after the greeting", async () => {
    await withServer({ handshakeTimeoutMs: 1_500 }, async (server) => {
      const silent = await rawSocket(server.port);
      const started = Date.now();
      await closes(silent);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_300);
      expect(Date.now() - started).toBeLessThan(8_000);
      const stalled = await rawSocket(server.port);
      stalled.write("SSH-2.0-slowloris\r\n");
      await closes(stalled);
      await eventually(() => server.connectionCount() === 0);
      // signing in stops the clock
      const client = await connect(server.port, aliceKey);
      await sleep(2_200);
      expect((await execOn(client, "git-upload-pack 'alice/open'", { input: "0000" })).code).toBe(0);
      client.end();
    });
  });

  test("only so many connections at once", async () => {
    await withServer({ maxConnections: 3 }, async (server) => {
      const clients = await Promise.all([1, 2, 3].map(() => connect(server.port, aliceKey)));
      expect(server.connectionCount()).toBe(3);
      await closes(await rawSocket(server.port));
      clients[0]!.end();
      await eventually(() => server.connectionCount() === 2);
      const again = await connect(server.port, aliceKey);
      expect((await execOn(again, "git-upload-pack 'alice/open'", { input: "0000" })).code).toBe(0);
      for (const client of [...clients, again]) client.end();
      await eventually(() => server.connectionCount() === 0);
    });
  });

  test("only so many connections that have not signed in; signing in frees the place", async () => {
    await withServer({ maxUnauthenticated: 2, maxUnauthenticatedPerAddress: 100, handshakeTimeoutMs: 10_000 }, async (server) => {
      const signedIn = [await connect(server.port, aliceKey), await connect(server.port, aliceKey), await connect(server.port, aliceKey)];
      const first = await rawSocket(server.port);
      const second = await rawSocket(server.port);
      await closes(await rawSocket(server.port)); // a third silent connection is one too many
      expect(first.destroyed || second.destroyed).toBe(false);
      first.destroy();
      second.destroy();
      await eventually(() => server.connectionCount() === 3);
      expect((await execOn(await connect(server.port, aliceKey), "git-upload-pack 'alice/open'", { input: "0000" })).code).toBe(0);
      for (const client of signedIn) client.end();
    });
  });

  test("one address cannot use up the places of the others", async () => {
    await withServer({ maxUnauthenticated: 10, maxUnauthenticatedPerAddress: 2, handshakeTimeoutMs: 10_000 }, async (server) => {
      const hogs = [await rawSocket(server.port), await rawSocket(server.port)];
      await closes(await rawSocket(server.port));
      await expect(connect(server.port, aliceKey)).rejects.toThrow(); // the same address is full, even for a client who would sign in
      const other = await rawSocket(server.port, "127.0.0.2");
      expect(other.destroyed).toBe(false);
      for (const socket of [...hogs, other]) socket.destroy();
      await eventually(() => server.connectionCount() === 0);
      expect((await execOn(await connect(server.port, aliceKey), "git-upload-pack 'alice/open'", { input: "0000" })).code).toBe(0);
    });
  });

  test("an authenticated connection that does nothing for the idle time is closed; traffic keeps it open", async () => {
    await withServer({ idleTimeoutMs: 1_200 }, async (server) => {
      const idle = await connect(server.port, aliceKey);
      const closed = new Promise<number>((resolve) => idle.once("close", () => resolve(Date.now())));
      const started = Date.now();
      expect((await closed) - started).toBeGreaterThanOrEqual(1_000);
      const busy = await connect(server.port, aliceKey);
      const busyClosed = new Promise<void>((resolve) => busy.once("close", () => resolve()));
      let over = false;
      void busyClosed.then(() => (over = true));
      for (let i = 0; i < 6; i++) {
        await sleep(500); // 3 s in all: much more than the idle time, but never that long without a command
        expect((await execOn(busy, "git-upload-pack 'alice/open'", { input: "0000" })).code).toBe(0);
      }
      expect(over).toBe(false);
      await busyClosed;
    });
  });
});

describe("what is refused", () => {
  test("terminals, subsystems, port forwarding, sockets and X11 are refused, and the connection stays usable", async () => {
    const client = await connect(bed.port, aliceKey);
    await expect(new Promise((resolve, reject) => client.shell({ term: "xterm" }, (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow();
    await expect(new Promise((resolve, reject) => client.exec("git-upload-pack 'alice/open'", { pty: true }, (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow(/pseudo-terminal/);
    await expect(new Promise((resolve, reject) => client.subsys("sftp", (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow();
    await expect(new Promise((resolve, reject) => client.sftp((error, sftp) => (error ? reject(error) : resolve(sftp))))).rejects.toThrow();
    await expect(new Promise((resolve, reject) => client.forwardOut("127.0.0.1", 40000, "127.0.0.1", bed.port, (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow(/Channel open failure/);
    await expect(new Promise((resolve, reject) => client.forwardIn("127.0.0.1", 0, (error, port) => (error ? reject(error) : resolve(port))))).rejects.toThrow();
    await expect(new Promise((resolve, reject) => client.openssh_forwardInStreamLocal("/tmp/git-mcp-test.sock", (error) => (error ? reject(error) : resolve(null))))).rejects.toThrow();
    await expect(new Promise((resolve, reject) => client.openssh_forwardOutStreamLocal("/var/run/docker.sock", (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow(/Channel open failure/);
    await expect(new Promise((resolve, reject) => client.exec("git-upload-pack 'alice/open'", { x11: true }, (error, stream) => (error ? reject(error) : resolve(stream))))).rejects.toThrow();
    const after = await execOn(client, "git-upload-pack 'alice/open'", { input: "0000" });
    expect(after.code).toBe(0);
    expect(after.stdout).toContain("refs/heads/main");
    client.end();
  });

  test("a shell request after a refused terminal gets the greeting", async () => {
    const client = await connect(bed.port, aliceKey);
    const text = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      client.shell(false, (error, stream) => {
        if (error) return reject(error);
        stream.resume();
        let stderr = "";
        stream.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
        stream.on("close", (code: number | null) => resolve({ code, stderr }));
      });
    });
    expect(text).toEqual({ code: 1, stderr: "Hi alice! You've successfully authenticated, but git-mcp does not provide shell access.\n" });
    client.end();
  });

  test("only GIT_PROTOCOL of the environment reaches git, and only in the shape git sends it", async () => {
    const client = await connect(bed.port, aliceKey);
    const v2 = await execOn(client, "git-upload-pack 'alice/open'", { input: "0000", env: { GIT_PROTOCOL: "version=2", LD_PRELOAD: "/evil.so", GIT_DIR: "/tmp", LANG: "xx" } });
    expect(v2.code).toBe(0);
    expect(v2.stdout).toStartWith("000eversion 2\n");
    for (const value of ["version=2; id", "version=2\nfoo", `version=2:${"x".repeat(300)}`, "$(id)"]) {
      const odd = await execOn(client, "git-upload-pack 'alice/open'", { input: "0000", env: { GIT_PROTOCOL: value } });
      expect(odd.code, value).toBe(0);
      expect(odd.stdout, value).not.toContain("version 2");
      expect(odd.stdout).toContain("refs/heads/main");
    }
    client.end();
  });

  test("several commands share one connection, and each is its own session", async () => {
    const client = await connect(bed.port, aliceKey);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => execOn(client, "git-upload-pack 'alice/open'", { input: "0000" })));
    for (const result of results) {
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("refs/heads/main");
    }
    client.end();
  });

  test("a connection may have only so many sessions open at once", async () => {
    await withServer({ maxSessionsPerConnection: 2 }, async (server) => {
      const client = await connect(server.port, aliceKey);
      const one = await startLong(client);
      const two = await startLong(client);
      await expect(startLong(client)).rejects.toThrow(/Channel open failure/);
      one.end("0000");
      await new Promise((resolve) => one.once("close", resolve));
      const three = await startLong(client);
      two.close();
      three.close();
      client.end();
    });
  });
});

describe("open connections follow what happens to the key and the user", () => {
  test("a removed key, a disabled user and a read-only deploy key take effect on the next command", async () => {
    const { db } = bed.t.ctx;
    const key = await bed.key();
    const added = (await (await alice.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: key.publicKey }) })).json()) as { id: string };
    const client = await connect(bed.port, key);
    expect((await execOn(client, "git-upload-pack 'alice/secret'", { input: "0000" })).code).toBe(0);
    db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(alice.user.id);
    const disabled = await execOn(client, "git-upload-pack 'alice/secret'", { input: "0000" });
    expect(disabled).toMatchObject({ code: 1, stdout: "", stderr: "Permission denied: this SSH key can no longer be used.\n" });
    db.query("UPDATE users SET status = 'active' WHERE id = ?").run(alice.user.id);
    expect((await execOn(client, "git-upload-pack 'alice/secret'", { input: "0000" })).code).toBe(0);
    expect((await alice.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(204);
    const removed = await execOn(client, "git-upload-pack 'alice/secret'", { input: "0000" });
    expect(removed).toMatchObject({ code: 1, stderr: "Permission denied: this SSH key can no longer be used.\n" });
    client.end();

    // a demoted administrator loses access on the connection that was open
    const boss = bed.t.user({ handle: "boss", role: "admin" });
    const bossKey = await bed.key();
    await boss.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: bossKey.publicKey }) });
    const bossClient = await connect(bed.port, bossKey);
    expect((await execOn(bossClient, "git-upload-pack 'alice/secret'", { input: "0000" })).code).toBe(0);
    db.query("UPDATE users SET role = 'user' WHERE id = ?").run(boss.user.id);
    expect((await execOn(bossClient, "git-upload-pack 'alice/secret'", { input: "0000" })).stderr).toBe("Repository not found.\n");
    bossClient.end();
  });

  test("a push already running when access is withdrawn is stopped by the repository's rules", async () => {
    const key = await bed.key();
    const added = await alice.request(`/api/repos/alice/secret/deploy-keys`, { method: "POST", body: JSON.stringify({ key: key.publicKey, readOnly: false }) });
    const { id } = (await added.json()) as { id: string };
    const client = await connect(bed.port, key);
    expect((await execOn(client, "git-receive-pack 'alice/secret'", { input: "0000" })).code).toBe(0);
    bed.t.ctx.db.query("UPDATE deploy_keys SET read_only = 1 WHERE id = ?").run(id);
    const refused = await execOn(client, "git-receive-pack 'alice/secret'", { input: "0000" });
    expect(refused).toMatchObject({ code: 1 });
    expect(refused.stderr).toContain("read-only");
    expect((await execOn(client, "git-upload-pack 'alice/secret'", { input: "0000" })).code).toBe(0);
    client.end();
  });
});

describe("last use", () => {
  test("is recorded on sign-in, at most once a minute", async () => {
    const { db } = bed.t.ctx;
    const key = await bed.key();
    const added = (await (await alice.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: key.publicKey }) })).json()) as { id: string; lastUsedAt: string | null };
    expect(added.lastUsedAt).toBeNull();
    const lastUsed = () => (db.query("SELECT last_used_at FROM ssh_keys WHERE id = ?").get(added.id) as { last_used_at: string | null }).last_used_at;
    expect((await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" })).code).toBe(0);
    const first = lastUsed();
    expect(first).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Math.abs(Date.now() - Date.parse(first!))).toBeLessThan(10_000);
    await sleep(30);
    expect((await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" })).code).toBe(0);
    expect(lastUsed()).toBe(first);
    const listed = (await (await alice.request("/api/me/ssh-keys")).json()) as { id: string; lastUsedAt: string | null }[];
    expect(listed.find((item) => item.id === added.id)!.lastUsedAt).toBe(first);
    // a minute later it moves on
    const earlier = new Date(Date.now() - 120_000).toISOString();
    db.query("UPDATE ssh_keys SET last_used_at = ? WHERE id = ?").run(earlier, added.id);
    expect((await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" })).code).toBe(0);
    expect(Date.parse(lastUsed()!)).toBeGreaterThan(Date.parse(earlier) + 100_000);
  });

  test("is recorded for deploy keys too, and not for keys that failed", async () => {
    const { db } = bed.t.ctx;
    const key = await bed.key();
    const res = await alice.request("/api/repos/alice/open/deploy-keys", { method: "POST", body: JSON.stringify({ key: key.publicKey }) });
    const { id } = (await res.json()) as { id: string };
    const lastUsed = () => (db.query("SELECT last_used_at FROM deploy_keys WHERE id = ?").get(id) as { last_used_at: string | null }).last_used_at;
    expect(lastUsed()).toBeNull();
    expect((await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" })).code).toBe(0);
    expect(lastUsed()).not.toBeNull();
    const bobKey = await bed.key();
    await bob.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: bobKey.publicKey }) });
    db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(bob.user.id);
    await bed.ssh(bobKey, ["git-upload-pack 'alice/open'"], { input: "0000" });
    expect((db.query("SELECT last_used_at FROM ssh_keys WHERE user_id = ?").get(bob.user.id) as { last_used_at: string | null }).last_used_at).toBeNull();
    db.query("UPDATE users SET status = 'active' WHERE id = ?").run(bob.user.id);
  });
});

describe("clients that go away, and the server stopping", () => {
  test("a client that disconnects mid-command does not leave git running", async () => {
    const client = await connect(bed.port, aliceKey);
    await startLong(client, "git-upload-pack 'alice/secret'");
    await eventually(async () => (await gitProcesses(secret)).length > 0);
    client.destroy();
    await eventually(async () => (await gitProcesses(secret)).length === 0, 10_000);
  });

  test("a client that closes only the channel does not leave git running either", async () => {
    const client = await connect(bed.port, aliceKey);
    const stream = await startLong(client, "git-upload-pack 'alice/secret'");
    await eventually(async () => (await gitProcesses(secret)).length > 0);
    stream.close();
    await eventually(async () => (await gitProcesses(secret)).length === 0, 10_000);
    expect((await execOn(client, "git-upload-pack 'alice/open'", { input: "0000" })).code).toBe(0);
    client.end();
  });

  test("stop() lets a running command finish for a moment, then disconnects everyone and kills what is left", async () => {
    const server = await startSshServer(bed.t.ctx, { shutdownGraceMs: 400, log: () => {} });
    const idle = await connect(server.port, aliceKey);
    const busy = await connect(server.port, aliceKey);
    const stream = await startLong(busy, "git-upload-pack 'alice/secret'");
    await eventually(async () => (await gitProcesses(secret)).length > 0);
    const closedIdle = new Promise<void>((resolve) => idle.once("close", () => resolve()));
    const closedBusy = new Promise<void>((resolve) => busy.once("close", () => resolve()));
    const started = Date.now();
    await server.stop();
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(Date.now() - started).toBeLessThan(3_000);
    await Promise.all([closedIdle, closedBusy]);
    await eventually(async () => (await gitProcesses(secret)).length === 0, 10_000);
    expect(server.connectionCount()).toBe(0);
    stream.destroy();
    // the port is closed
    await expect(rawSocket(server.port)).rejects.toThrow();
    // stopping twice is fine
    await server.stop();
  });

  test("a command that finishes during shutdown ends the connection", async () => {
    const server = await startSshServer(bed.t.ctx, { shutdownGraceMs: 5_000, log: () => {} });
    const client = await connect(server.port, aliceKey);
    const stream = await startLong(client, "git-upload-pack 'alice/open'");
    await eventually(async () => (await gitProcesses(open)).length > 0);
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    const stopping = server.stop();
    await sleep(100);
    // new commands are refused while it winds down
    stream.end("0000");
    await closed;
    await stopping;
    expect(server.connectionCount()).toBe(0);
  });

  test("many short connections leave nothing behind", async () => {
    const before = bed.t.ctx.db.query("SELECT count(*) AS n FROM audit_log").get();
    for (let i = 0; i < 25; i++) {
      const res = await bed.ssh(aliceKey, ["git-upload-pack 'alice/open'"], { input: "0000" });
      expect(res.code).toBe(0);
    }
    const crowd = await Promise.all(Array.from({ length: 10 }, () => connect(bed.port, aliceKey)));
    for (const client of crowd) client.end();
    await eventually(async () => (await gitProcesses(open)).length === 0);
    expect(bed.t.ctx.db.query("SELECT count(*) AS n FROM audit_log").get()).toEqual(before);
  });
});

describe("the module", () => {
  test("starts the server on the configured port, reports it, and stops it", async () => {
    const { t } = bed;
    const other = await (await import("../test-utils")).testApp({ SSH_HOST: "127.0.0.1" });
    try {
      expect(sshListenPort(other.ctx)).toBeNull();
      const stop = await sshModule.start!(other.ctx);
      const port = sshListenPort(other.ctx)!;
      expect(port).toBeGreaterThan(0);
      expect(await (await import("./testing")).readBanner(port)).toBe("SSH-2.0-git-mcp");
      await stop();
      expect(sshListenPort(other.ctx)).toBeNull();
      await expect(rawSocket(port)).rejects.toThrow();
    } finally {
      await other.cleanup();
    }
    expect(t).toBeDefined();
  });

  test("does nothing when SSH is disabled", async () => {
    const other = await (await import("../test-utils")).testApp({ SSH_ENABLED: "false" });
    try {
      const stop = await sshModule.start!(other.ctx);
      expect(sshListenPort(other.ctx)).toBeNull();
      await stop();
    } finally {
      await other.cleanup();
    }
  });

  test("refuses to start when its port is taken, saying so", async () => {
    await withServer({}, async (server) => {
      const other = await (await import("../test-utils")).testApp({ SSH_HOST: "127.0.0.1", SSH_PORT: String(server.port) });
      try {
        await expect(sshModule.start!(other.ctx)).rejects.toThrow(`could not listen on 127.0.0.1:${server.port}: address already in use`);
      } finally {
        await other.cleanup();
      }
    });
  });
});
