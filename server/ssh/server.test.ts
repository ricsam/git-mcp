/**
 * Git over SSH with the real `ssh` and `git` clients: who may do what, deploy keys, the shell greeting, refused
 * commands, protocol v2, host keys and archives. Protocol-level behavior (limits, forwarding, revocation) is in
 * protocol.test.ts.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import type { PushEvent } from "../events";
import type { RepoRow } from "../repos-core";
import type { TestUser } from "../test-utils";
import { hostKeyFingerprints } from "./host-keys";
import { parsePublicKey } from "./keys";
import { readBanner, run, SSH_OPTIONS, sshTestbed, type SshTestbed, type TestKey } from "./testing";

setDefaultTimeout(60_000);

let bed: SshTestbed;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, root: TestUser, erin: TestUser, frank: TestUser;
let aliceKey: TestKey, bobKey: TestKey, carolKey: TestKey, daveKey: TestKey, rootKey: TestKey, erinKey: TestKey, frankKey: TestKey;
let secret: RepoRow, open: RepoRow, inside: RepoRow, empty: RepoRow, service: RepoRow;
const pushes: PushEvent[] = [];
const logs: string[] = [];
let sequence = 0;

async function register(user: TestUser, key: TestKey) {
  const res = await user.request("/api/me/ssh-keys", { method: "POST", body: JSON.stringify({ key: key.publicKey }) });
  if (res.status !== 201) throw new Error(`could not add the key: ${res.status} ${await res.text()}`);
}

async function registerDeployKey(owner: TestUser, fullName: string, key: TestKey, readOnly?: boolean) {
  const res = await owner.request(`/api/repos/${fullName}/deploy-keys`, { method: "POST", body: JSON.stringify({ key: key.publicKey, ...(readOnly === undefined ? {} : { readOnly }) }) });
  if (res.status !== 201) throw new Error(`could not add the deploy key: ${res.status} ${await res.text()}`);
  return (await res.json()) as { id: string; readOnly: boolean };
}

async function commitFile(dir: string, file: string, content: string, message: string): Promise<string> {
  await Bun.write(join(dir, file), content);
  await bed.git.ok(["add", file], { cwd: dir });
  await bed.git.ok(["commit", "-m", message], { cwd: dir });
  return (await bed.git.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
}

/** A fresh working copy of `fullName`, cloned over SSH with the key. */
async function clone(key: TestKey, fullName: string): Promise<string> {
  const name = `work-${++sequence}`;
  const result = await bed.gitAs(key, ["clone", bed.url(fullName), name]);
  if (result.code !== 0) throw new Error(`clone of ${fullName} failed: ${result.output}`);
  return join(bed.git.dir, name);
}

beforeAll(async () => {
  bed = await sshTestbed({}, { log: (line) => logs.push(line) });
  const { t } = bed;
  t.ctx.events.on("push", (event) => void pushes.push(event));
  alice = t.user({ handle: "alice" });
  bob = t.user({ handle: "bob" });
  carol = t.user({ handle: "carol" });
  dave = t.user({ handle: "dave" });
  erin = t.user({ handle: "erin" });
  frank = t.user({ handle: "frank" });
  root = t.user({ handle: "root-admin", role: "admin" });
  secret = await t.repo({ owner: alice, name: "secret", visibility: "private", init: true });
  open = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
  inside = await t.repo({ owner: alice, name: "inside", visibility: "internal", init: true });
  empty = await t.repo({ owner: alice, name: "empty", visibility: "private" });
  t.collaborator(secret, bob, "read");
  t.collaborator(secret, carol, "write");
  const team = t.group({ name: "Team", slug: "team", admin: alice, members: [[erin, "write"], [frank, "read"]] });
  service = await t.repo({ owner: team, name: "service", visibility: "private", init: true, createdBy: alice });
  [aliceKey, bobKey, carolKey, daveKey, rootKey, erinKey, frankKey] = await Promise.all([alice, bob, carol, dave, root, erin, frank].map(() => bed.key()));
  for (const [user, key] of [[alice, aliceKey], [bob, bobKey], [carol, carolKey], [dave, daveKey], [root, rootKey], [erin, erinKey], [frank, frankKey]] as const) await register(user, key);
});

