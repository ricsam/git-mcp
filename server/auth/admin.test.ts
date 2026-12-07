import { afterEach, describe, expect, test } from "bun:test";
import { now } from "../db";
import { DEFAULT_SETTINGS } from "../settings-core";
import { createUser } from "../users-core";
import { TEST_BASE_URL, testApp, type TestApp, type TestUser } from "../test-utils";
import { createApiToken, verifyApiToken } from "./core";
import { asSession, asToken, auditActions, post, readJson } from "./testing";
import { hashPassword } from "./util";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const adminApi = (admin: TestUser, path: string, body?: unknown, method?: string) => asToken(admin, path, body, method);
const login = (name: string, password: string) => post(t, "/api/auth/login", { login: name, password });

describe("admin access", () => {
  test("every admin route needs an administrator, with the admin scope for tokens", async () => {
    t = await testApp();
    const user = t.user();
    const target = t.user();
    const noScope = t.user({ role: "admin", scopes: ["read", "write"] });
    const readOnlyAdmin = t.user({ role: "admin", scopes: ["read", "admin"] });
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/users", { name: "x", email: "x@example.com", role: "user" }],
      ["PATCH", `/api/admin/users/${target.user.id}`, { name: "y" }],
      ["POST", `/api/admin/users/${target.user.id}/password`, { password: "a long enough password" }],
      ["POST", `/api/admin/users/${target.user.id}/sign-out`],
      ["GET", "/api/admin/settings"],
      ["PUT", "/api/admin/settings", { groupCreation: "admins" }],
      ["GET", "/api/admin/audit"],
      ["GET", "/api/admin/oidc"],
      ["PUT", "/api/admin/oidc", { enabled: false }],
      ["POST", "/api/admin/oidc/test", {}],
    ];
    for (const [method, path, body] of routes) {
      for (const who of [user, noScope]) {
        const res = await who.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        expect(res.status, `${method} ${path} as ${who.user.role}`).toBe(403);
      }
      const anonymous = await t.request(path, { method, headers: { Origin: TEST_BASE_URL }, body: body === undefined ? undefined : JSON.stringify(body) });
      expect(anonymous.status, `${method} ${path} anonymous`).toBe(401);
    }
    // Mutations additionally need the write scope.
    expect((await asToken(readOnlyAdmin, "/api/admin/settings")).status).toBe(200);
    expect((await asToken(readOnlyAdmin, "/api/admin/settings", { groupCreation: "admins" }, "PUT")).status).toBe(403);
    expect((await asToken(readOnlyAdmin, "/api/admin/users", { name: "x", email: "x@example.com", role: "user" })).status).toBe(403);
  });

  test("administrators using a browser session have every power", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    expect((await asSession(t, admin, "/api/admin/settings")).status).toBe(200);
    expect((await asSession(t, admin, "/api/admin/settings", { groupCreation: "admins" }, "PUT")).status).toBe(200);
  });
});

