/** The key API: what may be added (types, sizes, duplicates), who may do what, and what is audited. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployKey, SshKey } from "../../shared/types";
import { createApiToken } from "../auth/core";
import { now } from "../db";
import type { RepoRow } from "../repos-core";
import { type TestApp, TEST_BASE_URL, testApp, type TestUser } from "../test-utils";
import { ApiError } from "../http";
import { fingerprintOf, MAX_DEPLOY_KEYS_PER_REPO, MAX_KEYS_PER_USER, parsePublicKey } from "./keys";
import { generateKey, run, type TestKey } from "./testing";

setDefaultTimeout(30_000);

let t: TestApp;
let dir: string;
let alice: TestUser, bob: TestUser, carol: TestUser, root: TestUser;
let repo: RepoRow;
const readable: TestKey[] = [];

/** Anonymous browsers send their own origin; without it the CSRF check answers before the route does. */
const SAME_ORIGIN = { Origin: TEST_BASE_URL };
const post = (user: TestUser | null, path: string, body: unknown) =>
  (user ?? t).request(path, { method: "POST", headers: user ? undefined : SAME_ORIGIN, body: typeof body === "string" ? body : JSON.stringify(body) });
const error = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

/** A key line built from raw wire fields. */
function wire(type: string, ...fields: (Buffer | string)[]): string {
  const strings = [type, ...fields].map((field) => {
    const buffer = typeof field === "string" ? Buffer.from(field, "latin1") : field;
    const length = Buffer.alloc(4);
    length.writeUInt32BE(buffer.length);
    return Buffer.concat([length, buffer]);
  });
  return `${type} ${Buffer.concat(strings).toString("base64")} forged`;
}

async function fresh(kind: "ed25519" | "rsa" | "ecdsa" = "ed25519", options: { bits?: number; comment?: string } = {}): Promise<TestKey> {
  return generateKey(dir, kind, options);
}

beforeAll(async () => {
  t = await testApp();
  dir = await mkdtemp(join(tmpdir(), "git-mcp-keytests-"));
  alice = t.user({ handle: "alice" });
  bob = t.user({ handle: "bob" });
  carol = t.user({ handle: "carol" });
  root = t.user({ handle: "root-admin", role: "admin" });
  repo = await t.repo({ owner: alice, name: "demo", visibility: "private", init: true });
  readable.push(await fresh());
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await t.cleanup();
});

