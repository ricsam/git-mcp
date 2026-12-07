/**
 * The service runner shared by git over HTTP and over SSH: who may run which service on which repository, and the
 * non-HTTP way of running git (plain pipes, as SSH uses it).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { now } from "../db";
import type { Principal } from "../access";
import { getRepo, type RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { getUser } from "../users-core";
import { gitRuntime, stopGitRuntime } from "./runtime";
import { authorizeGitService, type GitService, sanitizeGitProtocol, spawnGitService, unreadable } from "./service";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, erin: TestUser, root: TestUser;
let pub: RepoRow, internal: RepoRow, priv: RepoRow, archived: RepoRow;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ handle: "alice" });
  bob = t.user({ handle: "bob" });
  carol = t.user({ handle: "carol" });
  dave = t.user({ handle: "dave" });
  erin = t.user({ handle: "erin" });
  root = t.user({ handle: "root", role: "admin" });
  pub = await t.repo({ owner: alice, name: "pub", visibility: "public", init: true });
  internal = await t.repo({ owner: alice, name: "internal", visibility: "internal", init: true });
  priv = await t.repo({ owner: alice, name: "priv", visibility: "private", init: true });
  archived = await t.repo({ owner: alice, name: "archived", visibility: "private", init: true });
  t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), archived.id);
  archived = getRepo(t.ctx.db, archived.id)!;
  for (const repo of [pub, internal, priv, archived]) {
    t.collaborator(repo, carol, "read");
    t.collaborator(repo, dave, "write");
    t.collaborator(repo, erin, "maintain");
  }
});

afterAll(async () => {
  await stopGitRuntime(t.ctx);
  await t.cleanup();
});

const user = (who: TestUser, scopes?: ("read" | "write" | "admin")[]): Principal => ({ kind: "user", user: getUser(t.ctx.db, who.user.id)!, scopes });
const anonymous: Principal = { kind: "anonymous" };
const deployKey = (repo: RepoRow, readOnly: boolean): Principal => ({ kind: "deploy_key", keyId: "key", repoId: repo.id, readOnly });

function decide(principal: Principal, repo: RepoRow, service: GitService): string | number {
  const result = authorizeGitService(t.ctx, { repo, principal, service, transport: "http" });
  return result.ok ? "ok" : result.status;
}

/** The decisions for a public, an internal and a private repository, labelled for readable failures. */
function decisions(label: string, principal: Principal, service: GitService): unknown[] {
  return [label, service, [pub, internal, priv].map((repo) => decide(principal, repo, service))];
}

