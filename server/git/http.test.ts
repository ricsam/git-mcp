/**
 * Git smart HTTP with a real git client against a real HTTP server: who may clone and fetch, what unauthorized callers
 * see, the wire protocol (v0, v1, v2), request bodies (gzip, content types, size cap) and clients that go away.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { SESSION_COOKIE } from "../../shared/brand";
import type { InstanceSettings } from "../../shared/types";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { limits, requestedProtocolVersion } from "./http";
import { type GitClient, gitClient, type GitServer, serveApp } from "./testing";

let t: TestApp;
let server: GitServer;
let client: GitClient;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser;
let pub: RepoRow, internal: RepoRow, priv: RepoRow;

beforeAll(async () => {
  t = await testApp();
  server = serveApp(t);
  client = await gitClient();
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave", scopes: ["write"] });
  pub = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
  internal = await t.repo({ owner: alice, name: "inside", visibility: "internal", init: true });
  priv = await t.repo({ owner: alice, name: "secret", visibility: "private", init: true });
  t.collaborator(priv, carol, "read");
});

afterAll(async () => {
  await server.stop();
  await client.cleanup();
  await t.cleanup();
});

const infoRefs = (path: string, init: RequestInit = {}, service = "git-upload-pack") => fetch(`${server.origin}/${path}/info/refs?service=${service}`, init);
const basic = (user: TestUser) => ({ Authorization: user.basicAuth() });

let clones = 0;
/** Clones into a fresh directory; returns git's result and the directory. */
async function clone(fullName: string, as?: TestUser, extra: string[] = [], config: Record<string, string> = {}) {
  const dir = `clone-${++clones}`;
  const result = await client.git(["clone", ...extra, server.url(fullName), dir], { as, config });
  return { ...result, path: join(client.dir, dir) };
}

