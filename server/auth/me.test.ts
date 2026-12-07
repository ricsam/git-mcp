import { afterEach, describe, expect, test } from "bun:test";
import { now } from "../db";
import { findRepo } from "../repos-core";
import { createUser } from "../users-core";
import { TEST_BASE_URL, testApp, type TestApp } from "../test-utils";
import { createApiToken, verifyApiToken } from "./core";
import { ORIGIN, asSession, asToken, auditActions, readJson } from "./testing";
import { hashPassword } from "./util";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

describe("GET /api/me", () => {
  test("describes the caller, their groups and how they authenticated", async () => {
    t = await testApp();
    const user = t.user({ name: "Mia", email: "mia@example.com", handle: "mia" });
    const group = t.group({ name: "Design", slug: "design", admin: user });
    t.group({ name: "Elsewhere", slug: "elsewhere" });

    const viaToken = await readJson(await asToken(user, "/api/me"));
    expect(viaToken.user).toMatchObject({ id: user.user.id, name: "Mia", handle: "mia", email: "mia@example.com", role: "user", status: "active", hasPassword: false, oidcLinked: false });
    expect(viaToken.groups).toMatchObject([{ id: group.id, slug: "design", myRole: "admin", memberCount: 1, repoCount: 0 }]);
    expect(viaToken.pendingInvitations).toBe(0);
    expect(viaToken.auth.method).toBe("token");
    expect(viaToken.auth.scopes).toEqual(["read", "write", "admin"]);
    const tokenRow = t.ctx.db.query("SELECT id FROM api_tokens WHERE user_id = ?").get(user.user.id) as { id: string };
    expect(viaToken.auth.tokenId).toBe(tokenRow.id);

    const viaSession = await readJson(await asSession(t, user, "/api/me"));
    expect(viaSession.auth).toEqual({ method: "session", scopes: ["read", "write", "admin"], tokenId: null });
  });

  test("every group in Me.groups carries the caller's role, whatever it is", async () => {
    t = await testApp();
    const me = t.user({ handle: "me" });
    const owner = t.user();
    const roles = ["read", "write", "maintain", "admin"] as const;
    for (const role of roles) t.group({ name: `As ${role}`, slug: `as-${role}`, admin: owner, members: [[me, role]] });
    t.group({ name: "Not mine", slug: "not-mine", admin: owner });
    for (const call of [asToken(me, "/api/me"), asSession(t, me, "/api/me")]) {
      const body = await readJson(await call);
      expect(body.groups.map((g: any) => [g.slug, g.myRole]).sort()).toEqual(roles.map((role) => [`as-${role}`, role]).sort());
      for (const group of body.groups) expect(group.myRole).toBeString();
    }
    // The role is read afresh on every request: a change in a membership shows in the very next answer.
    await asToken(owner, `/api/groups/as-read/members/${me.user.id}`, { role: "maintain" }, "PUT");
    expect((await readJson(await asToken(me, "/api/me"))).groups.find((g: any) => g.slug === "as-read").myRole).toBe("maintain");
    await asToken(me, `/api/groups/as-write/members/${me.user.id}`, undefined, "DELETE");
    expect((await readJson(await asToken(me, "/api/me"))).groups.map((g: any) => g.slug)).not.toContain("as-write");
  });

  test("requires a credential, and the read scope for tokens", async () => {
    t = await testApp();
    expect((await t.request("/api/me")).status).toBe(401);
    const writeOnly = t.user({ scopes: ["write"] });
    expect((await asToken(writeOnly, "/api/me")).status).toBe(403);
  });

  test("counts pending, unexpired invitations to repositories", async () => {
    t = await testApp();
    const owner = t.user({ handle: "owner" });
    const guest = t.user({ handle: "guest" });
    const repos = await Promise.all(["one", "two", "three", "four"].map((name) => t.repo({ owner, name, visibility: "private" })));
    const invite = (repoId: string, inviteeId: string, expiresAt: string) =>
      t.ctx.db.query("INSERT INTO repo_invitations (id, repo_id, invitee_id, inviter_id, role, created_at, expires_at) VALUES (?, ?, ?, ?, 'read', ?, ?)").run(crypto.randomUUID(), repoId, inviteeId, owner.user.id, now(), expiresAt);
    const later = new Date(Date.now() + 86_400_000).toISOString();
    invite(repos[0]!.id, guest.user.id, later);
    invite(repos[1]!.id, guest.user.id, later);
    invite(repos[2]!.id, guest.user.id, new Date(Date.now() - 1000).toISOString()); // expired
    invite(repos[3]!.id, owner.user.id, later); // somebody else's
    expect((await readJson(await asToken(guest, "/api/me"))).pendingInvitations).toBe(2);
    expect((await readJson(await asToken(owner, "/api/me"))).pendingInvitations).toBe(1);
  });
});