describe("creating users", () => {
  test("with a password: an active account that must change it at first sign-in", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const res = await adminApi(admin, "/api/admin/users", { name: "Pat", email: "Pat@Example.com", role: "user", password: "temporary passphrase" });
    expect(res.status).toBe(201);
    const created = await readJson(res);
    expect(created).toMatchObject({ name: "Pat", email: "pat@example.com", handle: "pat", role: "user", status: "active", hasPassword: true, mustChangePassword: true, oidcLinked: false });
    expect(JSON.stringify(created)).not.toContain("temporary passphrase");
    // The new user has a namespace.
    expect(t.ctx.db.query("SELECT kind, user_id FROM namespaces WHERE path = 'pat'").get()).toEqual({ kind: "user", user_id: created.id });
    const signedIn = await login("pat@example.com", "temporary passphrase");
    expect(signedIn.status).toBe(200);
    expect((await readJson(signedIn)).user.mustChangePassword).toBe(true);
    expect(auditActions(t)).toContain("user.create");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain("temporary passphrase");
  });

  test("the administrator may choose that no change is needed, and may create administrators", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const res = await readJson(await adminApi(admin, "/api/admin/users", { name: "Sam", email: "sam@example.com", role: "admin", password: "a long enough password", mustChangePassword: false }));
    expect(res).toMatchObject({ role: "admin", status: "active", mustChangePassword: false });
  });

  test("without a password the user is invited and can only sign in through OIDC", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const invited = await readJson(await adminApi(admin, "/api/admin/users", { name: "Ivy", email: "ivy@example.com", role: "user" }));
    expect(invited).toMatchObject({ status: "invited", hasPassword: false, oidcLinked: false, mustChangePassword: false });
    expect((await login("ivy@example.com", "whatever password")).status).toBe(401);
    expect((await login(invited.handle, "whatever password")).status).toBe(401);
    // Invited users show up in the directory so that they can be added to groups and repositories ahead of time.
    expect(await readJson(await asToken(admin, "/api/users?q=ivy"))).toHaveLength(1);
  });

  test("the handle is chosen by the administrator or derived from the email", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    t.group({ name: "Jo", slug: "jo" });
    const chosen = await readJson(await adminApi(admin, "/api/admin/users", { name: "Chosen", email: "c@example.com", handle: "Chosen_One", role: "user" }));
    expect(chosen.handle).toBe("chosen_one");
    const derived = await readJson(await adminApi(admin, "/api/admin/users", { name: "Jo", email: "jo@example.com", role: "user" }));
    expect(derived.handle).toBe("jo-2"); // "jo" is a group's namespace
    const dup = await readJson(await adminApi(admin, "/api/admin/users", { name: "Jo Two", email: "jo@other.example", role: "user" }));
    expect(dup.handle).toBe("jo-3");
  });

  test("a handle that is taken is a conflict (also against groups); an invalid one is rejected", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", handle: "boss" });
    t.group({ name: "Crew", slug: "crew" });
    for (const handle of ["boss", "BOSS", "crew"]) {
      const res = await adminApi(admin, "/api/admin/users", { name: "X", email: `${handle}@example.com`, handle, role: "user" });
      expect(res.status, handle).toBe(409);
      expect((await readJson(res)).error.code).toBe("conflict");
    }
    for (const handle of ["a", "admin", "x y", "-bad-", "00000000-0000-4000-8000-000000000000"]) {
      expect((await adminApi(admin, "/api/admin/users", { name: "X", email: "x@example.com", handle, role: "user" })).status, handle).toBe(400);
    }
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 1 });
  });

  test("rejects contradictory or incomplete requests", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const bad = async (body: unknown, status = 400) => expect((await adminApi(admin, "/api/admin/users", body)).status).toBe(status);
    await bad({ name: "A", email: "a@example.com", role: "user", status: "invited", password: "a long enough password" }); // invited users have no password
    await bad({ name: "A", email: "a@example.com", role: "user", status: "active" }); // active needs a way to sign in
    await bad({ name: "A", email: "a@example.com", role: "user", password: "short" });
    await bad({ name: "A", email: "nope", role: "user" });
    await bad({ name: "A", email: "a@example.com", role: "owner" });
    await bad({ name: "A", email: "a@example.com" });
    await bad({ email: "a@example.com", role: "user" });
    await bad({ name: "A", email: "a@example.com", role: "user", status: "disabled" });
    await bad({ name: "A", email: "a@example.com", role: "user", extra: 1 });
  });

  test("an email can only be used once, whatever its case", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", email: "taken@example.com" });
    const res = await adminApi(admin, "/api/admin/users", { name: "Dup", email: "TAKEN@example.com", role: "user" });
    expect(res.status).toBe(409);
    expect((await readJson(res)).error.code).toBe("conflict");
    const concurrent = await Promise.all([1, 2].map(() => adminApi(admin, "/api/admin/users", { name: "Race", email: "race@example.com", role: "user" })));
    expect(concurrent.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});