afterAll(async () => {
  await bed.cleanup();
});

describe("users", () => {
  test("the owner clones, commits and pushes branches and tags; others fetch what was pushed", async () => {
    const dir = await clone(aliceKey, "alice/secret");
    const sha = await commitFile(dir, "hello.txt", "hello over ssh\n", "Add hello");
    const push = await bed.gitAs(aliceKey, ["push", "origin", "HEAD:refs/heads/main"], { cwd: dir });
    expect(push.code).toBe(0);
    expect(await bed.t.head(secret, "main")).toBe(sha);
    await bed.t.ctx.events.drain();
    expect(pushes.find((event) => event.repoId === secret.id && event.updates.some((update) => update.newSha === sha))).toMatchObject({ actorId: alice.user.id, source: "push" });

    await bed.git.ok(["tag", "v1"], { cwd: dir });
    const more = await bed.gitAs(aliceKey, ["push", "origin", "v1", "HEAD:refs/heads/feature/x"], { cwd: dir });
    expect(more.code).toBe(0);
    const refs = (await bed.gitAs(aliceKey, ["ls-remote", bed.url("alice/secret")])).stdout;
    expect(refs).toContain("refs/heads/feature/x");
    expect(refs).toContain("refs/tags/v1");

    // a collaborator with read access sees the new commit
    const copy = await clone(bobKey, "alice/secret");
    expect((await bed.git.ok(["log", "-1", "--format=%s"], { cwd: copy })).stdout.trim()).toBe("Add hello");
    // fetching into an existing clone, and deleting a branch, work too
    await commitFile(dir, "second.txt", "2\n", "Second");
    expect((await bed.gitAs(aliceKey, ["push", "origin", "HEAD:refs/heads/main"], { cwd: dir })).code).toBe(0);
    expect((await bed.gitAs(bobKey, ["pull"], { cwd: copy })).code).toBe(0);
    expect((await bed.git.ok(["log", "-1", "--format=%s"], { cwd: copy })).stdout.trim()).toBe("Second");
    expect((await bed.gitAs(aliceKey, ["push", "origin", "--delete", "feature/x"], { cwd: dir })).code).toBe(0);
    expect((await bed.gitAs(aliceKey, ["ls-remote", bed.url("alice/secret")])).stdout).not.toContain("feature/x");
  });

  test("the first push into an empty repository creates its branch", async () => {
    const work = await bed.git.workdir("first-push");
    await bed.git.ok(["init", "-q"], { cwd: work });
    const sha = await commitFile(work, "README.md", "# empty no more\n", "First");
    const push = await bed.gitAs(aliceKey, ["push", bed.url("alice/empty"), "HEAD:refs/heads/main"], { cwd: work });
    expect(push.code).toBe(0);
    expect(await bed.t.head(empty, "main")).toBe(sha);
    const row = bed.t.ctx.db.query("SELECT is_empty, default_branch FROM repositories WHERE id = ?").get(empty.id) as { is_empty: number; default_branch: string };
    expect(row).toEqual({ is_empty: 0, default_branch: "main" });
  });

  test("a collaborator with read access clones but cannot push; one with write access can", async () => {
    const dir = await clone(bobKey, "alice/secret");
    await commitFile(dir, "bob.txt", "bob\n", "Bob's change");
    const refused = await bed.gitAs(bobKey, ["push", "origin", "HEAD:refs/heads/bobs"], { cwd: dir });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("You need write access to push to this repository (your access: read)");
    expect(await bed.t.head(secret, "bobs")).toBeNull();

    const carols = await clone(carolKey, "alice/secret");
    await commitFile(carols, "carol.txt", "carol\n", "Carol's change");
    const pushed = await bed.gitAs(carolKey, ["push", "origin", "HEAD:refs/heads/carols"], { cwd: carols });
    expect(pushed.code).toBe(0);
    expect(await bed.t.head(secret, "carols")).not.toBeNull();
  });

  test("group roles apply: a writer pushes, a reader cannot", async () => {
    const erins = await clone(erinKey, "team/service");
    await commitFile(erins, "erin.txt", "erin\n", "Erin");
    expect((await bed.gitAs(erinKey, ["push", "origin", "HEAD:refs/heads/erin"], { cwd: erins })).code).toBe(0);
    const franks = await clone(frankKey, "team/service");
    await commitFile(franks, "frank.txt", "frank\n", "Frank");
    const refused = await bed.gitAs(frankKey, ["push", "origin", "HEAD:refs/heads/frank"], { cwd: franks });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("your access: read");
    expect(await bed.t.head(service, "frank")).toBeNull();
  });

  test("someone with no access cannot tell a private repository from one that does not exist", async () => {
    const stranger = await bed.gitAs(daveKey, ["clone", bed.url("alice/secret"), "nope"]);
    expect(stranger.code).not.toBe(0);
    expect(stranger.stderr).toContain("Repository not found.");
    const missing = await bed.gitAs(daveKey, ["clone", bed.url("alice/does-not-exist"), "nope2"]);
    expect(missing.stderr).toContain("Repository not found.");
    const nobody = await bed.gitAs(daveKey, ["clone", bed.url("nobody/anything"), "nope3"]);
    expect(nobody.stderr).toContain("Repository not found.");
    const direct = await bed.ssh(daveKey, ["git-upload-pack 'alice/secret'"]);
    expect(direct).toMatchObject({ code: 1, stdout: "", stderr: "Repository not found.\n" });
    expect((await bed.ssh(daveKey, ["git-upload-pack 'alice/does-not-exist'"])).stderr).toBe(direct.stderr);
    // pushing is no different
    const push = await bed.ssh(daveKey, ["git-receive-pack 'alice/secret'"]);
    expect(push).toMatchObject({ code: 1, stderr: "Repository not found.\n" });
  });

  test("public and internal repositories can be cloned by any user but pushed only with write access", async () => {
    for (const name of ["alice/open", "alice/inside"]) {
      const dir = await clone(daveKey, name);
      await commitFile(dir, "dave.txt", "dave\n", "Dave");
      const refused = await bed.gitAs(daveKey, ["push", "origin", "HEAD:refs/heads/dave"], { cwd: dir });
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain("You need write access");
    }
    expect(await bed.t.head(open, "dave")).toBeNull();
    expect(await bed.t.head(inside, "dave")).toBeNull();
  });

  test("an instance administrator can push anywhere", async () => {
    const dir = await clone(rootKey, "alice/secret");
    await commitFile(dir, "admin.txt", "admin\n", "Admin");
    expect((await bed.gitAs(rootKey, ["push", "origin", "HEAD:refs/heads/admin"], { cwd: dir })).code).toBe(0);
  });

  test("an archived repository can be cloned, not pushed to", async () => {
    const repo = await bed.t.repo({ owner: alice, name: "frozen", visibility: "private", init: true });
    const dir = await clone(aliceKey, "alice/frozen");
    await commitFile(dir, "late.txt", "late\n", "Too late");
    bed.t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), repo.id);
    const refused = await bed.gitAs(aliceKey, ["push", "origin", "HEAD:refs/heads/late"], { cwd: dir });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("archived");
    expect((await bed.gitAs(aliceKey, ["clone", bed.url("alice/frozen"), "again"])).code).toBe(0);
  });

  test("a key nobody registered is refused, even for public repositories", async () => {
    const stranger = await bed.key();
    const probe = await bed.ssh(stranger, ["git-upload-pack 'alice/open'"]);
    expect(probe.code).toBe(255);
    expect(probe.stderr).toContain("Permission denied (publickey)");
    const clone = await bed.gitAs(stranger, ["clone", bed.url("alice/open"), "stranger"]);
    expect(clone.code).not.toBe(0);
    expect(clone.stderr).toContain("Permission denied (publickey)");
  });

  test("the same key works with any user name", async () => {
    for (const user of ["git", "alice", "root", "someone-else"]) {
      const res = await bed.ssh(aliceKey, ["git-upload-pack 'alice/open'"], { user, input: "0000" });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("refs/heads/main");
    }
  });

  test("disabled and invited users cannot sign in; reactivating them restores access", async () => {
    const { db } = bed.t.ctx;
    const set = (status: string) => db.query("UPDATE users SET status = ? WHERE id = ?").run(status, bob.user.id);
    expect((await bed.ssh(bobKey, ["git-upload-pack 'alice/open'"], { input: "0000" })).code).toBe(0);
    for (const status of ["disabled", "invited"]) {
      set(status);
      const res = await bed.ssh(bobKey, ["git-upload-pack 'alice/open'"], { input: "0000" });
      expect(res.code).toBe(255);
      expect(res.stderr).toContain("Permission denied (publickey)");
      expect((await bed.gitAs(bobKey, ["clone", bed.url("alice/open"), `bob-${status}`])).code).not.toBe(0);
    }
    set("active");
    expect((await bed.gitAs(bobKey, ["clone", bed.url("alice/secret"), "bob-active"])).code).toBe(0);
  });

  test("removing a key takes effect at once", async () => {
    const key = await bed.key();
    await register(erin, key);
    expect((await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" })).code).toBe(0);
    const list = (await (await erin.request("/api/me/ssh-keys")).json()) as { id: string; fingerprint: string }[];
    const added = list.find((item) => item.fingerprint === parsePublicKey(key.publicKey).fingerprint)!;
    expect((await erin.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(204);
    const refused = await bed.ssh(key, ["git-upload-pack 'alice/open'"], { input: "0000" });
    expect(refused.code).toBe(255);
    expect(refused.stderr).toContain("Permission denied (publickey)");
    // her other key is untouched
    expect((await bed.ssh(erinKey, ["git-upload-pack 'alice/open'"], { input: "0000" })).code).toBe(0);
  });
});

describe("deploy keys", () => {
  let readKey: TestKey, writeKey: TestKey;

  beforeAll(async () => {
    readKey = await bed.key();
    writeKey = await bed.key();
  });

  test("a read-only deploy key (the default) fetches but never pushes", async () => {
    const created = await registerDeployKey(alice, "alice/secret", readKey);
    expect(created.readOnly).toBe(true);
    const dir = await clone(readKey, "alice/secret");
    await commitFile(dir, "ci.txt", "ci\n", "From CI");
    const refused = await bed.gitAs(readKey, ["push", "origin", "HEAD:refs/heads/ci"], { cwd: dir });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("This deploy key is read-only");
    expect(await bed.t.head(secret, "ci")).toBeNull();
  });

  test("a deploy key with write access pushes, without a user behind it", async () => {
    const created = await registerDeployKey(alice, "alice/secret", writeKey, false);
    expect(created.readOnly).toBe(false);
    const dir = await clone(writeKey, "alice/secret");
    const sha = await commitFile(dir, "deploy.txt", "deployed\n", "Deploy");
    const push = await bed.gitAs(writeKey, ["push", "origin", "HEAD:refs/heads/deployed"], { cwd: dir });
    expect(push.code).toBe(0);
    expect(await bed.t.head(secret, "deployed")).toBe(sha);
    await bed.t.ctx.events.drain();
    expect(pushes.find((event) => event.repoId === secret.id && event.updates.some((update) => update.newSha === sha))).toMatchObject({ actorId: null, source: "push" });
  });

  test("a deploy key reaches its repository only: no other repository, not even a public one", async () => {
    for (const [key, name] of [
      [readKey, "alice/open"],
      [readKey, "alice/inside"],
      [readKey, "team/service"],
      [writeKey, "alice/open"],
      [writeKey, "alice/frozen"],
    ] as const) {
      const clone = await bed.ssh(key, [`git-upload-pack '${name}'`], { input: "0000" });
      expect(clone).toMatchObject({ code: 1, stderr: "Repository not found.\n" });
      const push = await bed.ssh(key, [`git-receive-pack '${name}'`], { input: "0000" });
      expect(push).toMatchObject({ code: 1, stderr: "Repository not found.\n" });
    }
  });

  test("a deploy key does not give shell access either, and says what it is", async () => {
    const res = await bed.ssh(readKey, [], { sshOptions: ["-T"] });
    expect(res.code).toBe(1);
    expect(res.stderr).toBe("Hi alice/secret! You've successfully authenticated, but git-mcp does not provide shell access.\n");
  });

  test("removing a deploy key, or making it read-only, applies to the next command", async () => {
    const key = await bed.key();
    const { id } = await registerDeployKey(alice, "alice/secret", key, false);
    const dir = await clone(key, "alice/secret");
    await commitFile(dir, "x.txt", "x\n", "x");
    expect((await bed.gitAs(key, ["push", "origin", "HEAD:refs/heads/x1"], { cwd: dir })).code).toBe(0);
    bed.t.ctx.db.query("UPDATE deploy_keys SET read_only = 1 WHERE id = ?").run(id);
    const refused = await bed.gitAs(key, ["push", "origin", "HEAD:refs/heads/x2"], { cwd: dir });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("read-only");
    const removed = await alice.request(`/api/repos/alice/secret/deploy-keys/${id}`, { method: "DELETE" });
    expect(removed.status).toBe(204);
    const gone = await bed.ssh(key, ["git-upload-pack 'alice/secret'"], { input: "0000" });
    expect(gone.code).toBe(255);
  });

  test("deleting the repository removes its deploy keys", async () => {
    const repo = await bed.t.repo({ owner: alice, name: "short-lived", visibility: "private", init: true });
    const key = await bed.key();
    await registerDeployKey(alice, "alice/short-lived", key);
    expect((await bed.ssh(key, ["git-upload-pack 'alice/short-lived'"], { input: "0000" })).code).toBe(0);
    bed.t.ctx.db.query("DELETE FROM repositories WHERE id = ?").run(repo.id);
    expect((await bed.ssh(key, ["git-upload-pack 'alice/short-lived'"], { input: "0000" })).code).toBe(255);
  });
});

describe("the shell, and what is refused", () => {
  test("a shell request gets the greeting and exit status 1", async () => {
    const res = await bed.ssh(aliceKey, [], { sshOptions: ["-T"] });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("Hi alice! You've successfully authenticated, but git-mcp does not provide shell access.\n");
  });

  test("a terminal is refused, then the shell greeting follows (as an interactive ssh shows it)", async () => {
    // A real pseudo-terminal, like a person typing `ssh git@host`: ssh asks for a pty, is told no, and goes on.
    if (!Bun.which("script")) return;
    const command = ["ssh", ...SSH_OPTIONS, "-i", aliceKey.path, "-p", String(bed.port), "git@127.0.0.1"].join(" ");
    const res = await run(["script", "-qec", command, "/dev/null"], { input: "" });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("PTY allocation request failed on channel 0\r\nHi alice! You've successfully authenticated, but git-mcp does not provide shell access.\r\n");
  });

  test("a client that insists on a terminal (ssh -tt) gives up when it is refused", async () => {
    const res = await bed.ssh(aliceKey, [], { sshOptions: ["-tt"] });
    expect(res.code).toBe(255);
    expect(res.stderr).toContain("PTY allocation request failed");
  });

  test("other commands are refused with exit status 1", async () => {
    for (const command of ["ls", "bash -c id", "git-lfs-authenticate 'alice/open' download", "git-upload-pack", "scp -t /tmp", "git-upload-pack 'alice/open'; id", "git log"]) {
      const res = await bed.ssh(aliceKey, [command], { input: "" });
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toMatch(/^(Unsupported command|Invalid repository path)/);
    }
  });

  test("subsystems such as sftp are refused", async () => {
    const res = await bed.ssh(aliceKey, ["sftp"], { sshOptions: ["-s"], timeoutMs: 15_000 });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("subsystem request failed");
  });

  test("paths that are not exactly owner/repo are refused before anything is looked up", async () => {
    for (const path of ["alice", "alice/open/extra", "../etc/passwd", "alice/.git", "-alice/open", "alice/ope n"]) {
      const res = await bed.ssh(aliceKey, [`git-upload-pack '${path}'`], { input: "0000" });
      expect(res.code).toBe(1);
      expect(res.stderr).toBe("Invalid repository path. Use the form owner/repo.git.\n");
    }
  });

  test("the spellings of git clients all work, and case in names is ignored", async () => {
    for (const command of ["git-upload-pack 'alice/open.git'", "git-upload-pack '/alice/open'", "git upload-pack 'alice/open'", 'git-upload-pack "alice/open.git"', "git-upload-pack Alice/OPEN.git"]) {
      const res = await bed.ssh(aliceKey, [command], { input: "0000" });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("refs/heads/main");
    }
  });
});

describe("git protocol", () => {
  test("protocol version 2 reaches git through the SSH environment", async () => {
    const v2 = await bed.gitAs(aliceKey, ["ls-remote", bed.url("alice/open")], { config: { "protocol.version": "2" }, env: { GIT_TRACE_PACKET: "1" } });
    expect(v2.code).toBe(0);
    expect(v2.stderr).toMatch(/< version 2\n/);
    const v0 = await bed.gitAs(aliceKey, ["ls-remote", bed.url("alice/open")], { config: { "protocol.version": "0" }, env: { GIT_TRACE_PACKET: "1" } });
    expect(v0.code).toBe(0);
    expect(v0.stderr).not.toMatch(/< version 2\n/);
    expect(v0.stdout).toContain("refs/heads/main");
    const v1 = await bed.gitAs(aliceKey, ["ls-remote", bed.url("alice/open")], { config: { "protocol.version": "1" }, env: { GIT_TRACE_PACKET: "1" } });
    expect(v1.code).toBe(0);
    expect(v1.stderr).toMatch(/< version 1\n/);
  });

  test("clone, fetch and push work with every protocol version", async () => {
    for (const version of ["0", "1", "2"]) {
      const name = `proto-${version}`;
      const cloned = await bed.gitAs(aliceKey, ["clone", bed.url("alice/open"), name], { config: { "protocol.version": version } });
      expect(cloned.code).toBe(0);
      const dir = join(bed.git.dir, name);
      await commitFile(dir, `v${version}.txt`, version, `Protocol ${version}`);
      const pushed = await bed.gitAs(aliceKey, ["push", "origin", `HEAD:refs/heads/proto-${version}`], { cwd: dir, config: { "protocol.version": version } });
      expect(pushed.code).toBe(0);
      expect((await bed.gitAs(aliceKey, ["fetch", "origin"], { cwd: dir, config: { "protocol.version": version } })).code).toBe(0);
    }
  });

  test("git archive --remote works over SSH (git-upload-archive), with the same access rules", async () => {
    const archive = await bed.gitAs(aliceKey, ["archive", `--remote=${bed.url("alice/secret")}`, "--format=tar", "-o", "secret.tar", "HEAD"]);
    expect(archive.code).toBe(0);
    const listing = await run(["tar", "tf", join(bed.git.dir, "secret.tar")]);
    expect(listing.stdout).toContain("README.md");
    const refused = await bed.gitAs(daveKey, ["archive", `--remote=${bed.url("alice/secret")}`, "--format=tar", "-o", "nope.tar", "HEAD"]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("Repository not found.");
  });

  test("large pushes and clones arrive intact, with several clients at once", async () => {
    const repo = await bed.t.repo({ owner: alice, name: "big", visibility: "private" });
    const work = await bed.git.workdir("big-work");
    await bed.git.ok(["init", "-q"], { cwd: work });
    const data = new Uint8Array(24 * 1024 * 1024);
    for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(i + 65536, data.length)));
    await Bun.write(join(work, "data.bin"), data);
    await Bun.write(join(work, "small.txt"), "small\n");
    await bed.git.ok(["add", "."], { cwd: work });
    await bed.git.ok(["commit", "-m", "big"], { cwd: work });
    const pushed = await bed.gitAs(aliceKey, ["push", bed.url("alice/big"), "HEAD:refs/heads/main"], { cwd: work });
    expect(pushed.code).toBe(0);
    expect(await bed.t.head(repo, "main")).not.toBeNull();
    const expected = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    const clones = await Promise.all([1, 2, 3, 4].map((n) => bed.gitAs(aliceKey, ["clone", "-q", bed.url("alice/big"), `big-${n}`])));
    for (const [index, result] of clones.entries()) {
      expect(result.code).toBe(0);
      const dir = join(bed.git.dir, `big-${index + 1}`);
      const hash = new Bun.CryptoHasher("sha256").update(new Uint8Array(await Bun.file(join(dir, "data.bin")).arrayBuffer())).digest("hex");
      expect(hash).toBe(expected);
      expect((await bed.git.git(["fsck", "--strict"], { cwd: dir })).code).toBe(0);
    }
  });
});

describe("host keys", () => {
  test("the fingerprints in the configuration are those ssh-keyscan reports", async () => {
    const scan = await run(["ssh-keyscan", "-p", String(bed.port), "-t", "ed25519,rsa", "127.0.0.1"]);
    expect(scan.code).toBe(0);
    const listed = await run(["ssh-keygen", "-lf", "-"], { input: scan.stdout });
    const found = [...listed.stdout.matchAll(/^(\d+) (SHA256:\S+) \S+ \((\w+)\)$/gm)].map((match) => ({ bits: Number(match[1]), fingerprint: `${match[2]} (${match[3]})` }));
    expect(found.map((entry) => entry.fingerprint).sort()).toEqual([...hostKeyFingerprints(bed.t.ctx)].sort());
    expect(found.find((entry) => entry.fingerprint.endsWith("(RSA)"))!.bits).toBe(3072);
    expect(found.find((entry) => entry.fingerprint.endsWith("(ED25519)"))!.bits).toBe(256);
    // and the public configuration shows them
    const config = (await (await bed.t.request("/api/config")).json()) as { ssh: { hostKeyFingerprints: string[] } };
    expect([...config.ssh.hostKeyFingerprints].sort()).toEqual([...hostKeyFingerprints(bed.t.ctx)].sort());
  });

  test("the server identifies itself as git-mcp", async () => {
    expect(await readBanner(bed.port)).toBe("SSH-2.0-git-mcp");
  });
});

describe("logs", () => {
  test("record who signed in and what they ran, without key material", () => {
    const text = logs.join("\n");
    expect(text).toContain("alice signed in from");
    expect(text).toMatch(/alice upload-pack alice\/secret exit 0 in \d+ms/);
    expect(text).toMatch(/alice receive-pack alice\/secret exit 0 in \d+ms/);
    for (const key of [aliceKey, bobKey, daveKey]) {
      const [, data] = key.publicKey.split(" ");
      expect(text).not.toContain(data!);
    }
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain("SHA256:");
  });
});