describe("who may fetch", () => {
  test("anyone can clone a public repository, signed in or not", async () => {
    const anonymous = await clone("alice/open");
    expect(anonymous.code).toBe(0);
    expect(await Bun.file(join(anonymous.path, "README.md")).text()).toContain("# open");
    expect((await clone("alice/open", bob)).code).toBe(0);
  });

  test("anonymous callers are asked to sign in for private and internal repositories", async () => {
    for (const name of ["secret", "inside"]) {
      const res = await infoRefs(`alice/${name}.git`);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe('Basic realm="git-mcp"');
      expect(res.headers.get("Content-Type")).toStartWith("text/plain");
      const result = await clone(`alice/${name}`);
      expect(result.code).not.toBe(0);
    }
  });

  test("a repository that does not exist looks exactly like a private one to anonymous callers", async () => {
    const missing = await infoRefs("alice/nothing-here.git");
    const hidden = await infoRefs("alice/secret.git");
    expect(missing.status).toBe(401);
    expect(await missing.text()).toBe(await hidden.text());
    expect(missing.headers.get("WWW-Authenticate")).toBe(hidden.headers.get("WWW-Authenticate"));
    expect((await infoRefs("nobody/nothing.git")).status).toBe(401);
  });

  test("signed-in callers get 404 for repositories they cannot read, whether or not they exist", async () => {
    const hidden = await infoRefs("alice/secret.git", { headers: basic(bob) });
    const missing = await infoRefs("alice/nothing-here.git", { headers: basic(bob) });
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await hidden.text()).toBe(await missing.text());
    const result = await clone("alice/secret", bob);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Repository not found");
  });

  test("any signed-in user can clone an internal repository", async () => {
    expect((await clone("alice/inside", bob)).code).toBe(0);
  });

  test("collaborators clone private repositories; so does the owner, with credentials in the URL", async () => {
    expect((await clone("alice/secret", carol)).code).toBe(0);
    // Credentials in the URL are sent after the first 401 challenge.
    const dir = join(client.dir, "url-credentials");
    const url = server.url("alice/secret", `alice:${alice.token}`);
    const result = await client.git(["clone", url, dir]);
    expect(result.code).toBe(0);
    expect(await Bun.file(join(dir, "README.md")).exists()).toBe(true);
  });

  test("a credential helper supplies the token after the server asks for credentials", async () => {
    // What the guide recommends for scripts: a helper that reads the token from the environment.
    const helper = '!f() { test "$1" = get && echo username=git && echo "password=$GIT_MCP_TOKEN"; }; f';
    const options = { config: { "credential.helper": helper }, env: { GIT_MCP_TOKEN: alice.token } };
    const listed = await client.git(["ls-remote", server.url("alice/secret")], options);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("refs/heads/main");
    const dir = join(client.dir, "helper-clone");
    expect((await client.git(["clone", server.url("alice/secret"), dir], options)).code).toBe(0);
    // Without the helper's token the same URL cannot be read.
    expect((await client.git(["ls-remote", server.url("alice/secret")], { config: { "credential.helper": helper }, env: { GIT_MCP_TOKEN: "gmp_wrong" } })).code).not.toBe(0);
  });

  test("the user name is ignored and a wrong token is a 401", async () => {
    const ok = await infoRefs("alice/secret.git", { headers: { Authorization: `Basic ${Buffer.from(`whoever:${alice.token}`).toString("base64")}` } });
    expect(ok.status).toBe(200);
    const bad = await infoRefs("alice/secret.git", { headers: { Authorization: `Basic ${Buffer.from("alice:gmp_notarealtoken").toString("base64")}` } });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("WWW-Authenticate")).toContain("Basic");
    // git shows a plain-text answer as `remote: …`: say what to do, since people often type their account password.
    expect(bad.headers.get("Content-Type")).toStartWith("text/plain");
    expect(await bad.text()).toBe("Invalid credentials: use a personal access token as the password\n");
    const result = await client.git(["ls-remote", server.url("alice/secret")], { config: { "http.extraHeader": `Authorization: Basic ${Buffer.from("alice:wrong").toString("base64")}` } });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("remote: Invalid credentials: use a personal access token as the password");
  });

  test("session cookies are never accepted on git URLs", async () => {
    const headers = bob.sessionHeaders();
    expect(headers.Cookie).toContain(SESSION_COOKIE);
    expect((await infoRefs("alice/inside.git", { headers: { Cookie: headers.Cookie! } })).status).toBe(401);
    expect((await infoRefs("alice/open.git", { headers: { Cookie: headers.Cookie! } })).status).toBe(200);
  });

  test("a token needs the read scope to fetch", async () => {
    const writeOnly = dave; // scopes: write only
    const res = await infoRefs("alice/open.git", { headers: basic(writeOnly) });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("lacks the read scope");
  });

  test("disabled users' tokens stop working", async () => {
    const eve = t.user({ handle: "eve" });
    expect((await infoRefs("alice/inside.git", { headers: basic(eve) })).status).toBe(200);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(eve.user.id);
    expect((await infoRefs("alice/inside.git", { headers: basic(eve) })).status).toBe(401);
  });

  test("with public repositories turned off, public ones need an account like internal ones", async () => {
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, allowPublicRepos: false });
    try {
      expect((await infoRefs("alice/open.git")).status).toBe(401);
      expect((await infoRefs("alice/open.git", { headers: basic(bob) })).status).toBe(200);
    } finally {
      setInstanceSettings(t.ctx.db, before as InstanceSettings);
    }
    expect((await infoRefs("alice/open.git")).status).toBe(200);
  });

  test("URLs are case-insensitive and work with or without .git", async () => {
    expect((await infoRefs("ALICE/Open.git")).status).toBe(200);
    expect((await infoRefs("alice/open")).status).toBe(200);
    const result = await client.git(["ls-remote", `${server.origin}/Alice/OPEN`]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("refs/heads/main");
  });

  test("fetching later changes, ls-remote and shallow clones work", async () => {
    const work = await clone("alice/open");
    const sha = await t.commit(pub, { branch: "main", files: { "later.txt": "later\n" }, message: "Later" });
    const fetched = await client.git(["pull", "--ff-only"], { cwd: work.path });
    expect(fetched.code).toBe(0);
    expect(await Bun.file(join(work.path, "later.txt")).text()).toBe("later\n");
    const remote = await client.ok(["ls-remote", server.url("alice/open")]);
    expect(remote.stdout).toContain(`${sha}\trefs/heads/main`);
    expect(remote.stdout).toContain(`${sha}\tHEAD`);
    const shallow = await clone("alice/open", undefined, ["--depth", "1"]);
    expect(shallow.code).toBe(0);
    expect((await client.ok(["rev-list", "--count", "HEAD"], { cwd: shallow.path })).stdout.trim()).toBe("1");
  });

  test("merge request and pull request heads are advertised and can be fetched, but a clone does not copy them", async () => {
    const repo = await t.repo({ owner: alice, name: "with-changes", visibility: "public", init: true });
    const sha = await t.commit(repo, { branch: "topic", from: "main", files: { "t.txt": "t\n" } });
    const gitDir = t.ctx.repos.path(repo.id);
    await t.ctx.repos.git.run(["update-ref", "refs/merge-requests/1/head", sha], { gitDir });
    await t.ctx.repos.git.run(["update-ref", "refs/pull/2/head", sha], { gitDir });
    const listed = await client.ok(["ls-remote", server.url("alice/with-changes")]);
    expect(listed.stdout).toContain(`${sha}\trefs/merge-requests/1/head`);
    expect(listed.stdout).toContain(`${sha}\trefs/pull/2/head`);
    const work = await clone("alice/with-changes");
    expect((await client.ok(["for-each-ref", "--format=%(refname)", "refs/remotes"], { cwd: work.path })).stdout).not.toContain("merge-requests");
    const fetched = await client.git(["fetch", "origin", "refs/merge-requests/1/head:refs/heads/mr-1", "refs/pull/2/head:refs/heads/pr-2"], { cwd: work.path });
    expect(fetched.code).toBe(0);
    expect((await client.ok(["rev-parse", "mr-1", "pr-2"], { cwd: work.path })).stdout.trim().split("\n")).toEqual([sha, sha]);
  });

  test("partial clones (filter) are allowed", async () => {
    const filtered = await clone("alice/open", undefined, ["--filter=blob:none", "--no-checkout"]);
    expect(filtered.code).toBe(0);
  });
});