describe("listing users", () => {
  test("pages through users by name, with search and a status filter", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", name: "Admin A" });
    const names = ["Åsa", "bob", "Carl", "dana", "Erik", "Fay"];
    names.forEach((name, i) => t.user({ name, email: `u${i}@example.com`, handle: `user-${i}` }));
    createUser(t.ctx.db, { email: "off@example.com", name: "Zed Off", role: "user", status: "disabled" });
    createUser(t.ctx.db, { email: "wait@example.com", name: "Yan Wait", role: "user", status: "invited" });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: any = await readJson(await adminApi(admin, `/api/admin/users?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`));
      expect(page.items.length).toBeLessThanOrEqual(3);
      seen.push(...page.items.map((u: any) => u.name));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9); // no duplicates, nothing skipped
    expect(seen.map((n) => n.toLowerCase())).toEqual([...seen.map((n) => n.toLowerCase())].sort());

    expect((await readJson(await adminApi(admin, "/api/admin/users?status=disabled"))).items.map((u: any) => u.name)).toEqual(["Zed Off"]);
    expect((await readJson(await adminApi(admin, "/api/admin/users?status=invited"))).items.map((u: any) => u.name)).toEqual(["Yan Wait"]);
    expect((await readJson(await adminApi(admin, "/api/admin/users?q=carl"))).items.map((u: any) => u.name)).toEqual(["Carl"]);
    expect((await readJson(await adminApi(admin, "/api/admin/users?q=u3@"))).items.map((u: any) => u.name)).toEqual(["dana"]);
    expect((await readJson(await adminApi(admin, "/api/admin/users?q=user-4"))).items.map((u: any) => u.name)).toEqual(["Erik"]); // by handle
    const full = (await readJson(await adminApi(admin, "/api/admin/users?q=carl"))).items[0];
    expect(Object.keys(full).sort()).toEqual(["createdAt", "email", "handle", "hasPassword", "id", "lastLoginAt", "mustChangePassword", "name", "oidcLinked", "role", "status"]);
    expect((await adminApi(admin, "/api/admin/users?cursor=garbage")).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/users?status=banned")).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/users?limit=500")).status).toBe(400);
  });
});