describe("authorizeGitService", () => {
  test("fetching and archiving need read access; anonymous callers only reach public repositories", () => {
    for (const service of ["upload-pack", "upload-archive"] as const) {
      // [principal, public, internal, private]
      const table: [string, Principal, (string | number)[]][] = [
        ["anonymous", anonymous, ["ok", 401, 401]],
        ["a user without a role", user(bob), ["ok", "ok", 404]],
        ["the owner", user(alice), ["ok", "ok", "ok"]],
        ["a reader", user(carol), ["ok", "ok", "ok"]],
        ["a writer", user(dave), ["ok", "ok", "ok"]],
        ["an administrator", user(root), ["ok", "ok", "ok"]],
        ["a token with the read scope", user(bob, ["read"]), ["ok", "ok", 404]],
        ["a token without the read scope", user(alice, ["write"]), [403, 403, 403]],
        ["a deploy key of the private repository", deployKey(priv, true), [404, 404, "ok"]],
      ];
      for (const [label, principal, expected] of table) {
        expect(decisions(label, principal, service)).toEqual([label, service, expected]);
      }
    }
  });

  test("pushing needs write access and the write scope; anonymous callers are asked to sign in", () => {
    // [principal, public, internal, private]
    const table: [string, Principal, (string | number)[]][] = [
      ["anonymous", anonymous, [401, 401, 401]],
      ["a user without a role", user(bob), [403, 403, 404]],
      ["a reader", user(carol), [403, 403, 403]],
      ["a writer", user(dave), ["ok", "ok", "ok"]],
      ["a maintainer", user(erin), ["ok", "ok", "ok"]],
      ["the owner", user(alice), ["ok", "ok", "ok"]],
      ["an administrator", user(root), ["ok", "ok", "ok"]],
      ["a writer's token without the write scope", user(dave, ["read"]), [403, 403, 403]],
      ["a writer's token with the write scope", user(dave, ["write"]), ["ok", "ok", "ok"]],
      ["a writer's token with every scope", user(dave, ["read", "write", "admin"]), ["ok", "ok", "ok"]],
      ["a read-only deploy key", deployKey(priv, true), [404, 404, 403]],
      ["a deploy key that may write", deployKey(priv, false), [404, 404, "ok"]],
    ];
    for (const [label, principal, expected] of table) {
      expect(decisions(label, principal, "receive-pack")).toEqual([label, "receive-pack", expected]);
    }
  });

  test("archived repositories can be fetched but not pushed to, whoever asks", () => {
    for (const who of [alice, dave, erin, root]) {
      expect(decide(user(who), archived, "upload-pack")).toBe("ok");
      expect(decide(user(who), archived, "receive-pack")).toBe(403);
    }
    const refusal = authorizeGitService(t.ctx, { repo: archived, principal: user(alice), service: "receive-pack", transport: "ssh" });
    expect(refusal).toEqual({ ok: false, status: 403, message: "This repository is archived and read-only" });
  });

  test("the messages are safe to show: they say what is needed, never what exists", () => {
    const messages = new Set<string>();
    for (const principal of [anonymous, user(bob), user(carol), user(dave, ["read"]), user(alice, ["write"]), deployKey(priv, true)]) {
      for (const repo of [pub, priv, archived]) {
        for (const service of ["upload-pack", "receive-pack", "upload-archive"] as const) {
          const result = authorizeGitService(t.ctx, { repo, principal, service, transport: "http" });
          if (!result.ok) messages.add(result.message);
        }
      }
    }
    expect([...messages].sort()).toEqual([
      "Authentication required: pushing needs an account; use a personal access token as the password",
      "Authentication required: use your handle and a personal access token as the password",
      "Repository not found",
      "This access token lacks the read scope: create a token with the read scope to fetch",
      "This access token lacks the write scope: create a token with the write scope to push",
      "This deploy key is read-only",
      "This repository is archived and read-only",
      "You need write access to push to this repository (your access: read)",
    ].sort());
    for (const message of messages) expect(message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}|\/tmp\/|\.git\b/);
  });

  test("a repository that does not exist is answered like one the caller cannot read", () => {
    expect(unreadable(anonymous, "upload-pack")).toMatchObject({ ok: false, status: 401 });
    expect(unreadable(anonymous, "receive-pack")).toMatchObject({ ok: false, status: 401 });
    expect(unreadable(user(bob), "upload-pack")).toEqual({ ok: false, status: 404, message: "Repository not found" });
    expect(unreadable(deployKey(priv, false), "receive-pack")).toEqual({ ok: false, status: 404, message: "Repository not found" });
  });

  test("with public repositories off, anonymous callers cannot fetch public ones either", () => {
    const current = getInstanceSettings(t.ctx.db);
    try {
      setInstanceSettings(t.ctx.db, { ...current, allowPublicRepos: false });
      expect(decide(anonymous, pub, "upload-pack")).toBe(401);
      expect(decide(user(bob), pub, "upload-pack")).toBe("ok");
    } finally {
      setInstanceSettings(t.ctx.db, current);
    }
    expect(decide(anonymous, pub, "upload-pack")).toBe("ok");
  });
});

describe("sanitizeGitProtocol", () => {
  test("passes what git sends and nothing else", () => {
    expect(sanitizeGitProtocol("version=2")).toBe("version=2");
    expect(sanitizeGitProtocol(" version=1 ")).toBe("version=1");
    expect(sanitizeGitProtocol("version=2:object-format=sha1")).toBe("version=2:object-format=sha1");
    for (const bad of [null, undefined, "", "   ", "version=2\nGIT_DIR=/", "a b", "x".repeat(200), "version=2;ls", "$(id)", "=2"] as const) {
      expect(sanitizeGitProtocol(bad)).toBeNull();
    }
  });
});

/** Reads pkt-lines from a stream until the first flush packet. */
async function readPackets(stream: ReadableStream<Uint8Array>, until: (text: string) => boolean): Promise<string> {
  const reader = stream.getReader();
  let text = "";
  try {
    while (!until(text)) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
  } finally {
    reader.releaseLock();
  }
  return text;
}