describe("PATCH /api/me", () => {
  test("renames the user", async () => {
    t = await testApp();
    const user = t.user({ name: "Old Name" });
    const res = await asToken(user, "/api/me", { name: "  New Name  " }, "PATCH");
    expect(res.status).toBe(200);
    expect((await readJson(res)).user.name).toBe("New Name");
    expect((await asToken(user, "/api/me", { name: "" }, "PATCH")).status).toBe(400);
    expect((await asToken(user, "/api/me", { name: "x".repeat(101) }, "PATCH")).status).toBe(400);
    expect((await asToken(user, "/api/me", { name: "bad\u0007name" }, "PATCH")).status).toBe(400);
    expect((await asToken(user, "/api/me", { role: "admin" }, "PATCH")).status).toBe(400); // not changeable here
    expect((await asToken(user, "/api/me", { email: "new@example.com" }, "PATCH")).status).toBe(400);
    expect((await readJson(await asToken(user, "/api/me"))).user.name).toBe("New Name");
    // Nothing to change is fine.
    expect((await asToken(user, "/api/me", {}, "PATCH")).status).toBe(200);
    expect(auditActions(t)).toEqual(["user.update"]);
  });

  test("a token without write cannot rename", async () => {
    t = await testApp();
    const reader = t.user({ scopes: ["read"] });
    expect((await asToken(reader, "/api/me", { name: "Nope" }, "PATCH")).status).toBe(403);
    expect((await asToken(reader, "/api/me", { handle: "nope-nope" }, "PATCH")).status).toBe(403);
  });

  test("a new handle renames the namespace, and the repositories follow it", async () => {
    t = await testApp();
    const user = t.user({ name: "Hal", handle: "hal" });
    const repo = await t.repo({ owner: user, name: "demo", visibility: "public", init: true });
    expect(findRepo(t.ctx.db, "hal", "demo")?.id).toBe(repo.id);
    const res = await asToken(user, "/api/me", { handle: "Hal.9000" }, "PATCH");
    expect(res.status).toBe(200);
    const me = await readJson(res);
    expect(me.user.handle).toBe("hal.9000"); // namespaces are lowercase
    // The user row, the namespace and the repository's owner move together; the repository itself stays.
    expect(t.ctx.db.query("SELECT handle FROM users WHERE id = ?").get(user.user.id)).toEqual({ handle: "hal.9000" });
    expect(t.ctx.db.query("SELECT path, kind FROM namespaces WHERE user_id = ?").get(user.user.id)).toEqual({ path: "hal.9000", kind: "user" });
    expect(t.ctx.db.query("SELECT 1 AS x FROM namespaces WHERE path = 'hal'").get()).toBeNull();
    // Repository URLs are <namespace>/<name>: the new one resolves to the same repository, the old one stops working.
    expect(findRepo(t.ctx.db, "hal.9000", "demo")?.id).toBe(repo.id);
    expect(findRepo(t.ctx.db, "HAL.9000", "Demo.git")?.id).toBe(repo.id);
    expect(findRepo(t.ctx.db, "hal", "demo")).toBeNull();
    const entry = t.ctx.db.query("SELECT action, details FROM audit_log WHERE action = 'user.handle'").get() as { action: string; details: string };
    expect(JSON.parse(entry.details)).toEqual({ from: "hal", to: "hal.9000" });
    // The old handle is free for others, and the user's own handle keeps signing in.
    expect(t.ctx.db.query("SELECT count(*) AS n FROM namespaces WHERE path = 'hal'").get()).toEqual({ n: 0 });
  });

  test("renaming to the current handle (in any case) is a no-op, not a conflict", async () => {
    t = await testApp();
    const user = t.user({ handle: "stay" });
    expect((await asToken(user, "/api/me", { handle: "stay" }, "PATCH")).status).toBe(200);
    expect((await asToken(user, "/api/me", { handle: "STAY" }, "PATCH")).status).toBe(200);
    expect(auditActions(t)).not.toContain("user.handle");
  });

  test("handles that are taken by users or groups are conflicts; invalid ones are rejected", async () => {
    t = await testApp();
    const user = t.user({ handle: "mover" });
    t.user({ handle: "occupied" });
    t.group({ name: "Crew", slug: "crew" });
    for (const taken of ["occupied", "OCCUPIED", "crew"]) {
      const res = await asToken(user, "/api/me", { handle: taken }, "PATCH");
      expect(res.status, taken).toBe(409);
      expect((await readJson(res)).error.code).toBe("conflict");
    }
    for (const bad of ["a", "admin", "api", "settings", "has space", "dou--ble", "-x-", "x".repeat(40), "00000000-0000-4000-8000-000000000000", ""]) {
      expect((await asToken(user, "/api/me", { handle: bad }, "PATCH")).status, bad).toBe(400);
    }
    expect((await readJson(await asToken(user, "/api/me"))).user.handle).toBe("mover");
    // A failed rename does not apply the name change that came with it.
    const res = await asToken(user, "/api/me", { name: "Changed", handle: "occupied" }, "PATCH");
    expect(res.status).toBe(409);
    expect((await readJson(await asToken(user, "/api/me"))).user.name).not.toBe("Changed");
  });

  test("a user can rename to the handle they just freed and others can then take the old one", async () => {
    t = await testApp();
    const a = t.user({ handle: "alpha" });
    const b = t.user({ handle: "beta" });
    expect((await asToken(a, "/api/me", { handle: "alpha-2" }, "PATCH")).status).toBe(200);
    expect((await asToken(b, "/api/me", { handle: "alpha" }, "PATCH")).status).toBe(200);
    expect(t.ctx.db.query("SELECT user_id FROM namespaces WHERE path = 'alpha'").get()).toEqual({ user_id: b.user.id });
    expect(t.ctx.db.query("SELECT user_id FROM namespaces WHERE path = 'alpha-2'").get()).toEqual({ user_id: a.user.id });
  });
});