describe("changing users", () => {
  test("renames, changes the role and audits each change", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user({ name: "Before" });
    const res = await adminApi(admin, `/api/admin/users/${user.user.id}`, { name: "After", role: "admin" }, "PATCH");
    expect(res.status).toBe(200);
    expect(await readJson(res)).toMatchObject({ id: user.user.id, name: "After", role: "admin" });
    expect(auditActions(t)).toEqual(expect.arrayContaining(["user.update", "user.role"]));
    const demoted = await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { role: "user" }, "PATCH"));
    expect(demoted.role).toBe("user");
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, {}, "PATCH")).status).toBe(200);
    expect((await adminApi(admin, "/api/admin/users/not-a-user", { name: "x" }, "PATCH")).status).toBe(404);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { role: "root" }, "PATCH")).status).toBe(400);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "invited" }, "PATCH")).status).toBe(400);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { email: "new@example.com" }, "PATCH")).status).toBe(400); // not changeable
  });

  test("renames the handle (the namespace) of a user, and checks it like any namespace", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user({ handle: "before" });
    t.user({ handle: "occupied" });
    t.group({ name: "Crew", slug: "crew" });
    const repo = await t.repo({ owner: user, name: "kept", visibility: "internal" });
    const res = await adminApi(admin, `/api/admin/users/${user.user.id}`, { handle: "After" }, "PATCH");
    expect(res.status).toBe(200);
    expect((await readJson(res)).handle).toBe("after");
    expect(t.ctx.db.query("SELECT path FROM namespaces WHERE user_id = ?").get(user.user.id)).toEqual({ path: "after" });
    expect(t.ctx.db.query("SELECT r.id FROM repositories r JOIN namespaces n ON n.id = r.namespace_id WHERE n.path = 'after'").get()).toEqual({ id: repo.id });
    const entry = t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'user.handle'").get() as { details: string };
    expect(JSON.parse(entry.details)).toEqual({ from: "before", to: "after" });
    // The user signs in with the new handle only.
    t.ctx.db.query("UPDATE users SET password_hash = ?, status = 'active' WHERE id = ?").run(await hashPassword("a long enough password"), user.user.id);
    expect((await login("after", "a long enough password")).status).toBe(200);
    expect((await login("before", "a long enough password")).status).toBe(401);

    for (const taken of ["occupied", "crew", "Admin"]) {
      const bad = await adminApi(admin, `/api/admin/users/${user.user.id}`, { handle: taken }, "PATCH");
      expect([400, 409], taken).toContain(bad.status);
    }
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { handle: "occupied" }, "PATCH")).status).toBe(409);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { handle: "crew" }, "PATCH")).status).toBe(409);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { handle: "x" }, "PATCH")).status).toBe(400);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { handle: "after" }, "PATCH")).status).toBe(200); // unchanged
  });

  test("disabling ends sessions and makes tokens unusable; enabling restores access", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    const session = user.sessionHeaders();
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(200);
    expect((await user.request("/api/me")).status).toBe(200);

    const disabled = await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "disabled" }, "PATCH"));
    expect(disabled.status).toBe("disabled");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(user.user.id)).toEqual({ n: 0 });
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(401);
    expect((await user.request("/api/me")).status).toBe(401);
    expect(auditActions(t)).toContain("user.status");

    const enabled = await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "active" }, "PATCH"));
    // The helper's user has no password and no OIDC identity, so it has no way to sign in: it goes back to being an invitation.
    expect(enabled.status).toBe("invited");
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(user.user.id);
    t.ctx.db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword("a long enough password"), user.user.id);
    expect((await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "active" }, "PATCH"))).status).toBe("active");
    expect((await user.request("/api/me")).status).toBe(200); // the personal token works again
  });

  test("disabling revokes what MCP clients hold: OAuth access tokens and refresh grants", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    const at = now();
    t.ctx.db.query("INSERT INTO oauth_clients (id, name, redirect_uris, metadata, created_at) VALUES ('c1', 'Agent', '[]', '{}', ?)").run(at);
    t.ctx.db
      .query("INSERT INTO oauth_grants (id, family_id, client_id, user_id, refresh_token_hash, scopes, created_at, expires_at) VALUES ('g1', 'f1', 'c1', ?, 'rh', '[\"read\"]', ?, ?)")
      .run(user.user.id, at, new Date(Date.now() + 86_400_000).toISOString());
    const oauth = createApiToken(t.ctx.db, { userId: user.user.id, name: "MCP", scopes: ["read"], source: "oauth", oauthClientId: "c1", oauthGrantId: "g1", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(verifyApiToken(t.ctx.db, oauth.token)).not.toBeNull(); // valid (at /mcp) until the user is disabled
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "disabled" }, "PATCH")).status).toBe(200);
    expect(t.ctx.db.query("SELECT revoked_at FROM oauth_grants WHERE id = 'g1'").get()).toEqual({ revoked_at: expect.any(String) });
    expect(t.ctx.db.query("SELECT revoked_at FROM api_tokens WHERE id = ?").get(oauth.row.id)).toEqual({ revoked_at: expect.any(String) });
    // Enabling the user again does not bring the MCP client's access back; they authorize it again.
    t.ctx.db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword("a long enough password"), user.user.id);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "active" }, "PATCH")).status).toBe(200);
    expect((await t.request("/api/me", { headers: { Authorization: `Bearer ${oauth.token}` } })).status).toBe(401);
  });

  test("administrators cannot disable themselves", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    t.user({ role: "admin" }); // another administrator exists, so this is about self-protection
    const res = await adminApi(admin, `/api/admin/users/${admin.user.id}`, { status: "disabled" }, "PATCH");
    expect(res.status).toBe(409);
    expect((await readJson(res)).error.message).toContain("own account");
    expect((await admin.request("/api/me")).status).toBe(200);
  });

  test("the last active administrator cannot be demoted or disabled", async () => {
    t = await testApp();
    const only = t.user({ role: "admin" });
    const other = t.user({ role: "admin" });
    const disabledAdmin = createUser(t.ctx.db, { email: "dormant@example.com", name: "Dormant", role: "admin", status: "disabled" });
    expect((await adminApi(only, `/api/admin/users/${other.user.id}`, { role: "user" }, "PATCH")).status).toBe(200); // `only` remains
    // Now `only` is the sole active administrator: even another route to remove them is closed.
    const demoteSelf = await adminApi(only, `/api/admin/users/${only.user.id}`, { role: "user" }, "PATCH");
    expect(demoteSelf.status).toBe(409);
    expect((await readJson(demoteSelf)).error.code).toBe("conflict");
    expect((await adminApi(only, `/api/admin/users/${only.user.id}`, { status: "disabled" }, "PATCH")).status).toBe(409);
    // A disabled administrator does not count as one.
    expect((await adminApi(only, `/api/admin/users/${disabledAdmin.id}`, { role: "user" }, "PATCH")).status).toBe(200);
    // With a second active administrator, demotion is fine.
    expect((await adminApi(only, `/api/admin/users/${other.user.id}`, { role: "admin" }, "PATCH")).status).toBe(200);
    expect((await adminApi(only, `/api/admin/users/${only.user.id}`, { role: "user" }, "PATCH")).status).toBe(200);
    // And the remaining one is protected from being disabled by the others' perspective too.
    expect((await adminApi(other, `/api/admin/users/${other.user.id}`, { status: "disabled" }, "PATCH")).status).toBe(409);
  });

  test("an administrator can disable another administrator while a third remains", async () => {
    t = await testApp();
    const a = t.user({ role: "admin" });
    const b = t.user({ role: "admin" });
    expect((await adminApi(a, `/api/admin/users/${b.user.id}`, { status: "disabled" }, "PATCH")).status).toBe(200);
    expect((await adminApi(a, `/api/admin/users/${b.user.id}`, { role: "user" }, "PATCH")).status).toBe(200);
  });
});