describe("spawnGitService (the plain pipes SSH uses)", () => {
  test("upload-pack advertises the refs, speaks protocol v2 on request, and ends when its input does", async () => {
    const request = { repo: priv, principal: user(carol), service: "upload-pack" as const, transport: "ssh" as const };
    const v0 = spawnGitService(t.ctx, request, { statelessRpc: false });
    const advertisement = await readPackets(v0.proc.stdout, (text) => text.includes("0000"));
    expect(advertisement).toContain("refs/heads/main");
    expect(advertisement).toContain("symref=HEAD:refs/heads/main");
    v0.proc.stdin.write("0000");
    await v0.proc.stdin.end();
    expect(await v0.done).toBe(0);

    const v2 = spawnGitService(t.ctx, { ...request, gitProtocol: "version=2" }, { statelessRpc: false });
    const capabilities = await readPackets(v2.proc.stdout, (text) => text.includes("0000"));
    expect(capabilities.startsWith("000eversion 2\n")).toBe(true);
    expect(capabilities).toContain("ls-refs");
    await v2.proc.stdin.end();
    expect(await v2.done).toBe(0);
  });

  test("stateless requests answer a single exchange", async () => {
    const spawned = spawnGitService(t.ctx, { repo: pub, principal: anonymous, service: "upload-pack", transport: "http" }, { statelessRpc: true, advertiseRefs: true });
    await spawned.proc.stdin.end();
    const out = await new Response(spawned.proc.stdout).text();
    expect(out).toContain("refs/heads/main");
    expect(await spawned.done).toBe(0);
  });

  test("upload-archive streams an archive of a revision", async () => {
    const spawned = spawnGitService(t.ctx, { repo: pub, principal: anonymous, service: "upload-archive", transport: "ssh" }, { statelessRpc: false });
    const pkt = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;
    spawned.proc.stdin.write(`${pkt("argument --format=tar\n")}${pkt("argument HEAD\n")}0000`);
    await spawned.proc.stdin.end();
    const [out, err] = await Promise.all([new Response(spawned.proc.stdout).arrayBuffer(), new Response(spawned.proc.stderr).text()]);
    expect(await spawned.done).toBe(0);
    expect(err).toBe("");
    const bytes = Buffer.from(out);
    expect(bytes.subarray(0, 12).toString("latin1")).toBe("0008ACK\n0000");
    expect(bytes.includes("README.md")).toBe(true);
  });

  test("kill() stops a fetch at once; done resolves with the exit status", async () => {
    const spawned = spawnGitService(t.ctx, { repo: priv, principal: user(alice), service: "upload-pack", transport: "ssh" }, { statelessRpc: false });
    await readPackets(spawned.proc.stdout, (text) => text.includes("0000"));
    spawned.kill();
    const code = await spawned.done;
    expect(code).not.toBe(0);
    spawned.kill(); // harmless afterwards
  });

  test("a push context exists only while its process runs", async () => {
    const runtime = gitRuntime(t.ctx);
    const spawned = spawnGitService(t.ctx, { repo: priv, principal: user(dave), service: "receive-pack", transport: "ssh" }, { statelessRpc: false });
    expect(runtime.pushes.size).toBe(1);
    const [push] = [...runtime.pushes.values()];
    expect(push).toMatchObject({ repoId: priv.id, transport: "ssh" });
    expect(push!.principal.kind).toBe("user");
    // A client that goes away without sending anything: git sees the end of its input and finishes.
    spawned.kill();
    const [out] = await Promise.all([new Response(spawned.proc.stdout).text(), new Response(spawned.proc.stderr).text()]);
    expect(out).toContain("refs/heads/main");
    await spawned.done;
    expect(runtime.pushes.size).toBe(0);
  });

  test("the environment git runs in has no push context unless it is receiving a push", async () => {
    const runtime = gitRuntime(t.ctx);
    const before = runtime.pushes.size;
    const fetch = spawnGitService(t.ctx, { repo: pub, principal: anonymous, service: "upload-pack", transport: "ssh" }, { statelessRpc: false });
    const advertise = spawnGitService(t.ctx, { repo: priv, principal: user(dave), service: "receive-pack", transport: "http" }, { statelessRpc: true, advertiseRefs: true });
    expect(runtime.pushes.size).toBe(before);
    for (const spawned of [fetch, advertise]) {
      await spawned.proc.stdin.end();
      await Promise.all([new Response(spawned.proc.stdout).text(), new Response(spawned.proc.stderr).text()]);
      await spawned.done;
    }
  });
});