describe("POST /api/me/password", () => {
  const PASSWORD = "the first passphrase";

  async function withPassword() {
    const user = t.user();
    t.ctx.db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword(PASSWORD), user.user.id);
    return user;
  }

  test("changes the password, keeps this session and signs out the others", async () => {
    t = await testApp();
    const user = await withPassword();
    const here = user.sessionHeaders();
    const other = user.sessionHeaders();
    const res = await t.request("/api/me/password", { method: "POST", headers: here, body: JSON.stringify({ currentPassword: PASSWORD, newPassword: "the second passphrase" }) });
    expect(res.status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: here.Cookie! } })).status).toBe(200);
    expect((await t.request("/api/me", { headers: { Cookie: other.Cookie! } })).status).toBe(401);
    const login = (password: string) => t.request("/api/auth/login", { method: "POST", headers: { Origin: here.Origin! }, body: JSON.stringify({ login: user.user.email, password }) });
    expect((await login(PASSWORD)).status).toBe(401);
    expect((await login("the second passphrase")).status).toBe(200);
    expect(auditActions(t)).toContain("user.password_change");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain("passphrase");
  });

  test("checks the current password and the new one", async () => {
    t = await testApp();
    const user = await withPassword();
    const change = (body: unknown) => asSession(t, user, "/api/me/password", body);
    const wrong = await change({ currentPassword: "not my password", newPassword: "the second passphrase" });
    expect(wrong.status).toBe(403);
    expect((await readJson(wrong)).error.message).toBe("Current password is incorrect");
    expect((await change({ newPassword: "the second passphrase" })).status).toBe(400); // current is required
    expect((await change({ currentPassword: PASSWORD, newPassword: "short" })).status).toBe(400);
    expect((await change({ currentPassword: PASSWORD, newPassword: PASSWORD })).status).toBe(400); // must differ
  });

  test("guessing the current password is rate limited", async () => {
    t = await testApp();
    const user = await withPassword();
    for (let i = 0; i < 5; i++) expect((await asSession(t, user, "/api/me/password", { currentPassword: "guess " + i + " guess", newPassword: "the second passphrase" })).status).toBe(403);
    const blocked = await asSession(t, user, "/api/me/password", { currentPassword: PASSWORD, newPassword: "the second passphrase" });
    expect(blocked.status).toBe(429);
  });

  test("a user without a password (SSO only) can set one without a current password", async () => {
    t = await testApp();
    const user = t.user();
    const res = await asSession(t, user, "/api/me/password", { newPassword: "my very own passphrase" });
    expect(res.status).toBe(204);
    expect((await readJson(await asSession(t, user, "/api/me"))).user.hasPassword).toBe(true);
  });

  test("is only available to a browser session", async () => {
    t = await testApp();
    const user = await withPassword();
    const res = await asToken(user, "/api/me/password", { currentPassword: PASSWORD, newPassword: "the second passphrase" });
    expect(res.status).toBe(403);
    expect((await t.request("/api/me/password", { method: "POST", body: "{}" })).status).toBe(403); // anonymous: no Origin
    expect((await t.request("/api/me/password", { method: "POST", headers: ORIGIN, body: "{}" })).status).toBe(401);
  });
});