describe("resetting passwords and ending sessions", () => {
  test("resets the password, signs the user out everywhere and asks for a change", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user({ email: "reset@example.com" });
    const session = user.sessionHeaders();
    const res = await adminApi(admin, `/api/admin/users/${user.user.id}/password`, { password: "freshly reset passphrase" });
    expect(res.status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(401);
    const signedIn = await login("reset@example.com", "freshly reset passphrase");
    expect(signedIn.status).toBe(200);
    expect((await readJson(signedIn)).user.mustChangePassword).toBe(true);
    expect(auditActions(t)).toContain("user.password_reset");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain("freshly reset passphrase");
    // The administrator can say that no change is needed.
    const keep = await adminApi(admin, `/api/admin/users/${user.user.id}/password`, { password: "another reset passphrase", mustChangePassword: false });
    expect(keep.status).toBe(204);
    expect((await readJson(await login("reset@example.com", "another reset passphrase"))).user.mustChangePassword).toBe(false);
  });

  test("validates, and 404s for unknown users", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}/password`, { password: "short" })).status).toBe(400);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}/password`, {})).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/users/nobody/password", { password: "a long enough password" })).status).toBe(404);
    expect((await adminApi(admin, "/api/admin/users/nobody/sign-out", {})).status).toBe(404);
  });

  test("an invitation that gets a password becomes a regular account", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const invited = await readJson(await adminApi(admin, "/api/admin/users", { name: "Ivy", email: "ivy@example.com", role: "user" }));
    expect(invited.status).toBe("invited");
    await adminApi(admin, `/api/admin/users/${invited.id}/password`, { password: "an invited passphrase", mustChangePassword: false });
    expect((await login("ivy@example.com", "an invited passphrase")).status).toBe(200);
  });

  test("an administrator keeps their own session when changing their own password here", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const here = admin.sessionHeaders();
    const other = admin.sessionHeaders();
    const res = await t.request(`/api/admin/users/${admin.user.id}/password`, { method: "POST", headers: here, body: JSON.stringify({ password: "my new admin passphrase" }) });
    expect(res.status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: here.Cookie! } })).status).toBe(200);
    expect((await t.request("/api/me", { headers: { Cookie: other.Cookie! } })).status).toBe(401);
    expect((await readJson(await t.request("/api/me", { headers: { Cookie: here.Cookie! } }))).user.mustChangePassword).toBe(false);
  });

  test("sign-out ends a user's sessions everywhere but leaves their tokens", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    const a = user.sessionHeaders();
    const b = user.sessionHeaders();
    const res = await adminApi(admin, `/api/admin/users/${user.user.id}/sign-out`, {});
    expect(res.status).toBe(204);
    for (const s of [a, b]) expect((await t.request("/api/me", { headers: { Cookie: s.Cookie! } })).status).toBe(401);
    expect((await user.request("/api/me")).status).toBe(200);
    expect(auditActions(t)).toContain("user.sessions_revoked");
    // An administrator may sign themselves out everywhere, too, including this very session.
    const mine = admin.sessionHeaders();
    expect((await t.request(`/api/admin/users/${admin.user.id}/sign-out`, { method: "POST", headers: mine })).status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: mine.Cookie! } })).status).toBe(401);
  });
});