describe("parsePublicKey", () => {
  test("accepts every supported type and computes the fingerprint ssh-keygen shows", async () => {
    const keys = [
      await fresh("ed25519"),
      await fresh("ecdsa", { bits: 256 }),
      await fresh("ecdsa", { bits: 384 }),
      await fresh("ecdsa", { bits: 521 }),
      await fresh("rsa", { bits: 2048 }),
      await fresh("rsa", { bits: 3072 }),
    ];
    const types = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa", "ssh-rsa"];
    for (const [index, key] of keys.entries()) {
      const parsed = parsePublicKey(key.publicKey);
      expect(parsed.type as string).toBe(types[index]!);
      expect(parsed.publicKey).toBe(key.publicKey.split(" ").slice(0, 2).join(" "));
      expect(parsed.comment).toBe(`${key.path.includes("rsa") ? "rsa" : key.path.includes("ecdsa") ? "ecdsa" : "ed25519"}@test`);
      const listed = (await run(["ssh-keygen", "-lf", `${key.path}.pub`])).stdout;
      expect(listed).toContain(parsed.fingerprint);
      expect(parsed.fingerprint).toBe(fingerprintOf(parsed.blob));
    }
    expect(parsePublicKey(keys[4]!.publicKey).bits).toBe(2048);
    expect(parsePublicKey(keys[5]!.publicKey).bits).toBe(3072);
    expect(parsePublicKey(keys[0]!.publicKey).bits).toBeNull();
  });

  test("tolerates surrounding whitespace, a missing comment and CRLF", async () => {
    const [type, data] = readable[0]!.publicKey.split(" ");
    expect(parsePublicKey(`  ${type} ${data}  \n`).comment).toBe("");
    expect(parsePublicKey(`${readable[0]!.publicKey}\r\n`).comment).toBe("ed25519@test");
    expect(parsePublicKey(`${type}   ${data}   my laptop (work)`).comment).toBe("my laptop (work)");
  });

  test("refuses what cannot be a public key to authenticate with", async () => {
    const weak = await fresh("rsa", { bits: 1024 });
    const rsa2048 = await fresh("rsa", { bits: 2048 });
    const good = readable[0]!.publicKey;
    const [type, data] = good.split(" ") as [string, string];
    const privateKey = await Bun.file(readable[0]!.path).text();
    const cases: [string, unknown, RegExp][] = [
      ["a number", 42, /must be a string/],
      ["empty", "   ", /Paste a public key/],
      ["too long", `${type} ${data} ${"x".repeat(9000)}`, /too long/],
      ["a private key", privateKey, /private key/],
      ["several lines", `${good}\n${rsa2048.publicKey}`, /single line/],
      ["no key data", type, /OpenSSH format/],
      ["garbage data", `${type} !!!notbase64!!!`, /OpenSSH format/],
      ["data of another type", `ssh-rsa ${data}`, /does not match its type/],
      ["a short RSA key", weak.publicKey, /at least 2048 bits \(this one has 1024\)/],
      ["a DSA key", "ssh-dss AAAAB3NzaC1kc3MAAAA= x", /DSA keys are not supported/],
      ["a security key", wire("sk-ssh-ed25519@openssh.com", Buffer.alloc(32, 1), "ssh:"), /Security keys/],
      ["a certificate", wire("ssh-ed25519-cert-v01@openssh.com", Buffer.alloc(32, 1)), /certificates are not supported/],
      ["authorized_keys options", `command="echo hi",no-pty ${good}`, /without authorized_keys options/],
      ["from= options", `from="10.0.0.1" ${good}`, /without authorized_keys options/],
      ["an unknown type", `ssh-foo ${data}`, /Unsupported key type "ssh-foo"/],
      ["a PEM public key", "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----", /single line|OpenSSH format/],
      ["an Ed25519 key of the wrong length", wire("ssh-ed25519", Buffer.alloc(31, 7)), /Malformed Ed25519/],
      ["an Ed25519 key with trailing bytes", `ssh-ed25519 ${Buffer.concat([Buffer.from(data, "base64"), Buffer.from([1])]).toString("base64")}`, /Malformed Ed25519/],
      ["an ECDSA key with the wrong curve", wire("ecdsa-sha2-nistp256", "nistp384", Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)])), /Malformed ECDSA/],
      ["an ECDSA key with a compressed point", wire("ecdsa-sha2-nistp256", "nistp256", Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 3)])), /Malformed ECDSA/],
      ["an ECDSA key with a point off the curve", wire("ecdsa-sha2-nistp256", "nistp256", Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)])), /not a valid public key/],
      ["an RSA key with an even exponent", wire("ssh-rsa", Buffer.from([0x01, 0x00, 0x00]), Buffer.concat([Buffer.from([0]), Buffer.alloc(256, 0xff)])), /Malformed RSA/],
      ["an RSA key with a negative modulus", wire("ssh-rsa", Buffer.from([1, 0, 1]), Buffer.alloc(256, 0xff)), /Malformed RSA/],
    ];
    for (const [name, input, message] of cases) {
      try {
        parsePublicKey(input);
        throw new Error(`${name} was accepted`);
      } catch (caught) {
        const text = (caught as Error).message;
        expect(text, name).toMatch(message);
        // a rejected private key is never repeated back
        expect(text).not.toContain("BEGIN");
        expect(text).not.toContain(privateKey.split("\n")[1]!);
      }
    }
  });
});

