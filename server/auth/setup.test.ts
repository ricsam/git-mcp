import { afterEach, describe, expect, test } from "bun:test";
import { hostKeyFingerprints } from "../ssh/host-keys";
import { TEST_BASE_URL, testApp, type TestApp } from "../test-utils";
import { createUser, getUserByHandle } from "../users-core";
import { auditActions, post, readJson, setCookieLine, setCookieValue } from "./testing";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const first = { name: "Ada Admin", email: "Ada@Example.com", password: "correct horse battery" };

describe("config and setup status", () => {
  test("GET /api/setup and /api/config report the first-run state", async () => {
    t = await testApp();
    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: true, claimTokenRequired: false });
    const config = await readJson(await t.request("/api/config"));
    expect(config).toEqual({
      productName: "git-mcp",
      version: t.ctx.config.version,
      baseUrl: "http://127.0.0.1:3999",
      needsSetup: true,
      oidc: null,
      groupCreation: "everyone",
      allowPublicRepos: true,
      defaultBranch: "main",
      // SSH_PORT=0 in tests: the public port defaults to the standard one.
      ssh: { host: "127.0.0.1", port: 22, user: "git", hostKeyFingerprints: hostKeyFingerprints(t.ctx) },
    });
    // The config is public: no credentials needed, and nothing secret in it.
    expect(JSON.stringify(config)).not.toMatch(/secret|token|password/i);
    // The SSH host key fingerprints come from the SSH module: "SHA256:…" followed by the key type.
    expect(config.ssh.hostKeyFingerprints.length).toBeGreaterThan(0);
    for (const fingerprint of config.ssh.hostKeyFingerprints) expect(fingerprint).toStartWith("SHA256:");
    expect(JSON.stringify(config)).not.toContain("PRIVATE KEY");
  });

  test("ssh is null when the SSH server is disabled, and follows the public host, port and user settings", async () => {
    t = await testApp({ SSH_ENABLED: "false" });
    expect((await readJson(await t.request("/api/config"))).ssh).toBeNull();
    await t.cleanup();
    t = await testApp({ SSH_PUBLIC_HOST: "git.example.com", SSH_PUBLIC_PORT: "2222", SSH_USER: "gitea" });
    expect((await readJson(await t.request("/api/config"))).ssh).toEqual({ host: "git.example.com", port: 2222, user: "gitea", hostKeyFingerprints: hostKeyFingerprints(t.ctx) });
  });

  test("the config follows the instance settings and the OIDC state", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const put = await admin.request("/api/admin/settings", { method: "PUT", body: JSON.stringify({ groupCreation: "admins", allowPublicRepos: false, defaultBranch: "trunk" }) });
    expect(put.status).toBe(200);
    const config = await readJson(await t.request("/api/config"));
    expect(config).toMatchObject({ needsSetup: false, groupCreation: "admins", allowPublicRepos: false, defaultBranch: "trunk" });
  });
});