describe("personal tokens", () => {
  const create = (user: ReturnType<TestApp["user"]>, body: unknown) => asSession(t, user, "/api/me/tokens", body);

  test("a session creates a token that is shown once and works as a bearer token", async () => {
    t = await testApp();
    const user = t.user();
    const res = await create(user, { name: "laptop", scopes: ["read", "write"], expiresInDays: 30 });
    expect(res.status).toBe(201);
    const body = await readJson(res);
    expect(body.token).toMatch(/^gmp_[A-Za-z0-9_-]{43}$/);
    expect(body.apiToken).toMatchObject({ name: "laptop", scopes: ["read", "write"], source: "manual", clientName: null, lastUsedAt: null });
    expect(body.apiToken.prefix).toBe(body.token.slice(0, 12));
    expect(Date.parse(body.apiToken.expiresAt) - Date.now()).toBeGreaterThan(29 * 86400_000);
    expect(Date.parse(body.apiToken.expiresAt) - Date.now()).toBeLessThanOrEqual(30 * 86400_000);
    // Only the hash is stored.
    const stored = JSON.stringify(t.ctx.db.query("SELECT * FROM api_tokens WHERE id = ?").get(body.apiToken.id));
    expect(stored).not.toContain(body.token);

    const me = await t.request("/api/me", { headers: { Authorization: `Bearer ${body.token}` } });
    expect((await readJson(me)).auth).toEqual({ method: "token", scopes: ["read", "write"], tokenId: body.apiToken.id });
    // The same token is the password for git over HTTPS (HTTP Basic), on API routes too.
    const basic = await t.request("/api/me", { headers: { Authorization: `Basic ${Buffer.from(`anything:${body.token}`).toString("base64")}` } });
    expect(basic.status).toBe(200);

    // The list is a plain array and never repeats the secret.
    const list = await readJson(await asSession(t, user, "/api/me/tokens"));
    expect(Array.isArray(list)).toBe(true);
    expect(JSON.stringify(list)).not.toContain(body.token);
    expect(list.map((x: any) => x.id)).toContain(body.apiToken.id);
    expect(auditActions(t)).toContain("token.create");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain(body.token);
  });

  test("read is always included, the lifetime may be unlimited, and the input is validated", async () => {
    t = await testApp();
    const user = t.user();
    const forever = await readJson(await create(user, { name: "forever", scopes: ["write"], expiresInDays: null }));
    expect(forever.apiToken.scopes).toEqual(["read", "write"]);
    expect(forever.apiToken.expiresAt).toBeNull();
    const bad = async (body: unknown) => expect((await create(user, body)).status).toBe(400);
    await bad({ name: "x", scopes: ["read"], expiresInDays: 366 });
    await bad({ name: "x", scopes: ["read"], expiresInDays: 0 });
    await bad({ name: "x", scopes: ["read"], expiresInDays: 1.5 });
    await bad({ name: "x", scopes: ["read"] }); // the lifetime must be chosen
    await bad({ name: "x", scopes: [], expiresInDays: 7 });
    await bad({ name: "x", scopes: ["root"], expiresInDays: 7 });
    await bad({ name: "", scopes: ["read"], expiresInDays: 7 });
    await bad({ scopes: ["read"], expiresInDays: 7 });
    await bad({ name: "x", scopes: ["read"], expiresInDays: 7, extra: true });
  });

  test("only administrators may create tokens with the admin scope", async () => {
    t = await testApp();
    const user = t.user();
    const admin = t.user({ role: "admin" });
    const forbidden = await create(user, { name: "x", scopes: ["admin"], expiresInDays: 7 });
    expect(forbidden.status).toBe(403);
    const ok = await readJson(await create(admin, { name: "x", scopes: ["admin"], expiresInDays: 7 }));
    expect(ok.apiToken.scopes).toEqual(["read", "admin"]);
    // And such a token really administers.
    const res = await t.request("/api/admin/settings", { headers: { Authorization: `Bearer ${ok.token}` } });
    expect(res.status).toBe(200);
  });

  test("tokens cannot create tokens", async () => {
    t = await testApp();
    const user = t.user();
    const res = await asToken(user, "/api/me/tokens", { name: "x", scopes: ["read"], expiresInDays: 7 });
    expect(res.status).toBe(403);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM api_tokens").get()).toEqual({ n: 1 }); // just the helper's own token
  });

  test("a user can hold at most 100 active tokens", async () => {
    t = await testApp();
    const user = t.user(); // its own helper token is the first active one
    for (let i = 0; i < 99; i++) createApiToken(t.ctx.db, { userId: user.user.id, name: `t${i}`, scopes: ["read"], source: "manual", expiresAt: null });
    const full = await create(user, { name: "one more", scopes: ["read"], expiresInDays: 7 });
    expect(full.status).toBe(409);
    expect((await readJson(full)).error.code).toBe("conflict");
    t.ctx.db.query("UPDATE api_tokens SET revoked_at = ? WHERE name = 't0'").run(new Date().toISOString());
    expect((await create(user, { name: "now it fits", scopes: ["read"], expiresInDays: 7 })).status).toBe(201);
  });

  test("the list shows active tokens of the caller only, to sessions and to tokens with read", async () => {
    t = await testApp();
    const user = t.user({ scopes: ["read"] });
    const other = t.user();
    const mk = (userId: string, name: string, expiresAt: string | null = null) => createApiToken(t.ctx.db, { userId, name, scopes: ["read"], source: "manual", expiresAt });
    mk(user.user.id, "live");
    mk(user.user.id, "expired", new Date(Date.now() - 1000).toISOString());
    const revoked = mk(user.user.id, "revoked");
    t.ctx.db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), revoked.row.id);
    mk(other.user.id, "someone else's");
    const names = (body: any[]) => body.map((x) => x.name).sort();
    expect(names(await readJson(await asToken(user, "/api/me/tokens")))).toEqual(["live", "test"]);
    expect(names(await readJson(await asSession(t, user, "/api/me/tokens")))).toEqual(["live", "test"]);
    // A token without the read scope cannot list.
    const writeOnly = t.user({ scopes: ["write"] });
    expect((await asToken(writeOnly, "/api/me/tokens")).status).toBe(403);
    expect((await t.request("/api/me/tokens")).status).toBe(401);
  });

  test("OAuth tokens (MCP clients) are listed with their client's name", async () => {
    t = await testApp();
    const user = t.user();
    t.ctx.db.query("INSERT INTO oauth_clients (id, name, redirect_uris, metadata, created_at) VALUES ('c1', 'Claude Desktop', '[]', '{}', ?)").run(new Date().toISOString());
    createApiToken(t.ctx.db, { userId: user.user.id, name: "MCP", scopes: ["read"], source: "oauth", oauthClientId: "c1", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const list = await readJson(await asSession(t, user, "/api/me/tokens"));
    expect(list.find((x: any) => x.source === "oauth")).toMatchObject({ clientName: "Claude Desktop", prefix: expect.stringMatching(/^gmo_/) });
  });
});