describe("parsePublicKey on hostile input", () => {
  test("only ever returns a key or an invalid_request error, whatever the bytes", async () => {
    const samples = [await fresh("ed25519"), await fresh("ecdsa", { bits: 256 }), await fresh("rsa", { bits: 2048 })].map((key) => key.publicKey);
    let accepted = 0;
    let rejected = 0;
    const attempt = (input: string) => {
      try {
        const key = parsePublicKey(input);
        accepted++;
        // anything accepted is a real, canonical key
        expect(key.publicKey).toBe(`${key.type} ${key.blob.toString("base64")}`);
        expect(key.fingerprint).toBe(fingerprintOf(key.blob));
      } catch (error) {
        rejected++;
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).code).toBe("invalid_request");
      }
    };
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/= \t\n\u0000\u00e9\u202e'\"`$;";
    let seed = 12345;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let round = 0; round < 1500; round++) {
      const base = samples[random(samples.length)]!;
      const chars = [...base];
      for (let edits = 1 + random(3); edits > 0; edits--) {
        const at = random(chars.length);
        const kind = random(4);
        if (kind === 0) chars[at] = alphabet[random(alphabet.length)]!;
        else if (kind === 1) chars.splice(at, 1);
        else if (kind === 2) chars.splice(at, 0, alphabet[random(alphabet.length)]!);
        else chars.length = at;
      }
      attempt(chars.join(""));
    }
    for (const base of samples) {
      for (let cut = 0; cut <= base.length; cut += 3) attempt(base.slice(0, cut));
      attempt(base.repeat(3));
      attempt(`${base} ${base}`);
    }
    for (const junk of ["\u0000", "ssh-ed25519 ", "ssh-ed25519 =", "ssh-rsa AAAA", `ssh-rsa ${"A".repeat(5000)}`, "ssh-ed25519 " + "/".repeat(200), "x".repeat(10000), "\u202essh-ed25519 AAAA"]) attempt(junk);
    expect(accepted).toBeGreaterThan(0); // the untouched ones
    expect(rejected).toBeGreaterThan(1000);
  });
});