describe("the protocol", () => {
  test("clones and fetches work in protocol versions 0, 1 and 2", async () => {
    for (const version of ["0", "1", "2"]) {
      const result = await clone("alice/secret", alice, [], { "protocol.version": version });
      expect(result.code).toBe(0);
      const listed = await client.git(["ls-remote", server.url("alice/secret")], { as: alice, config: { "protocol.version": version } });
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain("refs/heads/main");
    }
  });

  test("the advertisement: a service line for v0 and v1, none for v2", async () => {
    const v0 = await infoRefs("alice/open.git");
    expect(v0.status).toBe(200);
    expect(v0.headers.get("Content-Type")).toBe("application/x-git-upload-pack-advertisement");
    expect(v0.headers.get("Cache-Control")).toBe("no-cache");
    const text = await v0.text();
    expect(text.startsWith("001e# service=git-upload-pack\n0000")).toBe(true);
    expect(text).toContain("refs/heads/main");
    expect(text).toContain("symref=HEAD:refs/heads/main");

    const v1 = await (await infoRefs("alice/open.git", { headers: { "Git-Protocol": "version=1" } })).text();
    expect(v1.startsWith("001e# service=git-upload-pack\n0000")).toBe(true);
    expect(v1).toContain("version 1");

    const v2 = await (await infoRefs("alice/open.git", { headers: { "Git-Protocol": "version=2" } })).text();
    expect(v2.startsWith("000eversion 2\n")).toBe(true);
    expect(v2).not.toContain("# service=");
    expect(v2).toContain("ls-refs");
    expect(v2).toContain("fetch=");
  });

  test("receive-pack advertisements start with their service line, whatever the client asks", async () => {
    for (const protocol of [undefined, "version=2"]) {
      const res = await infoRefs("alice/open.git", { headers: { ...basic(alice), ...(protocol ? { "Git-Protocol": protocol } : {}) } }, "git-receive-pack");
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/x-git-receive-pack-advertisement");
      const text = await res.text();
      expect(text.startsWith("001f# service=git-receive-pack\n0000")).toBe(true);
      expect(text).toContain("report-status");
    }
  });

  test("an invalid Git-Protocol header is ignored", async () => {
    const res = await infoRefs("alice/open.git", { headers: { "Git-Protocol": "version=2; rm -rf /" } });
    expect(res.status).toBe(200);
    expect((await res.text()).startsWith("001e# service=")).toBe(true);
  });

  test("requestedProtocolVersion", () => {
    expect(requestedProtocolVersion(null)).toBe(0);
    expect(requestedProtocolVersion("version=2")).toBe(2);
    expect(requestedProtocolVersion("version=1")).toBe(1);
    expect(requestedProtocolVersion("version=1:version=2")).toBe(2);
    expect(requestedProtocolVersion("foo=bar")).toBe(0);
    expect(requestedProtocolVersion("version=3")).toBe(0);
  });

  test("only the smart protocol is served", async () => {
    for (const query of ["", "?service=git-foo", "?service=upload-pack"]) {
      const res = await fetch(`${server.origin}/alice/open.git/info/refs${query}`);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("smart HTTP");
    }
    expect((await fetch(`${server.origin}/alice/open.git/HEAD`)).status).not.toBe(200);
    expect((await fetch(`${server.origin}/alice/open.git/objects/info/packs`)).status).not.toBe(200);
  });

  test("wrong methods and content types are refused", async () => {
    expect((await fetch(`${server.origin}/alice/open.git/git-upload-pack`)).status).toBe(405);
    expect((await fetch(`${server.origin}/alice/open.git/info/refs?service=git-upload-pack`, { method: "POST" })).status).toBe(405);
    const wrongType = await fetch(`${server.origin}/alice/open.git/git-upload-pack`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "0000" });
    expect(wrongType.status).toBe(415);
    const wrongEncoding = await fetch(`${server.origin}/alice/open.git/git-upload-pack`, {
      method: "POST",
      headers: { "Content-Type": "application/x-git-upload-pack-request", "Content-Encoding": "br" },
      body: "0000",
    });
    expect(wrongEncoding.status).toBe(415);
  });
});