describe("revoking tokens", () => {
  function tokenOf(user: ReturnType<TestApp["user"]>, scopes: ("read" | "write")[] = ["read", "write"]) {
    return createApiToken(t.ctx.db, { userId: user.user.id, name: "extra", scopes, source: "manual", expiresAt: null });
  }
  const bearer = (token: string, path: string, method = "GET") => t.request(path, { method, headers: { Authorization: `Bearer ${token}` } });

  test("a session revokes any token of the user", async () => {
    t = await testApp();
    const user = t.user();
    const extra = tokenOf(user);
    expect((await bearer(extra.token, "/api/me")).status).toBe(200);
    expect((await asSession(t, user, `/api/me/tokens/${extra.row.id}`, undefined, "DELETE")).status).toBe(204);
    expect((await bearer(extra.token, "/api/me")).status).toBe(401);
    expect(auditActions(t)).toContain("token.revoke");
    // Revoking again is harmless (and not audited twice).
    expect((await asSession(t, user, `/api/me/tokens/${extra.row.id}`, undefined, "DELETE")).status).toBe(204);
    expect(auditActions(t).filter((a) => a === "token.revoke")).toHaveLength(1);
  });

  test("revoking an OAuth token ends the client's whole grant, so its refresh token cannot mint another", async () => {
    t = await testApp();
    const user = t.user();
    const at = now();
    t.ctx.db.query("INSERT INTO oauth_clients (id, name, redirect_uris, metadata, created_at) VALUES ('c1', 'Agent', '[]', '{}', ?)").run(at);
    const grant = (id: string, family: string) =>
      t.ctx.db.query("INSERT INTO oauth_grants (id, family_id, client_id, user_id, refresh_token_hash, scopes, created_at, expires_at) VALUES (?, ?, 'c1', ?, ?, '[\"read\"]', ?, ?)").run(id, family, user.user.id, `h-${id}`, at, new Date(Date.now() + 86_400_000).toISOString());
    grant("g1", "fam");
    grant("g2", "fam"); // a rotated refresh token of the same family
    grant("g3", "other-family");
    const oauth = createApiToken(t.ctx.db, { userId: user.user.id, name: "MCP", scopes: ["read"], source: "oauth", oauthClientId: "c1", oauthGrantId: "g2", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const sibling = createApiToken(t.ctx.db, { userId: user.user.id, name: "MCP", scopes: ["read"], source: "oauth", oauthClientId: "c1", oauthGrantId: "g1", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const elsewhere = createApiToken(t.ctx.db, { userId: user.user.id, name: "MCP", scopes: ["read"], source: "oauth", oauthClientId: "c1", oauthGrantId: "g3", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    expect((await asSession(t, user, `/api/me/tokens/${oauth.row.id}`, undefined, "DELETE")).status).toBe(204);
    expect((await bearer(oauth.token, "/api/me")).status).toBe(401);
    expect((await bearer(sibling.token, "/api/me")).status).toBe(401);
    // Another family is untouched: its token stays valid (OAuth tokens are used at /mcp, so check it directly).
    expect(verifyApiToken(t.ctx.db, elsewhere.token)).not.toBeNull();
    expect(verifyApiToken(t.ctx.db, oauth.token)).toBeNull();
    const live = t.ctx.db.query("SELECT id FROM oauth_grants WHERE revoked_at IS NULL").all();
    expect(live).toEqual([{ id: "g3" }]);
  });

  test("a token may revoke itself with any scope, using Me.auth.tokenId", async () => {
    t = await testApp();
    const user = t.user();
    const readOnly = tokenOf(user, ["read"]);
    const me = await readJson(await bearer(readOnly.token, "/api/me"));
    expect(me.auth.tokenId).toBe(readOnly.row.id);
    expect((await bearer(readOnly.token, `/api/me/tokens/${me.auth.tokenId}`, "DELETE")).status).toBe(204);
    expect((await bearer(readOnly.token, "/api/me")).status).toBe(401);
  });

  test("a token revokes another token of the same user only with the write scope", async () => {
    t = await testApp();
    const user = t.user();
    const victim = tokenOf(user);
    const readOnly = tokenOf(user, ["read"]);
    const writer = tokenOf(user, ["read", "write"]);
    expect((await bearer(readOnly.token, `/api/me/tokens/${victim.row.id}`, "DELETE")).status).toBe(403);
    expect((await bearer(victim.token, "/api/me")).status).toBe(200);
    expect((await bearer(writer.token, `/api/me/tokens/${victim.row.id}`, "DELETE")).status).toBe(204);
    expect((await bearer(victim.token, "/api/me")).status).toBe(401);
  });

  test("other users' tokens do not exist for you", async () => {
    t = await testApp();
    const alice = t.user();
    const bob = t.user();
    const bobsToken = tokenOf(bob);
    expect((await asSession(t, alice, `/api/me/tokens/${bobsToken.row.id}`, undefined, "DELETE")).status).toBe(404);
    expect((await asToken(alice, `/api/me/tokens/${bobsToken.row.id}`, undefined, "DELETE")).status).toBe(404);
    expect((await asSession(t, alice, "/api/me/tokens/not-a-token", undefined, "DELETE")).status).toBe(404);
    expect((await bearer(bobsToken.token, "/api/me")).status).toBe(200);
    expect((await t.request(`/api/me/tokens/${bobsToken.row.id}`, { method: "DELETE", headers: ORIGIN })).status).toBe(401);
  });
});

describe("GET /api/users (the directory)", () => {
  test("finds active and invited users by name, handle or email, as a plain array", async () => {
    t = await testApp();
    const me = t.user({ name: "Searcher" });
    const names = ["Anna Andersson", "Bo Berg", "Cecilia Bergström"];
    for (const name of names) t.user({ name, email: `${name.split(" ")[0]!.toLowerCase()}@corp.example` });
    createUser(t.ctx.db, { email: "invitee@corp.example", name: "Ivan Invited", role: "user", status: "invited" });
    createUser(t.ctx.db, { email: "gone@corp.example", name: "Gone Disabled", role: "user", status: "disabled" });
    const search = async (query: string) => {
      const body = await readJson(await asToken(me, `/api/users${query}`));
      expect(Array.isArray(body)).toBe(true);
      return body.map((u: any) => u.name);
    };

    expect(await search("?q=berg")).toEqual(["Bo Berg", "Cecilia Bergström"]); // substring in both
    expect(await search("?q=anna")).toEqual(["Anna Andersson"]);
    expect(await search("?q=corp.example")).toHaveLength(4); // active + invited, never the disabled one
    expect(await search("?q=invitee")).toEqual(["Ivan Invited"]);
    expect(await search("?q=gone")).toEqual([]);
    expect(await search("?q=%25")).toEqual([]); // a literal percent sign, not a wildcard
    expect(await search("?q=zzz")).toEqual([]);
    expect(await search("?limit=2")).toHaveLength(2);
    expect((await search("")).length).toBeGreaterThanOrEqual(5);
  });

  test("matches handles, lists prefix matches first and exposes only the directory fields", async () => {
    t = await testApp();
    const me = t.user({ name: "Zed" });
    t.user({ name: "Marta Berg", email: "marta@example.com", handle: "marta" });
    t.user({ name: "Bergit Lund", email: "bergit@example.com", handle: "bergit" });
    t.user({ name: "Plain Person", email: "plain@example.com", handle: "the-berg-fan" });
    const res = await readJson(await asToken(me, "/api/users?q=berg"));
    expect(res.map((u: any) => u.name)).toEqual(["Bergit Lund", "Marta Berg", "Plain Person"]);
    expect(Object.keys(res[0]).sort()).toEqual(["email", "handle", "id", "name"]);
    expect(res[0].handle).toBe("bergit");
  });

  test("needs a user, the read scope and a sane limit", async () => {
    t = await testApp();
    const me = t.user();
    expect((await t.request("/api/users")).status).toBe(401);
    expect((await asToken(t.user({ scopes: ["write"] }), "/api/users")).status).toBe(403);
    expect((await asToken(me, "/api/users?limit=51")).status).toBe(400);
    expect((await asToken(me, "/api/users?limit=0")).status).toBe(400);
    expect((await asToken(me, "/api/users?limit=abc")).status).toBe(400);
    expect((await asToken(me, "/api/users?limit=50")).status).toBe(200);
  });
});

describe("CSRF: the Origin rule", () => {
  test("cookie-authenticated mutations need the app's own Origin", async () => {
    t = await testApp();
    const user = t.user();
    const cookie = user.sessionHeaders().Cookie!;
    const patch = (headers: Record<string, string>) => t.request("/api/me", { method: "PATCH", headers: { Cookie: cookie, ...headers }, body: JSON.stringify({ name: "Renamed" }) });
    expect((await patch({})).status).toBe(403); // no Origin
    expect((await patch({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await patch({ Origin: "null" })).status).toBe(403);
    expect((await patch({ Origin: TEST_BASE_URL + ".evil.example" })).status).toBe(403);
    expect((await patch({ Origin: TEST_BASE_URL })).status).toBe(200);
    // Reading needs no Origin.
    expect((await t.request("/api/me", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  test("every mutating auth route is covered: tokens, groups, admin", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const cookie = admin.sessionHeaders().Cookie!;
    const evil = { Cookie: cookie, Origin: "https://evil.example", "Content-Type": "application/json" };
    const attempts: [string, string, unknown][] = [
      ["POST", "/api/me/tokens", { name: "x", scopes: ["read"], expiresInDays: 7 }],
      ["POST", "/api/me/password", { newPassword: "a long enough password" }],
      ["POST", "/api/groups", { name: "Evil" }],
      ["PUT", "/api/admin/settings", { groupCreation: "admins" }],
      ["POST", "/api/admin/users", { name: "Eve", email: "eve@example.com", role: "admin" }],
      ["PUT", "/api/admin/oidc", { enabled: false }],
      ["POST", "/api/auth/logout", undefined],
    ];
    for (const [method, path, body] of attempts) {
      const res = await t.request(path, { method, headers: evil, body: body === undefined ? undefined : JSON.stringify(body) });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(t.ctx.db.query("SELECT count(*) AS n FROM groups").get()).toEqual({ n: 0 });
    // The session survived the forged logout.
    expect((await t.request("/api/me", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  test("anonymous mutations (login) need it as well", async () => {
    t = await testApp();
    createUser(t.ctx.db, { email: "csrf@example.com", name: "Csrf", role: "user", passwordHash: await hashPassword("correct horse battery") });
    const body = JSON.stringify({ login: "csrf@example.com", password: "correct horse battery" });
    expect((await t.request("/api/auth/login", { method: "POST", body })).status).toBe(403);
    expect((await t.request("/api/auth/login", { method: "POST", body, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await t.request("/api/auth/login", { method: "POST", body, headers: ORIGIN })).status).toBe(200);
  });

  test("token requests need no Origin but a foreign one is refused", async () => {
    t = await testApp();
    const user = t.user();
    const patch = (headers: Record<string, string> = {}) => user.request("/api/me", { method: "PATCH", headers, body: JSON.stringify({ name: "Via token" }) });
    expect((await patch()).status).toBe(200);
    expect((await patch({ Origin: TEST_BASE_URL })).status).toBe(200);
    expect((await patch({ Origin: "https://evil.example" })).status).toBe(403);
  });

  test("the OIDC endpoints are navigations, not CSRF targets: they never act on an existing session", async () => {
    t = await testApp();
    const user = t.user();
    const res = await t.request("/api/auth/oidc/login", { headers: { Cookie: user.sessionHeaders().Cookie! } });
    expect(res.status).toBe(302); // OIDC is off here: back to the sign-in page with an error, nothing else happens
    expect(res.headers.get("location")).toContain("error=oidc_failed");
  });
});

describe("bearer tokens", () => {
  test("an invalid Authorization header is 401, never anonymous", async () => {
    t = await testApp();
    for (const header of ["Bearer nope", "Bearer fmp_" + "a".repeat(43), "Bearer gmp_" + "a".repeat(43), "Basic abc", "Bearer"]) {
      const res = await t.request("/api/config", { headers: { Authorization: header } });
      expect(res.status, header).toBe(401);
    }
  });

  test("a token stops working when revoked, expired or its user is disabled", async () => {
    t = await testApp();
    const user = t.user();
    const mk = (expiresAt: string | null) => createApiToken(t.ctx.db, { userId: user.user.id, name: "t", scopes: ["read"], source: "manual", expiresAt });
    const live = mk(null);
    const expired = mk(new Date(Date.now() - 1000).toISOString());
    const revoked = mk(null);
    t.ctx.db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), revoked.row.id);
    const call = (token: string) => t.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });
    expect((await call(live.token)).status).toBe(200);
    expect((await call(expired.token)).status).toBe(401);
    expect((await call(revoked.token)).status).toBe(401);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(user.user.id);
    expect((await call(live.token)).status).toBe(401);
  });

  test("scopes: GET needs read, mutations need write, admin routes need the admin scope", async () => {
    t = await testApp();
    const reader = t.user({ scopes: ["read"] });
    const writer = t.user({ scopes: ["read", "write"] });
    const adminWithoutScope = t.user({ role: "admin", scopes: ["read", "write"] });
    expect((await asToken(reader, "/api/me")).status).toBe(200);
    expect((await asToken(reader, "/api/groups", { name: "Nope" })).status).toBe(403);
    expect((await asToken(writer, "/api/groups", { name: "Fine" })).status).toBe(201);
    expect((await asToken(adminWithoutScope, "/api/admin/settings")).status).toBe(403);
  });
});