describe("instance settings", () => {
  test("defaults, update, partial update", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const defaults = await readJson(await adminApi(admin, "/api/admin/settings"));
    expect(defaults).toEqual(DEFAULT_SETTINGS);
    expect(defaults).toEqual({ groupCreation: "everyone", allowPublicRepos: true, personalRepoCreation: "everyone", defaultBranch: "main", maxPushBytes: 2 * 1024 ** 3, invitationExpiryDays: 7 });
    const full = { groupCreation: "admins", allowPublicRepos: false, personalRepoCreation: "admins", defaultBranch: "trunk", maxPushBytes: 5 * 1024 * 1024, invitationExpiryDays: 30 };
    const saved = await readJson(await adminApi(admin, "/api/admin/settings", full, "PUT"));
    expect(saved).toEqual(full);
    expect(await readJson(await adminApi(admin, "/api/admin/settings"))).toEqual(full);
    // Unspecified settings keep their values.
    const partial = await readJson(await adminApi(admin, "/api/admin/settings", { invitationExpiryDays: 14, maxPushBytes: null }, "PUT"));
    expect(partial).toEqual({ ...full, invitationExpiryDays: 14, maxPushBytes: null });
    // The public config follows.
    expect(await readJson(await t.request("/api/config"))).toMatchObject({ groupCreation: "admins", allowPublicRepos: false });
    const entries = (await readJson(await adminApi(admin, "/api/admin/audit?action=settings.update"))).items;
    expect(entries).toHaveLength(2);
    expect(entries[0].details.changes).toEqual({ maxPushBytes: { from: 5 * 1024 * 1024, to: null }, invitationExpiryDays: { from: 30, to: 14 } });
  });

  test("a PUT that changes nothing is not audited", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const current = await readJson(await adminApi(admin, "/api/admin/settings"));
    expect((await adminApi(admin, "/api/admin/settings", current, "PUT")).status).toBe(200);
    expect(auditActions(t)).not.toContain("settings.update");
  });

  test("the access engine sees the settings at once", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const stranger = t.user();
    const repo = await t.repo({ owner, name: "open", visibility: "public" });
    const { repoAccess } = await import("../access");
    const anonymous = { kind: "anonymous" } as const;
    expect(repoAccess(t.ctx.db, anonymous, repo).level).toBe("read");
    await adminApi(admin, "/api/admin/settings", { allowPublicRepos: false }, "PUT");
    expect(repoAccess(t.ctx.db, anonymous, repo).level).toBeNull();
    expect(repoAccess(t.ctx.db, { kind: "user", user: stranger.user }, repo).level).toBe("read"); // acts as internal
    await adminApi(admin, "/api/admin/settings", { allowPublicRepos: true }, "PUT");
    expect(repoAccess(t.ctx.db, anonymous, repo).level).toBe("read");
  });

  test("the default branch must be a valid branch name", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const ok = async (name: string, expected = name) => expect((await readJson(await adminApi(admin, "/api/admin/settings", { defaultBranch: name }, "PUT"))).defaultBranch).toBe(expected);
    await ok("main");
    await ok("develop");
    await ok("release/2024");
    await ok("  trimmed  ", "trimmed");
    for (const name of ["", "   ", "-lead", "has space", "a..b", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "back\\slash", "HEAD", "@", "end.", "end.lock", ".hidden", "a//b", "/lead", "trail/", "refs/heads/x", "x".repeat(251), "tab\tchar", "a@{b"]) {
      const res = await adminApi(admin, "/api/admin/settings", { defaultBranch: name }, "PUT");
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
    expect((await readJson(await adminApi(admin, "/api/admin/settings"))).defaultBranch).toBe("trimmed");
  });

  test("the push size limit is at least 1 MiB, or null for unlimited", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const put = (value: unknown) => adminApi(admin, "/api/admin/settings", { maxPushBytes: value }, "PUT");
    expect((await put(1024 * 1024)).status).toBe(200);
    expect((await put(1024 * 1024 - 1)).status).toBe(400);
    expect((await put(0)).status).toBe(400);
    expect((await put(-1)).status).toBe(400);
    expect((await put(2 * 1024 * 1024 + 0.5)).status).toBe(400); // whole bytes only
    expect((await put("10MB")).status).toBe(400);
    expect((await put(1e300)).status).toBe(400);
    expect((await put(null)).status).toBe(200);
    expect((await readJson(await adminApi(admin, "/api/admin/settings"))).maxPushBytes).toBeNull();
    expect((await put(10 * 1024 ** 3)).status).toBe(200);
  });

  test("invitations stay valid for 1 to 90 days", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const put = (value: unknown) => adminApi(admin, "/api/admin/settings", { invitationExpiryDays: value }, "PUT");
    for (const ok of [1, 7, 90]) expect((await put(ok)).status, String(ok)).toBe(200);
    for (const bad of [0, -1, 91, 1.5, "7", null, 1e9]) expect((await put(bad)).status, String(bad)).toBe(400);
  });

  test("validates every field", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const bad = async (body: unknown) => {
      const res = await adminApi(admin, "/api/admin/settings", body, "PUT");
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await readJson(res)).error.code).toBe("invalid_request");
    };
    await bad({ groupCreation: "nobody" });
    await bad({ groupCreation: null });
    await bad({ allowPublicRepos: "yes" });
    await bad({ allowPublicRepos: 1 });
    await bad({ personalRepoCreation: "members" });
    await bad({ defaultBranch: 5 });
    await bad({ maxPushBytes: undefined, invitationExpiryDays: "many" });
    await bad({ unknownSetting: true });
    await bad({ allowPublicSharing: true }); // another product's setting
    // Nothing was saved by the rejected requests.
    expect(await readJson(await adminApi(admin, "/api/admin/settings"))).toEqual(DEFAULT_SETTINGS);
    expect((await t.request("/api/admin/settings", { method: "PUT", headers: { ...admin.headers, "Content-Type": "application/json" }, body: "not json" })).status).toBe(400);
  });

  test("personalRepoCreation and groupCreation take effect for who may create what", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    const { canCreateIn } = await import("../access");
    const { namespaceOfUser } = await import("../namespaces-core");
    const principalOf = (u: TestUser) => ({ kind: "user", user: u.user }) as const;
    expect(canCreateIn(t.ctx.db, principalOf(user), namespaceOfUser(t.ctx.db, user.user.id))).toBe(true);
    await adminApi(admin, "/api/admin/settings", { personalRepoCreation: "admins" }, "PUT");
    expect(canCreateIn(t.ctx.db, principalOf(user), namespaceOfUser(t.ctx.db, user.user.id))).toBe(false);
    expect(canCreateIn(t.ctx.db, principalOf(admin), namespaceOfUser(t.ctx.db, user.user.id))).toBe(true);
  });
});