const pkt = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;

describe("request bodies", () => {
  /** A v0 stateless fetch of one commit, as git sends it (want line with capabilities, flush, done). */
  async function wantRequest(repo: RepoRow, branch = "main") {
    const sha = (await t.head(repo, branch))!;
    return `${pkt(`want ${sha} no-progress ofs-delta\n`)}0000${pkt("done\n")}`;
  }
  const post = (path: string, body: string | Uint8Array, headers: Record<string, string> = {}) =>
    fetch(`${server.origin}/${path}/git-upload-pack`, {
      method: "POST",
      headers: { "Content-Type": "application/x-git-upload-pack-request", ...headers },
      body: typeof body === "string" ? body : new Blob([body as BlobPart]),
    });

  test("a plain request returns a pack", async () => {
    const res = await post("alice/open.git", await wantRequest(pub));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/x-git-upload-pack-result");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 8).toString()).toBe("0008NAK\n");
    expect(body.includes("PACK")).toBe(true);
  });

  test("gzip-compressed request bodies are inflated", async () => {
    const body = gzipSync(Buffer.from(await wantRequest(pub)));
    const res = await post("alice/open.git", body, { "Content-Encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).includes("PACK")).toBe(true);
  });

  test("a body that is not gzip data is a 400", async () => {
    const res = await post("alice/open.git", "this is not gzip", { "Content-Encoding": "gzip" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("gzip");
  });

  test("a request beyond the cap is a 413, however small it is on the wire", async () => {
    const previous = limits.fetchRequestBytes;
    limits.fetchRequestBytes = 512 * 1024;
    try {
      const sha = (await t.head(pub, "main"))!;
      // Valid protocol data that git would keep reading: one want, then tens of thousands of haves.
      const body = `${pkt(`want ${sha} no-progress ofs-delta\n`)}0000${pkt(`have ${sha}\n`).repeat(40_000)}${pkt("done\n")}`;
      const compressed = gzipSync(Buffer.from(body));
      expect(body.length).toBeGreaterThan(limits.fetchRequestBytes);
      expect(compressed.length).toBeLessThan(limits.fetchRequestBytes);
      // Compressed: counted after inflating. Plain: refused from its announced size.
      expect((await post("alice/open.git", compressed, { "Content-Encoding": "gzip" })).status).toBe(413);
      expect((await post("alice/open.git", body)).status).toBe(413);
      limits.fetchRequestBytes = 8 * 1024 * 1024;
      expect((await post("alice/open.git", compressed, { "Content-Encoding": "gzip" })).status).toBe(200);
    } finally {
      limits.fetchRequestBytes = previous;
    }
  });

  test("an empty request (git's probe) is fine, a malformed one fails cleanly", async () => {
    const probe = await post("alice/open.git", "0000");
    expect(probe.status).toBe(200);
    const garbage = await post("alice/open.git", "zzzz not a pkt-line at all");
    expect(garbage.status).toBe(400);
    // The repository is unharmed.
    expect((await clone("alice/open")).code).toBe(0);
  });

  test("authorization is checked for the POST too", async () => {
    expect((await post("alice/secret.git", "0000")).status).toBe(401);
    expect((await post("alice/secret.git", "0000", basic(bob))).status).toBe(404);
    expect((await post("alice/secret.git", "0000", basic(alice))).status).toBe(200);
  });

  test("a large fetch request (hundreds of branches) is sent compressed and served", async () => {
    const repo = await t.repo({ owner: alice, name: "many-branches", visibility: "public", init: true });
    const head = (await t.head(repo, "main"))!;
    const gitDir = t.ctx.repos.path(repo.id);
    const refs = Array.from({ length: 400 }, (_, i) => `${head} refs/heads/topic/branch-number-${i}\n`).join("");
    await t.ctx.repos.git.run(["update-ref", "--stdin"], { gitDir, input: Array.from({ length: 400 }, (_, i) => `create refs/heads/topic/branch-number-${i} ${head}\n`).join("") });
    expect(refs.length).toBeGreaterThan(10_000);
    for (const version of ["0", "2"]) {
      const mirror = await clone("alice/many-branches", undefined, ["--mirror"], { "protocol.version": version });
      expect(mirror.code).toBe(0);
      const listed = await client.ok(["for-each-ref", "--format=%(refname)", "refs/heads/topic"], { cwd: mirror.path });
      expect(listed.stdout.trim().split("\n").length).toBe(400);
    }
  });
});

/** The git processes serving a repository right now. */
async function gitProcesses(repo: RepoRow): Promise<string[]> {
  const out = Bun.spawnSync(["ps", "-eo", "pid=,args="], { stdout: "pipe" }).stdout.toString();
  return out.split("\n").filter((line) => line.includes(`${repo.id}.git`) && /upload-pack|receive-pack/.test(line) && !line.includes("ps -eo"));
}

describe("clients that go away", () => {
  test("a fetch that is abandoned stops its git process", async () => {
    const repo = await t.repo({ owner: alice, name: "big-fetch", visibility: "public", init: true });
    // A few megabytes of incompressible data, so the response is long enough to be abandoned half way.
    const work = join(client.dir, "big-fetch");
    await client.ok(["clone", server.url("alice/big-fetch"), work], { as: alice });
    const data = new Uint8Array(12 * 1024 * 1024);
    for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(i + 65536, data.length)));
    await Bun.write(join(work, "blob.bin"), data);
    await client.ok(["add", "."], { cwd: work });
    await client.ok(["commit", "-m", "big"], { cwd: work });
    await client.ok(["push", "origin", "HEAD:refs/heads/main"], { cwd: work, as: alice });

    const sha = (await t.head(repo, "main"))!;
    const controller = new AbortController();
    const res = await fetch(`${server.origin}/alice/big-fetch.git/git-upload-pack`, {
      method: "POST",
      headers: { "Content-Type": "application/x-git-upload-pack-request" },
      body: `${pkt(`want ${sha} no-progress ofs-delta\n`)}0000${pkt("done\n")}`,
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    // Not reading on lets git's output pipe fill up, so the process is still running when the client goes away.
    await Bun.sleep(300);
    expect((await gitProcesses(repo)).length).toBeGreaterThan(0);
    controller.abort();
    let remaining = await gitProcesses(repo);
    for (let i = 0; i < 100 && remaining.length; i++) {
      await Bun.sleep(50);
      remaining = await gitProcesses(repo);
    }
    expect(remaining).toEqual([]);
  });
});