describe("POST /api/me/ssh-keys", () => {
  test("adds a key and describes it", async () => {
    const key = await fresh("ed25519", { comment: "alice@laptop" });
    const res = await post(alice, "/api/me/ssh-keys", { key: `${key.publicKey}\n` });
    expect(res.status).toBe(201);
    const body = (await res.json()) as SshKey;
    expect(body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      title: "alice@laptop",
      type: "ssh-ed25519",
      fingerprint: parsePublicKey(key.publicKey).fingerprint,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      lastUsedAt: null,
    });
    // stored without the comment; nothing else about the key is returned
    const row = t.ctx.db.query("SELECT public_key, user_id FROM ssh_keys WHERE id = ?").get(body.id) as { public_key: string; user_id: string };
    expect(row).toEqual({ public_key: key.publicKey.split(" ").slice(0, 2).join(" "), user_id: alice.user.id });
    expect(Object.keys(body).sort()).toEqual(["createdAt", "fingerprint", "id", "lastUsedAt", "title", "type"]);
  });

  test("the title is the one given, else the comment, else the type", async () => {
    const [type, data] = (await fresh()).publicKey.split(" ") as [string, string];
    const explicit = await post(alice, "/api/me/ssh-keys", { title: "  Work laptop  ", key: `${type} ${data} some comment` });
    expect(((await explicit.json()) as SshKey).title).toBe("Work laptop");
    const [type2, data2] = (await fresh()).publicKey.split(" ") as [string, string];
    const bare = await post(alice, "/api/me/ssh-keys", { key: `${type2} ${data2}` });
    expect(((await bare.json()) as SshKey).title).toBe("ssh-ed25519");
    const [type3, data3] = (await fresh()).publicKey.split(" ") as [string, string];
    const commented = await post(alice, "/api/me/ssh-keys", { key: `${type3} ${data3} line one\tline  two ${"x".repeat(200)}` });
    const title = ((await commented.json()) as SshKey).title;
    expect(title.length).toBe(100);
    expect(title).toStartWith("line one line two x");
  });

  test("validates the request", async () => {
    const key = (await fresh()).publicKey;
    for (const [body, message] of [
      [{ key, title: "" }, /title cannot be empty/],
      [{ key, title: "   " }, /title cannot be empty/],
      [{ key, title: "x".repeat(101) }, /title is too long/],
      [{ key, title: "bad\u0007title" }, /control characters/],
      [{ key, extra: true }, /./],
      [{ title: "no key" }, /./],
      [{ key: 7 }, /./],
      [{ key: "ssh-rsa" }, /OpenSSH format/],
    ] as const) {
      const res = await post(alice, "/api/me/ssh-keys", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const { code, message: text } = await error(res);
      expect(code).toBe("invalid_request");
      expect(text).toMatch(message);
    }
    expect((await post(alice, "/api/me/ssh-keys", "not json")).status).toBe(400);
    expect((await post(alice, "/api/me/ssh-keys", "x".repeat(70_000))).status).toBe(413);
  });

  test("refuses private keys without echoing or storing them", async () => {
    const privateKey = await Bun.file(readable[0]!.path).text();
    const before = (t.ctx.db.query("SELECT count(*) AS n FROM ssh_keys").get() as { n: number }).n;
    const res = await post(alice, "/api/me/ssh-keys", { key: privateKey });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("private key");
    expect(text).not.toContain(privateKey.split("\n")[1]!);
    expect((t.ctx.db.query("SELECT count(*) AS n FROM ssh_keys").get() as { n: number }).n).toBe(before);
    const logged = JSON.stringify(t.ctx.db.query("SELECT * FROM audit_log").all());
    expect(logged).not.toContain(privateKey.split("\n")[1]!);
  });

  test("a key can be registered once: not twice by one person, not by two, not as a deploy key", async () => {
    const key = await fresh();
    expect((await post(alice, "/api/me/ssh-keys", { key: key.publicKey })).status).toBe(201);
    const again = await post(alice, "/api/me/ssh-keys", { key: key.publicKey, title: "again" });
    expect(again.status).toBe(409);
    expect((await error(again)).message).toBe("You have already added this key");
    const other = await post(bob, "/api/me/ssh-keys", { key: key.publicKey });
    expect(other.status).toBe(409);
    expect((await error(other)).message).toContain("already registered");
    // even with another comment or title, it is the same key
    const [type, data] = key.publicKey.split(" ") as [string, string];
    expect((await post(bob, "/api/me/ssh-keys", { key: `${type} ${data} bobs`, title: "mine" })).status).toBe(409);
    // a deploy key cannot reuse it either, and it cannot reuse a deploy key
    expect((await post(alice, `/api/repos/alice/demo/deploy-keys`, { key: key.publicKey })).status).toBe(409);
    const deploy = await fresh();
    expect((await post(alice, `/api/repos/alice/demo/deploy-keys`, { key: deploy.publicKey })).status).toBe(201);
    const reuse = await post(bob, "/api/me/ssh-keys", { key: deploy.publicKey });
    expect(reuse.status).toBe(409);
    expect((await error(reuse)).message).toContain("already registered");
  });

  test("a person can have a limited number of keys", async () => {
    const user = t.user({ handle: "collector" });
    const insert = t.ctx.db.query("INSERT INTO ssh_keys (id, user_id, title, key_type, public_key, fingerprint, created_at) VALUES (?, ?, 'k', 'ssh-ed25519', 'ssh-ed25519 AAAA', ?, ?)");
    for (let i = 0; i < MAX_KEYS_PER_USER; i++) insert.run(crypto.randomUUID(), user.user.id, `SHA256:filler-${i}`, now());
    const res = await post(user, "/api/me/ssh-keys", { key: (await fresh()).publicKey });
    expect(res.status).toBe(409);
    expect((await error(res)).message).toContain(`at most ${MAX_KEYS_PER_USER}`);
  });

  test("needs a signed-in caller with the write scope; MCP (OAuth) tokens may not add keys", async () => {
    const key = (await fresh()).publicKey;
    expect((await post(null, "/api/me/ssh-keys", { key })).status).toBe(401);
    const readOnly = t.user({ scopes: ["read"] });
    expect((await post(readOnly, "/api/me/ssh-keys", { key })).status).toBe(403);
    // the web app: a session, with the same-origin check
    const session = t.user();
    expect((await t.request("/api/me/ssh-keys", { method: "POST", headers: session.sessionHeaders(), body: JSON.stringify({ key }) })).status).toBe(201);
    const noOrigin = t.user();
    const cookieOnly = { Cookie: noOrigin.sessionHeaders().Cookie! };
    expect((await t.request("/api/me/ssh-keys", { method: "POST", headers: cookieOnly, body: JSON.stringify({ key: (await fresh()).publicKey }) })).status).toBe(403);
    // an app connected through OAuth
    const agent = t.user();
    const { token } = createApiToken(t.ctx.db, { userId: agent.user.id, name: "mcp", scopes: ["read", "write"], source: "oauth", expiresAt: new Date(Date.now() + 3600_000).toISOString(), oauthClientId: "client-1" });
    const viaOauth = await t.request("/api/me/ssh-keys", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ key: (await fresh()).publicKey }) });
    expect(viaOauth.status).toBe(403);
    expect((await error(viaOauth)).message).toContain("MCP");
    // OAuth tokens only work at /mcp (server/auth/core.ts), so they cannot even list keys through the REST API.
    expect((await t.request("/api/me/ssh-keys", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(403);
    const asDeployKey = await t.request("/api/repos/alice/demo/deploy-keys", { method: "POST", headers: { Authorization: `Bearer ${createApiToken(t.ctx.db, { userId: alice.user.id, name: "mcp", scopes: ["read", "write"], source: "oauth", expiresAt: null, oauthClientId: "client-2" }).token}` }, body: JSON.stringify({ key: (await fresh()).publicKey }) });
    expect(asDeployKey.status).toBe(403);
  });

  test("is audited without the key itself", async () => {
    const user = t.user({ handle: "audited" });
    const key = await fresh();
    const added = (await (await post(user, "/api/me/ssh-keys", { key: key.publicKey, title: "Laptop" })).json()) as SshKey;
    expect((await user.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(204);
    const rows = t.ctx.db.query("SELECT action, actor_id, target_type, target_id, details FROM audit_log WHERE actor_id = ? ORDER BY id").all(user.user.id) as { action: string; actor_id: string; target_type: string; target_id: string; details: string }[];
    expect(rows.map((row) => row.action)).toEqual(["ssh_key.add", "ssh_key.remove"]);
    for (const row of rows) {
      expect(row.target_type).toBe("ssh_key");
      expect(row.target_id).toBe(added.id);
      expect(JSON.parse(row.details)).toMatchObject({ title: "Laptop", keyType: "ssh-ed25519", fingerprint: added.fingerprint, via: "token" });
      expect(row.details).not.toContain(key.publicKey.split(" ")[1]!);
    }
  });
});

describe("GET and DELETE /api/me/ssh-keys", () => {
  test("lists only the caller's keys, newest first", async () => {
    const user = t.user({ handle: "lister" });
    const ids: string[] = [];
    for (const [index, label] of ["first", "second", "third"].entries()) {
      const res = await post(user, "/api/me/ssh-keys", { key: (await fresh()).publicKey, title: label });
      const body = (await res.json()) as SshKey;
      t.ctx.db.query("UPDATE ssh_keys SET created_at = ? WHERE id = ?").run(`2026-01-0${index + 1}T00:00:00.000Z`, body.id);
      ids.push(body.id);
    }
    const list = (await (await user.request("/api/me/ssh-keys")).json()) as SshKey[];
    expect(list.map((key) => key.title)).toEqual(["third", "second", "first"]);
    expect(list.map((key) => key.id)).toEqual([...ids].reverse());
    const others = (await (await bob.request("/api/me/ssh-keys")).json()) as SshKey[];
    expect(others.some((key) => ids.includes(key.id))).toBe(false);
    expect((await t.request("/api/me/ssh-keys")).status).toBe(401);
    expect((await t.user({ scopes: ["write"] }).request("/api/me/ssh-keys")).status).toBe(403);
  });

  test("only the owner removes a key", async () => {
    const key = (await fresh()).publicKey;
    const added = (await (await post(carol, "/api/me/ssh-keys", { key })).json()) as SshKey;
    expect((await bob.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await root.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await t.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE", headers: SAME_ORIGIN })).status).toBe(401);
    expect((await t.user({ scopes: ["read"] }).request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await carol.request("/api/me/ssh-keys/not-an-id", { method: "DELETE" })).status).toBe(404);
    expect((await carol.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await carol.request(`/api/me/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(404);
    // the key can be added again once it is gone
    expect((await post(bob, "/api/me/ssh-keys", { key })).status).toBe(201);
  });
});

describe("deploy keys", () => {
  const path = "/api/repos/alice/demo/deploy-keys";

  test("a repository administrator adds, lists and removes them", async () => {
    await t.repo({ owner: alice, name: "ci-demo", visibility: "private" });
    const path = "/api/repos/alice/ci-demo/deploy-keys";
    const key = await fresh("ed25519", { comment: "ci@runner" });
    const res = await post(alice, path, { key: key.publicKey });
    expect(res.status).toBe(201);
    const created = (await res.json()) as DeployKey;
    expect(created).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      title: "ci@runner",
      type: "ssh-ed25519",
      fingerprint: parsePublicKey(key.publicKey).fingerprint,
      createdAt: expect.any(String),
      lastUsedAt: null,
      readOnly: true,
      createdBy: { id: alice.user.id, name: alice.user.name, handle: "alice" },
    });
    const writable = (await (await post(alice, path, { key: (await fresh()).publicKey, title: "Deployer", readOnly: false })).json()) as DeployKey;
    expect(writable).toMatchObject({ title: "Deployer", readOnly: false });
    const list = (await (await alice.request(path)).json()) as DeployKey[];
    expect(list.map((item) => item.id).sort()).toEqual([created.id, writable.id].sort());
    expect(list.find((item) => item.id === created.id)!.createdBy).toMatchObject({ handle: "alice" });
    expect((await alice.request(`${path}/${created.id}`, { method: "DELETE" })).status).toBe(204);
    expect(((await (await alice.request(path)).json()) as DeployKey[]).map((item) => item.id)).toEqual([writable.id]);
    expect((await alice.request(`${path}/${created.id}`, { method: "DELETE" })).status).toBe(404);
    const rows = t.ctx.db.query("SELECT action, details FROM audit_log WHERE target_id IN (?, ?) ORDER BY id").all(created.id, writable.id) as { action: string; details: string }[];
    expect(rows.map((row) => row.action)).toEqual(["deploy_key.add", "deploy_key.add", "deploy_key.remove"]);
    expect(JSON.parse(rows[1]!.details)).toMatchObject({ repo: "alice/ci-demo", readOnly: false, fingerprint: writable.fingerprint });
  });

  test("the roles below admin cannot see or change them; repositories nobody may see do not exist", async () => {
    const secret = await t.repo({ owner: alice, name: "hidden", visibility: "private" });
    const key = (await fresh()).publicKey;
    const other = await post(alice, `${path}`, { key: (await fresh()).publicKey });
    const id = ((await other.json()) as DeployKey).id;
    for (const role of ["read", "write", "maintain"] as const) {
      const member = t.user({ handle: `member-${role}` });
      t.collaborator(repo, member, role);
      expect((await member.request(path)).status).toBe(403);
      expect((await post(member, path, { key })).status).toBe(403);
      expect((await member.request(`${path}/${id}`, { method: "DELETE" })).status).toBe(403);
    }
    const admin = t.user({ handle: "member-admin" });
    t.collaborator(repo, admin, "admin");
    expect((await admin.request(path)).status).toBe(200);
    // a stranger sees nothing of a private repository, not even that it exists
    for (const [method, url] of [["GET", path], ["POST", path], ["DELETE", `${path}/${id}`]] as const) {
      const res = await bob.request(url, { method, body: method === "POST" ? JSON.stringify({ key }) : undefined });
      expect(res.status, `${method} ${url}`).toBe(404);
      expect((await error(res)).message).toBe("Repository not found");
    }
    expect((await bob.request("/api/repos/alice/does-not-exist/deploy-keys")).status).toBe(404);
    expect((await bob.request(`/api/repos/alice/hidden/deploy-keys`)).status).toBe(404);
    expect(secret.visibility).toBe("private");
    // anonymous callers cannot tell a private repository from a missing one either
    for (const url of [path, "/api/repos/alice/does-not-exist/deploy-keys"]) expect((await t.request(url)).status).toBe(404);
    // public and internal repositories are readable, but their keys are for administrators
    for (const visibility of ["public", "internal"] as const) {
      await t.repo({ owner: alice, name: `v-${visibility}`, visibility });
      expect((await bob.request(`/api/repos/alice/v-${visibility}/deploy-keys`)).status).toBe(403);
    }
  });

  test("instance and group administrators manage them too; the repository name ignores case and .git", async () => {
    expect((await root.request("/api/repos/Alice/DEMO.git/deploy-keys")).status).toBe(200);
    const team = t.group({ name: "Ops", slug: "ops", admin: carol, members: [[bob, "write"]] });
    await t.repo({ owner: team, name: "infra", visibility: "private", createdBy: carol });
    expect((await post(carol, "/api/repos/ops/infra/deploy-keys", { key: (await fresh()).publicKey })).status).toBe(201);
    expect((await post(bob, "/api/repos/ops/infra/deploy-keys", { key: (await fresh()).publicKey })).status).toBe(403);
  });

  test("a key of another repository is not found, even for a repository you administer", async () => {
    const mine = await t.repo({ owner: alice, name: "second", visibility: "private" });
    const added = (await (await post(alice, `/api/repos/alice/second/deploy-keys`, { key: (await fresh()).publicKey })).json()) as DeployKey;
    expect((await alice.request(`${path}/${added.id}`, { method: "DELETE" })).status).toBe(404);
    expect(t.ctx.db.query("SELECT 1 FROM deploy_keys WHERE id = ?").get(added.id)).not.toBeNull();
    expect((await alice.request(`/api/repos/alice/second/deploy-keys/${added.id}`, { method: "DELETE" })).status).toBe(204);
    expect(mine.id).not.toBe(repo.id);
  });

  test("archived repositories keep their keys (and lose them on request), but get no new ones", async () => {
    const frozen = await t.repo({ owner: alice, name: "frozen", visibility: "private" });
    const added = (await (await post(alice, `/api/repos/alice/frozen/deploy-keys`, { key: (await fresh()).publicKey })).json()) as DeployKey;
    t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), frozen.id);
    const res = await post(alice, `/api/repos/alice/frozen/deploy-keys`, { key: (await fresh()).publicKey });
    expect(res.status).toBe(403);
    expect((await error(res)).message).toContain("archived");
    expect((await alice.request(`/api/repos/alice/frozen/deploy-keys`)).status).toBe(200);
    expect((await alice.request(`/api/repos/alice/frozen/deploy-keys/${added.id}`, { method: "DELETE" })).status).toBe(204);
  });

  test("a repository can have a limited number of deploy keys", async () => {
    const crowded = await t.repo({ owner: alice, name: "crowded", visibility: "private" });
    const insert = t.ctx.db.query("INSERT INTO deploy_keys (id, repo_id, title, key_type, public_key, fingerprint, read_only, created_at) VALUES (?, ?, 'k', 'ssh-ed25519', 'ssh-ed25519 AAAA', ?, 1, ?)");
    for (let i = 0; i < MAX_DEPLOY_KEYS_PER_REPO; i++) insert.run(crypto.randomUUID(), crowded.id, `SHA256:deploy-filler-${i}`, now());
    const res = await post(alice, `/api/repos/alice/crowded/deploy-keys`, { key: (await fresh()).publicKey });
    expect(res.status).toBe(409);
    expect((await error(res)).message).toContain(`at most ${MAX_DEPLOY_KEYS_PER_REPO}`);
  });

  test("the same key cannot be a deploy key of two repositories", async () => {
    const key = (await fresh()).publicKey;
    await t.repo({ owner: alice, name: "twin-a", visibility: "private" });
    await t.repo({ owner: alice, name: "twin-b", visibility: "private" });
    expect((await post(alice, "/api/repos/alice/twin-a/deploy-keys", { key })).status).toBe(201);
    const same = await post(alice, "/api/repos/alice/twin-a/deploy-keys", { key });
    expect((await error(same)).message).toBe("This key is already a deploy key of this repository");
    const other = await post(alice, "/api/repos/alice/twin-b/deploy-keys", { key });
    expect(other.status).toBe(409);
    expect((await error(other)).message).toContain("already registered");
  });

  test("deleting a repository removes its deploy keys; deleting a user removes their keys", async () => {
    const doomed = await t.repo({ owner: alice, name: "doomed", visibility: "private" });
    await post(alice, "/api/repos/alice/doomed/deploy-keys", { key: (await fresh()).publicKey });
    t.ctx.db.query("DELETE FROM repositories WHERE id = ?").run(doomed.id);
    expect(t.ctx.db.query("SELECT 1 FROM deploy_keys WHERE repo_id = ?").get(doomed.id)).toBeNull();
    const leaver = t.user({ handle: "leaver" });
    await post(leaver, "/api/me/ssh-keys", { key: (await fresh()).publicKey });
    t.ctx.db.query("DELETE FROM users WHERE id = ?").run(leaver.user.id);
    expect(t.ctx.db.query("SELECT 1 FROM ssh_keys WHERE user_id = ?").get(leaver.user.id)).toBeNull();
  });
});

describe("administrators", () => {
  test("list and remove anyone's keys, audited as an administrator's doing", async () => {
    const user = t.user({ handle: "managed" });
    const added = (await (await post(user, "/api/me/ssh-keys", { key: (await fresh()).publicKey, title: "Old laptop" })).json()) as SshKey;
    const list = await root.request(`/api/admin/users/${user.user.id}/ssh-keys`);
    expect(list.status).toBe(200);
    expect(((await list.json()) as SshKey[]).map((key) => key.id)).toEqual([added.id]);
    expect((await root.request(`/api/admin/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(204);
    expect(((await (await root.request(`/api/admin/users/${user.user.id}/ssh-keys`)).json()) as SshKey[]).length).toBe(0);
    const audit = t.ctx.db.query("SELECT actor_id, details FROM audit_log WHERE action = 'ssh_key.remove' AND target_id = ?").get(added.id) as { actor_id: string; details: string };
    expect(audit.actor_id).toBe(root.user.id);
    expect(JSON.parse(audit.details)).toMatchObject({ byAdmin: true, ownerId: user.user.id, title: "Old laptop" });
  });

  test("are the only ones who may", async () => {
    const user = t.user();
    const added = (await (await post(user, "/api/me/ssh-keys", { key: (await fresh()).publicKey })).json()) as SshKey;
    expect((await bob.request(`/api/admin/users/${user.user.id}/ssh-keys`)).status).toBe(403);
    expect((await bob.request(`/api/admin/ssh-keys/${added.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await t.request(`/api/admin/users/${user.user.id}/ssh-keys`)).status).toBe(401);
    const noAdminScope = t.user({ role: "admin", scopes: ["read", "write"] });
    expect((await noAdminScope.request(`/api/admin/users/${user.user.id}/ssh-keys`)).status).toBe(403);
    expect((await root.request(`/api/admin/users/${crypto.randomUUID()}/ssh-keys`)).status).toBe(404);
    expect((await root.request(`/api/admin/ssh-keys/${crypto.randomUUID()}`, { method: "DELETE" })).status).toBe(404);
    expect(t.ctx.db.query("SELECT 1 FROM ssh_keys WHERE id = ?").get(added.id)).not.toBeNull();
  });
});

describe("deploy keys answer anonymous callers like every repository route", () => {
  test("missing and private repositories are the same 404; public ones ask to sign in", async () => {
    const owner = t.user({ handle: "dk-parity" });
    await t.repo({ owner, name: "secret", visibility: "private" });
    await t.repo({ owner, name: "open", visibility: "public" });
    for (const [method, suffix] of [["GET", ""], ["POST", ""], ["DELETE", "/00000000-0000-4000-8000-000000000000"]] as const) {
      // A same-origin browser request (the Origin check refuses anonymous mutations without one before any route).
      const call = (repo: string) => t.request(`/api/repos/dk-parity/${repo}/deploy-keys${suffix}`, { method, headers: { Origin: TEST_BASE_URL }, ...(method === "POST" ? { body: JSON.stringify({ key: "x" }) } : {}) });
      const missing = await call("no-such-repo");
      const hidden = await call("secret");
      expect([method, missing.status, hidden.status]).toEqual([method, 404, 404]);
      expect(await hidden.text()).toBe(await missing.text());
      expect([method, (await call("open")).status]).toEqual([method, 401]);
    }
  });
});