describe("setup", () => {
  test("the first account becomes an administrator, is signed in and gets a namespace", async () => {
    t = await testApp();
    const res = await post(t, "/api/setup", first);
    expect(res.status).toBe(201);
    const me = await readJson(res);
    expect(me.user).toMatchObject({ name: "Ada Admin", email: "ada@example.com", handle: "ada", role: "admin", status: "active", hasPassword: true, mustChangePassword: false });
    expect(me.auth).toEqual({ method: "session", scopes: ["read", "write", "admin"], tokenId: null });
    expect(me.groups).toEqual([]);
    expect(me.pendingInvitations).toBe(0);
    // The handle is the user's namespace.
    expect(t.ctx.db.query("SELECT kind, user_id FROM namespaces WHERE path = 'ada'").get()).toEqual({ kind: "user", user_id: me.user.id });

    const cookie = setCookieLine(res, "gm_session")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("Secure"); // the test BASE_URL is http
    const session = setCookieValue(res, "gm_session")!;
    const mine = await t.request("/api/me", { headers: { Cookie: `gm_session=${session}` } });
    expect(mine.status).toBe(200);

    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: false, claimTokenRequired: false });
    expect(await readJson(await t.request("/api/config"))).toMatchObject({ needsSetup: false });
    expect(auditActions(t)).toEqual(["setup.complete"]);
    // The password is stored as an Argon2id hash, never in the clear.
    const row = t.ctx.db.query("SELECT password_hash FROM users").get() as { password_hash: string };
    expect(row.password_hash).toStartWith("$argon2id$");
    expect(row.password_hash).not.toContain(first.password);
  });

  test("the handle is optional and derived from the email, or given and validated", async () => {
    t = await testApp();
    const res = await post(t, "/api/setup", { ...first, email: "Jane.Doe@example.com", handle: "Jane_D" });
    expect(res.status).toBe(201);
    expect((await readJson(res)).user.handle).toBe("jane_d"); // handles are case-insensitive and stored lowercase
    expect(getUserByHandle(t.ctx.db, "jane_d")).not.toBeNull();
  });

  test("an invalid, reserved or ID-like handle is a validation error", async () => {
    t = await testApp();
    for (const handle of ["a", "has space", "-lead", "trail-", "dou--ble", "x".repeat(40), "admin", "api", "login", "00000000-0000-4000-8000-000000000000", "ünicode"]) {
      const res = await post(t, "/api/setup", { ...first, handle });
      expect(res.status).toBe(400);
      expect((await readJson(res)).error.code).toBe("invalid_request");
    }
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
  });

  test("a handle that is taken is a conflict", async () => {
    t = await testApp();
    // A group already owns the namespace (data restored, or created by tooling): users and groups share them.
    t.group({ name: "Acme", slug: "acme" });
    const res = await post(t, "/api/setup", { ...first, handle: "acme" });
    expect(res.status).toBe(409);
    expect((await readJson(res)).error.code).toBe("conflict");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
    expect((await post(t, "/api/setup", { ...first, handle: "acme-admin" })).status).toBe(201);
  });

  test("a derived handle avoids reserved names and namespaces that are taken", async () => {
    t = await testApp();
    t.group({ name: "Ada", slug: "ada" });
    const res = await post(t, "/api/setup", first); // ada@example.com -> "ada" is a group's namespace
    expect(res.status).toBe(201);
    expect((await readJson(res)).user.handle).toBe("ada-2");
  });

  test("setup works once: afterwards it is a conflict", async () => {
    t = await testApp();
    expect((await post(t, "/api/setup", first)).status).toBe(201);
    const again = await post(t, "/api/setup", { ...first, email: "other@example.com" });
    expect(again.status).toBe(409);
    expect((await readJson(again)).error.code).toBe("conflict");
  });

  test("setup is refused once any user exists, however it was created", async () => {
    t = await testApp();
    createUser(t.ctx.db, { email: "x@example.com", name: "X", role: "user" });
    expect((await post(t, "/api/setup", first)).status).toBe(409);
  });

  test("two concurrent setups create exactly one administrator", async () => {
    t = await testApp();
    const attempts = await Promise.all([1, 2, 3].map((n) => post(t, "/api/setup", { name: `Admin ${n}`, email: `admin${n}@example.com`, password: "correct horse battery" })));
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const users = t.ctx.db.query("SELECT role FROM users").all() as { role: string }[];
    expect(users).toEqual([{ role: "admin" }]);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM namespaces").get()).toEqual({ n: 1 });
  });

  test("two concurrent setups for the same handle still create one account", async () => {
    t = await testApp();
    const attempts = await Promise.all([1, 2].map((n) => post(t, "/api/setup", { name: `Admin ${n}`, email: `admin${n}@example.com`, handle: "boss", password: "correct horse battery" })));
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  test("validates the input", async () => {
    t = await testApp();
    const bad = async (body: unknown) => {
      const res = await post(t, "/api/setup", body);
      expect(res.status).toBe(400);
      expect((await readJson(res)).error.code).toBe("invalid_request");
    };
    await bad({ ...first, password: "short" }); // at least 10 characters
    await bad({ ...first, password: "123456789" });
    await bad({ ...first, email: "not-an-email" });
    await bad({ ...first, name: "   " });
    await bad({ email: first.email, password: first.password });
    await bad({ ...first, unexpected: true });
    await bad({ ...first, role: "user" });
    const garbage = await t.request("/api/setup", { method: "POST", headers: { Origin: TEST_BASE_URL }, body: "not json" });
    expect(garbage.status).toBe(400);
    // A password of exactly ten characters is fine.
    expect((await post(t, "/api/setup", { ...first, password: "1234567890" })).status).toBe(201);
  });

  test("an oversized body is refused before it is parsed", async () => {
    t = await testApp();
    const res = await post(t, "/api/setup", { ...first, name: "x".repeat(200_000) });
    expect(res.status).toBe(413);
  });

  test("setup is a browser request: it needs a same-origin Origin header", async () => {
    t = await testApp();
    const body = JSON.stringify(first);
    expect((await t.request("/api/setup", { method: "POST", body })).status).toBe(403);
    expect((await t.request("/api/setup", { method: "POST", body, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
  });

  test("login before setup says so", async () => {
    t = await testApp();
    const res = await post(t, "/api/auth/login", { login: "ada", password: "correct horse battery" });
    expect(res.status).toBe(503);
    expect((await readJson(res)).error.code).toBe("setup_required");
  });
});

describe("setup with a claim token", () => {
  const token = "claim-me-0123456789";

  test("requires the token when SETUP_TOKEN is set", async () => {
    t = await testApp({ SETUP_TOKEN: token });
    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: true, claimTokenRequired: true });

    for (const body of [first, { ...first, claimToken: "wrong" }, { ...first, claimToken: token + "x" }, { ...first, claimToken: token.slice(1) }]) {
      const res = await post(t, "/api/setup", body);
      expect(res.status).toBe(403);
      expect((await readJson(res)).error.code).toBe("forbidden");
    }
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });

    const ok = await post(t, "/api/setup", { ...first, claimToken: token });
    expect(ok.status).toBe(201);
    expect((await readJson(ok)).user.role).toBe("admin");
    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: false, claimTokenRequired: false });
  });

  test("guessing the token is rate limited", async () => {
    t = await testApp({ SETUP_TOKEN: token });
    for (let i = 0; i < 10; i++) expect((await post(t, "/api/setup", { ...first, claimToken: `guess-${i}` })).status).toBe(403);
    const blocked = await post(t, "/api/setup", { ...first, claimToken: token });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await readJson(blocked)).error.code).toBe("rate_limited");
  });

  test("a second setup is a conflict without asking for the token", async () => {
    t = await testApp({ SETUP_TOKEN: token });
    expect((await post(t, "/api/setup", { ...first, claimToken: token })).status).toBe(201);
    expect((await post(t, "/api/setup", { ...first, email: "b@example.com" })).status).toBe(409);
    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: false, claimTokenRequired: false });
  });
});