describe("audit log", () => {
  test("lists entries newest first with actors, pages and filters", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", name: "Aud Admin" });
    for (let i = 0; i < 5; i++) await adminApi(admin, "/api/admin/users", { name: `U${i}`, email: `u${i}@example.com`, role: "user" });
    await adminApi(admin, "/api/admin/settings", { invitationExpiryDays: 5 }, "PUT");

    const all = await readJson(await adminApi(admin, "/api/admin/audit?limit=100"));
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((e: any) => e.action)).toEqual(["settings.update", "user.create", "user.create", "user.create", "user.create", "user.create"]);
    const ids = all.items.map((e: any) => e.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(all.items[0]).toMatchObject({ actor: { id: admin.user.id, name: "Aud Admin", handle: admin.user.handle }, targetType: "settings", targetId: "instance", ip: "127.0.0.1" });
    expect(all.items[0].actor.email).toBeUndefined();
    expect(all.items[0].details.changes.invitationExpiryDays).toEqual({ from: 7, to: 5 });
    expect(Date.parse(all.items[0].at)).toBeGreaterThan(Date.now() - 60_000);

    // Paging.
    const first = await readJson(await adminApi(admin, "/api/admin/audit?limit=4"));
    expect(first.items).toHaveLength(4);
    expect(first.nextCursor).toBeString();
    const second = await readJson(await adminApi(admin, `/api/admin/audit?limit=4&cursor=${first.nextCursor}`));
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((e: any) => e.id)).toEqual(ids);

    // Filters: a prefix matches everything below it, a full action only itself.
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=user"))).items).toHaveLength(5);
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=user.create"))).items).toHaveLength(5);
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=user.role"))).items).toHaveLength(0);
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=sett"))).items).toHaveLength(0); // not a dotted prefix
    expect((await adminApi(admin, "/api/admin/audit?cursor=abc")).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/audit?limit=0")).status).toBe(400);
  });

  test("filters by actor", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const other = t.user({ role: "admin" });
    await adminApi(admin, "/api/admin/users", { name: "One", email: "one@example.com", role: "user" });
    await adminApi(other, "/api/admin/users", { name: "Two", email: "two@example.com", role: "user" });
    await adminApi(other, "/api/admin/users", { name: "Three", email: "three@example.com", role: "user" });
    const mine = (await readJson(await adminApi(admin, `/api/admin/audit?actorId=${admin.user.id}`))).items;
    expect(mine).toHaveLength(1);
    expect(mine[0].actor.id).toBe(admin.user.id);
    expect((await readJson(await adminApi(admin, `/api/admin/audit?actorId=${other.user.id}&action=user.create`))).items).toHaveLength(2);
    expect((await readJson(await adminApi(admin, "/api/admin/audit?actorId=nobody"))).items).toHaveLength(0);
  });

  test("covers sign-ins, token changes, group and membership changes and never holds secrets", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", email: "root@example.com" });
    const member = t.user();
    const created = await readJson(await asSession(t, admin, "/api/me/tokens", { name: "ci", scopes: ["read"], expiresInDays: 7 }));
    await asSession(t, admin, `/api/me/tokens/${created.apiToken.id}`, undefined, "DELETE");
    const group = await readJson(await adminApi(admin, "/api/groups", { name: "Audit Crew" }));
    await adminApi(admin, `/api/groups/${group.id}/members/${member.user.id}`, { role: "write" }, "PUT");
    await adminApi(admin, `/api/groups/${group.id}/members/${member.user.id}`, { role: "read" }, "PUT");
    await adminApi(admin, `/api/groups/${group.id}`, { name: "Audit Crew 2" }, "PATCH");
    await adminApi(admin, `/api/groups/${group.id}/members/${member.user.id}`, undefined, "DELETE");
    await adminApi(admin, `/api/groups/${group.id}`, { confirm: group.slug }, "DELETE");
    expect(auditActions(t)).toEqual(["token.create", "token.revoke", "group.create", "group.member.add", "group.member.update", "group.update", "group.member.remove", "group.delete"]);
    const dump = JSON.stringify(t.ctx.db.query("SELECT * FROM audit_log").all());
    expect(dump).not.toContain(created.token);
    expect(dump).not.toMatch(/password|secret/i);
  });

  test("records user changes with the old and new values", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user({ name: "Before", handle: "before-h" });
    await adminApi(admin, `/api/admin/users/${user.user.id}`, { name: "After", handle: "after-h", role: "admin" }, "PATCH");
    await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "disabled" }, "PATCH");
    const entries = (await readJson(await adminApi(admin, "/api/admin/audit?limit=100"))).items.reverse();
    const by = (action: string) => entries.find((e: any) => e.action === action);
    expect(by("user.update").details).toEqual({ name: { from: "Before", to: "After" } });
    expect(by("user.handle").details).toEqual({ from: "before-h", to: "after-h" });
    expect(by("user.role").details).toEqual({ from: "user", to: "admin" });
    expect(by("user.status").details).toEqual({ from: "active", to: "disabled" });
    for (const entry of entries) expect(entry).toMatchObject({ targetType: "user", targetId: user.user.id, actor: { id: admin.user.id } });
  });
});
