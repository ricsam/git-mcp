import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { TEST_BASE_URL, testApp, type TestApp, type TestUser } from "../test-utils";
import { getSetting, setSetting } from "../settings-core";
import { createUser } from "../users-core";
import { loadOidc } from "./oidc-settings";
import { openSecret } from "./oidc-settings";
import { safeReturnTo } from "./oidc-routes";
import { TestIdp, type IdpIdentity } from "./test-idp";
import { asToken, auditActions, post, readJson, setCookieLine, setCookieValue } from "./testing";
import { hashPassword } from "./util";

let idp: TestIdp;
let t: TestApp;
let admin: TestUser;

beforeAll(() => {
  idp = new TestIdp();
});
afterAll(() => idp.stop());
beforeEach(async () => {
  idp.reset();
  t = await testApp();
  admin = t.user({ name: "Root", email: "root@corp.example", role: "admin" });
});
afterEach(async () => {
  await t?.cleanup();
});

const CALLBACK = `${TEST_BASE_URL}/api/auth/oidc/callback`;

function settings(overrides: Record<string, unknown> = {}, provider: TestIdp = idp) {
  return {
    enabled: true,
    displayName: "Corp SSO",
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    scopes: "openid email profile",
    allowSignup: true,
    allowedDomains: [] as string[],
    groupsClaim: "",
    adminGroups: [] as string[],
    ...overrides,
  };
}

async function configure(overrides: Record<string, unknown> = {}, provider: TestIdp = idp) {
  const res = await asToken(admin, "/api/admin/oidc", settings(overrides, provider), "PUT");
  expect(res.status).toBe(200);
  return readJson(res);
}

interface Attempt {
  start: Response;
  /** The callback's response (absent when the sign-in could not even be started). */
  res?: Response;
  /** Where the browser was sent after the callback (or after a failed start). */
  location: string;
  session: string | null;
  error: string | null;
  flowCookie: string | null;
}

/**
 * Runs the whole browser flow without a browser: start, the provider's authorize endpoint, then the callback with
 * the flow cookie the start set. `tamper` may change the callback URL or the cookie on the way.
 */
async function signIn(
  identity: IdpIdentity | null,
  options: { returnTo?: string; tamper?: (callback: URL, cookie: string) => { callback?: URL; cookie?: string | null } } = {},
): Promise<Attempt> {
  idp.identity = identity;
  const query = options.returnTo === undefined ? "" : `?returnTo=${encodeURIComponent(options.returnTo)}`;
  const start = await t.request(`/api/auth/oidc/login${query}`);
  expect(start.status).toBe(302);
  const target = start.headers.get("location")!;
  const flowCookie = setCookieValue(start, "gm_oidc");
  if (!target.startsWith(idp.origin)) return { start, location: target, session: null, error: new URL(target).searchParams.get("error"), flowCookie };
  const authorized = await fetch(target, { redirect: "manual" });
  expect(authorized.status).toBe(302);
  let callback = new URL(authorized.headers.get("location")!);
  let cookie: string | null = flowCookie;
  if (options.tamper) {
    const changed = options.tamper(callback, flowCookie!);
    callback = changed.callback ?? callback;
    cookie = changed.cookie === undefined ? cookie : changed.cookie;
  }
  const res = await t.request(callback.pathname + callback.search, { headers: cookie ? { Cookie: `gm_oidc=${cookie}` } : {} });
  expect(res.status).toBe(302);
  const location = res.headers.get("location")!;
  return { start, res, location, session: setCookieValue(res, "gm_session"), error: new URL(location).searchParams.get("error"), flowCookie };
}

let personCounter = 0;
/** A new person with a verified email of their own (a repeated email would, rightly, be refused). */
const identity = (over: Partial<IdpIdentity> = {}): IdpIdentity => {
  const n = ++personCounter;
  return { sub: `sub-${n}`, email: `person${n}@corp.example`, email_verified: true, name: `Person ${n}`, ...over };
};
const users = () => t.ctx.db.query("SELECT * FROM users").all() as any[];
const identities = () => t.ctx.db.query("SELECT * FROM oidc_identities").all() as any[];
const meOf = async (session: string) => readJson(await t.request("/api/me", { headers: { Cookie: `gm_session=${session}` } }));

describe("configuring OIDC (administrators)", () => {
  test("starts disabled, with the callback URL to register at the provider", async () => {
    const res = await asToken(admin, "/api/admin/oidc");
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({
      enabled: false,
      displayName: "SSO",
      issuer: "",
      clientId: "",
      hasClientSecret: false,
      scopes: "openid email profile",
      allowSignup: false,
      allowedDomains: [],
      groupsClaim: "",
      adminGroups: [],
      callbackUrl: CALLBACK,
    });
  });

  test("saves settings and never returns or stores the client secret in the clear", async () => {
    const saved = await configure({ allowedDomains: ["@Corp.Example", "corp.example", "partner.org"], scopes: "openid  email profile email", groupsClaim: "groups", adminGroups: ["a", "b", "a"] });
    expect(saved).toMatchObject({
      enabled: true,
      displayName: "Corp SSO",
      issuer: idp.issuer,
      clientId: idp.clientId,
      hasClientSecret: true,
      scopes: "openid email profile", // trimmed and de-duplicated
      allowedDomains: ["corp.example", "partner.org"],
      adminGroups: ["a", "b"],
      callbackUrl: CALLBACK,
    });
    expect(JSON.stringify(saved)).not.toContain(idp.clientSecret);
    const again = await asToken(admin, "/api/admin/oidc");
    expect(await again.text()).not.toContain(idp.clientSecret);

    const raw = (t.ctx.db.query("SELECT value FROM settings WHERE key = 'oidc'").get() as { value: string }).value;
    expect(raw).not.toContain(idp.clientSecret);
    const stored = getSetting<{ clientSecretSealed: string }>(t.ctx.db, "oidc")!;
    expect(openSecret(t.ctx.config.encryptionKey, stored.clientSecretSealed)).toBe(idp.clientSecret);
    // Sealed with the instance key only.
    expect(() => openSecret(Buffer.alloc(32, 9), stored.clientSecretSealed)).toThrow();

    expect(auditActions(t)).toContain("oidc.update");
    const log = JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all());
    expect(log).not.toContain(idp.clientSecret);
    expect(log).toContain('\\"secret\\":\\"set\\"');
  });

  test("an omitted secret is kept and an empty one is removed", async () => {
    await configure();
    const body: Record<string, unknown> = settings();
    delete body.clientSecret;
    const kept = await readJson(await asToken(admin, "/api/admin/oidc", { ...body, displayName: "Renamed" }, "PUT"));
    expect(kept).toMatchObject({ displayName: "Renamed", hasClientSecret: true });
    const cleared = await readJson(await asToken(admin, "/api/admin/oidc", { ...body, clientSecret: "" }, "PUT"));
    expect(cleared.hasClientSecret).toBe(false);
    expect(loadOidc(t.ctx.db).clientSecretSealed).toBe("");
    const log = JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all());
    expect(log).toContain('\\"secret\\":\\"cleared\\"');
  });

  test("what GET returns can be sent back unchanged", async () => {
    const saved = await configure();
    const { hasClientSecret: _a, ...echo } = saved;
    expect((await asToken(admin, "/api/admin/oidc", echo, "PUT")).status).toBe(200);
    expect((await readJson(await asToken(admin, "/api/admin/oidc"))).hasClientSecret).toBe(true);
  });

  test("validates the settings", async () => {
    const bad = async (overrides: Record<string, unknown>) => {
      const res = await asToken(admin, "/api/admin/oidc", settings(overrides), "PUT");
      expect(res.status).toBe(400);
      expect((await readJson(res)).error.code).toBe("invalid_request");
    };
    await bad({ issuer: "" }); // enabled needs an issuer
    await bad({ clientId: "" });
    await bad({ issuer: "http://idp.example.com" }); // plain http only for localhost
    await bad({ issuer: "ftp://idp.example.com" });
    await bad({ issuer: "not a url" });
    await bad({ issuer: "https://user:pass@idp.example.com" });
    await bad({ issuer: "https://idp.example.com/?x=1" });
    await bad({ issuer: "https://idp.example.com/#frag" });
    await bad({ scopes: "email profile" }); // openid is mandatory
    await bad({ scopes: 'openid "email"' });
    await bad({ allowedDomains: ["not a domain"] });
    await bad({ allowedDomains: ["localhost"] });
    await bad({ adminGroups: ["admins"], groupsClaim: "" }); // admin groups need a claim to read
    await bad({ displayName: "" });
    await bad({ clientSecret: "   " });
    await bad({ allowSignup: "yes" });
    await bad({ surprise: true });
    // A disabled configuration may be incomplete.
    const off = await asToken(admin, "/api/admin/oidc", settings({ enabled: false, issuer: "", clientId: "" }), "PUT");
    expect(off.status).toBe(200);
  });

  test("plain-http localhost issuers are refused unless explicitly allowed", async () => {
    await t.cleanup();
    t = await testApp({ ALLOW_INSECURE_LOCALHOST_OIDC: "false" });
    admin = t.user({ role: "admin" });
    const res = await asToken(admin, "/api/admin/oidc", settings(), "PUT");
    expect(res.status).toBe(400);
    expect((await readJson(res)).error.message).toContain("https");
    // And a stored one (say, from an older configuration) is never contacted.
    setSetting(t.ctx.db, "oidc", { ...loadOidc(t.ctx.db), enabled: true, issuer: idp.issuer, clientId: idp.clientId });
    const attempt = await signIn(identity());
    expect(attempt.error).toBe("oidc_failed");
    expect(idp.discoveryRequests).toBe(0);
  });

  test("only administrators with the admin scope may read or change it", async () => {
    const user = t.user();
    const noAdminScope = t.user({ role: "admin", scopes: ["read", "write"] });
    for (const who of [user, noAdminScope]) {
      expect((await asToken(who, "/api/admin/oidc")).status).toBe(403);
      expect((await asToken(who, "/api/admin/oidc", settings(), "PUT")).status).toBe(403);
      expect((await asToken(who, "/api/admin/oidc/test", {})).status).toBe(403);
    }
    expect((await t.request("/api/admin/oidc")).status).toBe(401);
  });

  test("shows up in the public config and providers lists once enabled", async () => {
    expect((await readJson(await t.request("/api/auth/providers"))).oidc).toBeNull();
    await configure({ displayName: "Corp" });
    expect(await readJson(await t.request("/api/auth/providers"))).toEqual({ local: true, oidc: { enabled: true, name: "Corp" } });
    expect((await readJson(await t.request("/api/config"))).oidc).toEqual({ enabled: true, name: "Corp" });
    await configure({ enabled: false });
    expect((await readJson(await t.request("/api/auth/providers"))).oidc).toBeNull();
  });
});

describe("the connection test", () => {
  const test_ = (body?: unknown) => asToken(admin, "/api/admin/oidc/test", body ?? {});

  test("runs discovery for the given or the saved issuer", async () => {
    const given = await readJson(await test_({ issuer: idp.issuer }));
    expect(given).toEqual({ ok: true, issuer: idp.issuer, authorizationEndpoint: `${idp.issuer}/authorize` });
    expect((await readJson(await test_())).ok).toBe(false); // nothing saved yet
    await configure();
    expect(await readJson(await test_())).toMatchObject({ ok: true, issuer: idp.issuer });
  });

  test("explains what is wrong, without throwing", async () => {
    const dead = new TestIdp();
    const deadIssuer = dead.issuer;
    dead.stop();
    const unreachable = await readJson(await test_({ issuer: deadIssuer }));
    expect(unreachable).toMatchObject({ ok: false, error: expect.any(String) });
    const insecure = await readJson(await test_({ issuer: "http://idp.example.com" }));
    expect(insecure).toMatchObject({ ok: false, error: expect.stringContaining("https") });
    const missing = await readJson(await test_({ issuer: `${idp.origin}/nothing-here` }));
    expect(missing.ok).toBe(false);
    idp.faults.wrongIssuer = true;
    const mismatch = await readJson(await test_({ issuer: idp.issuer }));
    expect(mismatch).toMatchObject({ ok: false, error: expect.stringMatching(/issuer/i) });
    idp.faults = { discoveryRedirect: true };
    expect((await readJson(await test_({ issuer: idp.issuer }))).ok).toBe(false); // redirects are never followed
    idp.faults = { hugeDiscovery: true };
    expect(await readJson(await test_({ issuer: idp.issuer }))).toMatchObject({ ok: false, error: expect.stringMatching(/too large/i) });
  });

  test("works with an issuer that has a path", async () => {
    const keycloakLike = new TestIdp({ path: "/realms/corp" });
    try {
      expect(await readJson(await test_({ issuer: keycloakLike.issuer }))).toMatchObject({ ok: true, issuer: `${keycloakLike.origin}/realms/corp` });
    } finally {
      keycloakLike.stop();
    }
  });
});

describe("signing in with OIDC", () => {
  test("creates an account on first sign-in and signs it in", async () => {
    await configure();
    const person = identity({ email: "Jo.Smith@Corp.Example", name: "Jo Smith" });
    const attempt = await signIn(person);
    expect(attempt.error).toBeNull();
    expect(attempt.location).toBe(`${TEST_BASE_URL}/`);
    expect(attempt.session).toBeString();

    const me = await meOf(attempt.session!);
    expect(me.user).toMatchObject({ name: "Jo Smith", email: "jo.smith@corp.example", role: "user", status: "active", hasPassword: false, oidcLinked: true });
    expect(me.user.handle).toBe("jo.smith");
    expect(me.pendingInvitations).toBe(0);
    // The account has its namespace, named by its handle.
    expect(t.ctx.db.query("SELECT kind, user_id FROM namespaces WHERE path = 'jo.smith'").get()).toEqual({ kind: "user", user_id: me.user.id });
    expect(identities()).toEqual([expect.objectContaining({ issuer: idp.issuer, subject: person.sub, email: "jo.smith@corp.example" })]);
    expect(auditActions(t)).toEqual(expect.arrayContaining(["user.create", "auth.login"]));

    // The browser's flow cookie is cleared by the callback, and the session cookie is a normal one.
    expect(setCookieLine(attempt.res!, "gm_oidc")).toMatch(/Max-Age=0/);
    expect(setCookieLine(attempt.res!, "gm_session")).toContain("HttpOnly");
  });

  test("the flow cookie is HttpOnly, short-lived, scoped to the OIDC endpoints and does not reveal the flow", async () => {
    await configure();
    idp.identity = identity();
    const start = await t.request("/api/auth/oidc/login");
    const line = setCookieLine(start, "gm_oidc")!;
    expect(line).toContain("HttpOnly");
    expect(line).toContain("SameSite=Lax");
    expect(line).toContain("Path=/api/auth/oidc");
    expect(line).toMatch(/Max-Age=600/);
    const target = new URL(start.headers.get("location")!);
    const cookie = setCookieValue(start, "gm_oidc")!;
    for (const secret of [target.searchParams.get("state")!, target.searchParams.get("nonce")!]) expect(cookie).not.toContain(secret);
    // The request to the provider carries PKCE, state and nonce, and our callback URL.
    expect(target.origin + target.pathname).toBe(`${idp.issuer}/authorize`);
    expect(target.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(target.searchParams.get("client_id")).toBe(idp.clientId);
    expect(target.searchParams.get("response_type")).toBe("code");
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    expect(target.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(target.searchParams.get("scope")).toBe("openid email profile");
  });

  test("an identity is bound by issuer and subject: a changed email still signs in to the same account", async () => {
    await configure();
    const person = identity({ email: "first@corp.example" });
    const one = await signIn(person);
    const two = await signIn({ ...person, email: "renamed@corp.example" });
    expect(two.error).toBeNull();
    expect((await meOf(two.session!)).user.id).toBe((await meOf(one.session!)).user.id);
    expect(users().filter((u) => u.role !== "admin" || u.email !== "root@corp.example")).toHaveLength(1);
    expect(users().find((u) => u.email === "first@corp.example")).toBeTruthy(); // the account's email is not rewritten
    expect(identities()).toEqual([expect.objectContaining({ email: "renamed@corp.example" })]);
  });

  test("returnTo: same-origin paths are honored, everything else becomes /", async () => {
    await configure();
    const good = await signIn(identity(), { returnTo: "/alice/demo/tree/main?x=1" });
    expect(good.location).toBe(`${TEST_BASE_URL}/alice/demo/tree/main?x=1`);
    const oauth = await signIn(identity(), { returnTo: "/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb" });
    expect(oauth.location).toBe(`${TEST_BASE_URL}/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb`);
    for (const evil of ["https://evil.example/x", "//evil.example/x", "/\\evil.example", "javascript:alert(1)", "evil", "/ok\r\nSet-Cookie: x=y", "/" + "a".repeat(2000)]) {
      const attempt = await signIn(identity(), { returnTo: evil });
      expect(attempt.location).toBe(`${TEST_BASE_URL}/`);
    }
    expect(safeReturnTo(undefined, TEST_BASE_URL)).toBe("/");
    expect(safeReturnTo("/a/../b?x=1#h", TEST_BASE_URL)).toBe("/b?x=1#h");
    expect(safeReturnTo(`${TEST_BASE_URL}/x`, TEST_BASE_URL)).toBe("/");
  });

  test("an invited user is claimed by the first sign-in with their verified email", async () => {
    await configure({ allowSignup: false }); // invitations do not need open signup
    const invited = await readJson(await asToken(admin, "/api/admin/users", { name: "Nina Newhire", email: "Nina.Newhire@Corp.Example", role: "user" }));
    expect(invited).toMatchObject({ status: "invited", hasPassword: false, oidcLinked: false });
    // Not signed in locally, as there is no password.
    expect((await post(t, "/api/auth/login", { login: "nina.newhire@corp.example", password: "anything at all" })).status).toBe(401);

    const attempt = await signIn(identity({ email: "nina.newhire@corp.example", name: "N. Newhire" }));
    expect(attempt.error).toBeNull();
    const me = await meOf(attempt.session!);
    expect(me.user).toMatchObject({ id: invited.id, name: "Nina Newhire", status: "active", oidcLinked: true });
    expect(users()).toHaveLength(2);
    expect(auditActions(t)).toEqual(expect.arrayContaining(["user.claim", "auth.login"]));
    expect(auditActions(t)).not.toContain("user.create" + "-via-oidc");
  });

  test("an invited administrator stays an administrator", async () => {
    await configure({ allowSignup: false });
    await asToken(admin, "/api/admin/users", { name: "Second Admin", email: "second@corp.example", role: "admin" });
    const attempt = await signIn(identity({ email: "second@corp.example" }));
    expect((await meOf(attempt.session!)).user.role).toBe("admin");
  });

  test("an unverified or missing email is refused", async () => {
    await configure();
    for (const odd of [{ email_verified: false }, { email_verified: undefined }, { email_verified: "false" }, { email_verified: "yes" }, { email: undefined }, { email: "not-an-email" }]) {
      const attempt = await signIn(identity(odd));
      expect(attempt.error).toBe("email_unverified");
      expect(attempt.session).toBeNull();
    }
    expect(users()).toHaveLength(1); // only the administrator
    expect(identities()).toHaveLength(0);
    // The failures are in the audit log.
    expect(auditActions(t).filter((a) => a === "auth.login_failed")).toHaveLength(6);
  });

  test("an unverified email cannot claim an invitation", async () => {
    await configure({ allowSignup: false });
    await asToken(admin, "/api/admin/users", { name: "Nina", email: "nina@corp.example", role: "user" });
    const attempt = await signIn(identity({ email: "nina@corp.example", email_verified: false }));
    expect(attempt.error).toBe("email_unverified");
    expect((await readJson(await asToken(admin, "/api/admin/users?q=nina"))).items[0]).toMatchObject({ status: "invited", oidcLinked: false });
  });

  test("accepts 'true' as a string and Microsoft's xms_edov in place of email_verified", async () => {
    await configure();
    const stringy = await signIn(identity({ email: "stringy@corp.example", email_verified: "true" }));
    expect(stringy.error).toBeNull();
    const entra = await signIn(identity({ email: "entra@corp.example", email_verified: undefined, claims: { xms_edov: true } }));
    expect(entra.error).toBeNull();
    const entraUnverified = await signIn(identity({ email: "entra2@corp.example", email_verified: undefined, claims: { xms_edov: false } }));
    expect(entraUnverified.error).toBe("email_unverified");
  });

  test("with signup off, only invited or already linked users can sign in", async () => {
    await configure({ allowSignup: false });
    const stranger = identity({ email: "stranger@corp.example" });
    const attempt = await signIn(stranger);
    expect(attempt.error).toBe("signup_disabled");
    expect(attempt.session).toBeNull();
    expect(users()).toHaveLength(1);
    // Switching signup on lets the same person in.
    await configure({ allowSignup: true });
    expect((await signIn(stranger)).error).toBeNull();
    // And switching it off again does not lock out an account that exists and is linked.
    await configure({ allowSignup: false });
    expect((await signIn(stranger)).error).toBeNull();
  });

  test("allowedDomains restricts who may sign in", async () => {
    await configure({ allowedDomains: ["corp.example"] });
    expect((await signIn(identity({ email: "a@other.org" }))).error).toBe("domain_not_allowed");
    expect((await signIn(identity({ email: "a@sub.corp.example" }))).error).toBe("domain_not_allowed"); // exact domains only
    expect((await signIn(identity({ email: "a@notcorp.example" }))).error).toBe("domain_not_allowed");
    expect((await signIn(identity({ email: "a@CORP.example" }))).error).toBeNull();
    expect(users().map((u) => u.email).sort()).toEqual(["a@corp.example", "root@corp.example"]);
    // It applies to existing identities as well.
    const person = identity({ email: "b@corp.example" });
    expect((await signIn(person)).error).toBeNull();
    await configure({ allowedDomains: ["partner.org"] });
    expect((await signIn(person)).error).toBe("domain_not_allowed");
  });

  test("admin groups promote to instance administrator, and never demote", async () => {
    await configure({ groupsClaim: "groups", adminGroups: ["git-admins", "ops"] });
    const ana = identity({ email: "ana@corp.example", claims: { groups: ["staff", "git-admins"] } });
    const first = await signIn(ana);
    expect((await meOf(first.session!)).user.role).toBe("admin");
    expect(auditActions(t)).toContain("user.role");

    // Not in an admin group: a regular user.
    const bob = identity({ email: "bob@corp.example", claims: { groups: ["staff"] } });
    expect((await meOf((await signIn(bob)).session!)).user.role).toBe("user");
    // Promoted on a later sign-in, once the provider says so.
    const promoted = await signIn({ ...bob, claims: { groups: ["staff", "ops"] } });
    expect((await meOf(promoted.session!)).user.role).toBe("admin");
    // Later sign-ins without the group do not take the role away (demotion is a manual decision).
    const later = await signIn({ ...bob, claims: { groups: [] } });
    expect((await meOf(later.session!)).user.role).toBe("admin");
    // No claim, a claim of the wrong type, or a different group name: nothing happens.
    for (const claims of [{}, { groups: "git-admins-not" }, { groups: [1, 2] }, { other: ["git-admins"] }]) {
      const cara = await signIn(identity({ email: `cara${JSON.stringify(claims).length}@corp.example`, claims }));
      expect((await meOf(cara.session!)).user.role).toBe("user");
    }
  });

  test("a single group string and nested claim paths work, and groups can come from userinfo", async () => {
    await configure({ groupsClaim: "realm_access.roles", adminGroups: ["git-admins"] });
    const nested = await signIn(identity({ email: "nested@corp.example", claims: { realm_access: { roles: ["x", "git-admins"] } } }));
    expect((await meOf(nested.session!)).user.role).toBe("admin");
    await configure({ groupsClaim: "https://corp.example/groups", adminGroups: ["git-admins"] });
    const namespaced = await signIn(identity({ email: "ns@corp.example", claims: { "https://corp.example/groups": "git-admins" } }));
    expect((await meOf(namespaced.session!)).user.role).toBe("admin");
    await configure({ groupsClaim: "groups", adminGroups: ["git-admins"] });
    const viaUserinfo = await signIn(identity({ email: "ui@corp.example", userinfoClaims: { groups: ["git-admins"] } }));
    expect((await meOf(viaUserinfo.session!)).user.role).toBe("admin");
    expect(idp.userinfoRequests).toBeGreaterThan(0);
  });

  test("email and name may come from the userinfo endpoint", async () => {
    await configure();
    const attempt = await signIn(identity({ email: "late@corp.example", name: "Late Arrival", profileViaUserinfo: true }));
    expect(attempt.error).toBeNull();
    expect((await meOf(attempt.session!)).user).toMatchObject({ email: "late@corp.example", name: "Late Arrival" });
    expect(idp.userinfoRequests).toBe(1);
  });

  test("an existing local account with the same email is never linked", async () => {
    await configure();
    const jane = createUser(t.ctx.db, { email: "jane@corp.example", name: "Jane Local", role: "user", passwordHash: await hashPassword("jane's own password") });
    const attacker = await signIn(identity({ email: "Jane@Corp.Example", name: "Not Jane" }));
    expect(attacker.error).toBe("account_exists");
    expect(attacker.session).toBeNull();
    expect(identities()).toHaveLength(0);
    expect(users().filter((u) => u.email === "jane@corp.example")).toHaveLength(1);
    // Jane's account is untouched and her password still works.
    const login = await post(t, "/api/auth/login", { login: "jane@corp.example", password: "jane's own password" });
    expect(login.status).toBe(200);
    expect((await readJson(login)).user).toMatchObject({ id: jane.id, name: "Jane Local", oidcLinked: false });
    // The refusal is recorded for administrators.
    const entry = (await readJson(await asToken(admin, "/api/admin/audit?action=auth.login_failed"))).items[0];
    expect(entry.details).toMatchObject({ method: "oidc", reason: "account_exists" });
  });

  test("the same holds when the existing account is an administrator without a password", async () => {
    await configure();
    const attacker = await signIn(identity({ email: "root@corp.example" }));
    expect(attacker.error).toBe("account_exists");
    expect(identities()).toHaveLength(0);
  });

  test("disabled users are refused, linked or not", async () => {
    await configure();
    const person = identity({ email: "dora@corp.example" });
    const linked = await signIn(person);
    const id = (await meOf(linked.session!)).user.id;
    expect((await asToken(admin, `/api/admin/users/${id}`, { status: "disabled" }, "PATCH")).status).toBe(200);
    expect((await meOf(linked.session!)).error?.code).toBe("unauthorized"); // the old session was ended
    const again = await signIn(person);
    expect(again.error).toBe("account_disabled");
    expect(again.session).toBeNull();

    // A disabled account that was never linked: same email, no way in.
    createUser(t.ctx.db, { email: "gone@corp.example", name: "Gone", role: "user", status: "disabled" });
    expect((await signIn(identity({ email: "gone@corp.example" }))).error).toBe("account_disabled");
  });

  test("the handle of a new account is the provider's preferred_username when it is valid and free", async () => {
    await configure();
    const jo = await signIn(identity({ email: "jo.smith@corp.example", claims: { preferred_username: "jsmith" } }));
    expect((await meOf(jo.session!)).user.handle).toBe("jsmith");
    // Handles are lowercase: the claim is case-insensitive.
    const upper = await signIn(identity({ email: "kim@corp.example", claims: { preferred_username: "  Kim.Lee  " } }));
    expect((await meOf(upper.session!)).user.handle).toBe("kim.lee");
    // The namespace follows the handle.
    expect(t.ctx.db.query("SELECT kind FROM namespaces WHERE path = 'jsmith'").get()).toEqual({ kind: "user" });
    // Without the claim the handle comes from the email.
    const none = await signIn(identity({ email: "lena.berg@corp.example" }));
    expect((await meOf(none.session!)).user.handle).toBe("lena.berg");
  });

  test("a preferred_username that cannot be a handle is ignored in favor of the email", async () => {
    await configure();
    const odd = ["a", "has space", "dou--ble", "-lead", "trail-", "x".repeat(40), "Ünicode", "admin", "login", "00000000-0000-4000-8000-000000000000", "", "   ", 42, ["list"], null];
    let i = 0;
    for (const preferred of odd) {
      const email = `odd${++i}@corp.example`;
      const attempt = await signIn(identity({ email, claims: { preferred_username: preferred } }));
      expect(attempt.error, JSON.stringify(preferred)).toBeNull();
      expect((await meOf(attempt.session!)).user.handle, JSON.stringify(preferred)).toBe(`odd${i}`);
    }
  });

  test("a preferred_username that is taken by a user or a group gets a handle from the email instead", async () => {
    await configure();
    t.group({ name: "Platform", slug: "platform" });
    t.user({ name: "Taken", handle: "taken" });
    const group = await signIn(identity({ email: "gina@corp.example", claims: { preferred_username: "platform" } }));
    expect((await meOf(group.session!)).user.handle).toBe("gina");
    const user = await signIn(identity({ email: "uma@corp.example", claims: { preferred_username: "TAKEN" } }));
    expect((await meOf(user.session!)).user.handle).toBe("uma");
    // Email-derived handles are made unique as well: two people with the same local part.
    const one = await signIn(identity({ email: "sam@corp.example" }));
    const two = await signIn(identity({ email: "sam@other.example" }));
    expect((await meOf(one.session!)).user.handle).toBe("sam");
    expect((await meOf(two.session!)).user.handle).toBe("sam-2");
  });

  test("an email whose local part is reserved or too short still gets a valid handle", async () => {
    await configure();
    for (const email of ["admin@corp.example", "x@corp.example", "a.b@corp.example", "ünï@corp.example"]) {
      const attempt = await signIn(identity({ email }));
      expect(attempt.error, email).toBeNull();
      const handle = (await meOf(attempt.session!)).user.handle as string;
      expect(handle, email).toMatch(/^[a-z0-9][a-z0-9._-]{1,38}$/);
      expect(handle).not.toBe("admin");
    }
  });

  test("an invited user keeps the handle the administrator chose; the claim is not used", async () => {
    await configure({ allowSignup: false });
    const invited = await readJson(await asToken(admin, "/api/admin/users", { name: "Nina", email: "nina@corp.example", handle: "nina-n", role: "user" }));
    expect(invited.handle).toBe("nina-n");
    const attempt = await signIn(identity({ email: "nina@corp.example", claims: { preferred_username: "somebody-else" } }));
    expect(attempt.error).toBeNull();
    expect((await meOf(attempt.session!)).user).toMatchObject({ id: invited.id, handle: "nina-n" });
  });

  test("a provider that reuses an email for a new subject creates no second account", async () => {
    await configure();
    const first = identity({ sub: "subject-one", email: "same@corp.example" });
    expect((await signIn(first)).error).toBeNull();
    // A different subject with the same email would be a different person: it is not linked to the first account.
    const second = await signIn(identity({ sub: "subject-two", email: "same@corp.example" }));
    expect(second.error).toBe("account_exists");
    expect(users().filter((u) => u.email === "same@corp.example")).toHaveLength(1);
  });

  test("concurrent first sign-ins of one person create one account", async () => {
    await configure();
    const person = identity({ email: "twin@corp.example" });
    const [a, b] = await Promise.all([signIn(person), signIn(person)]);
    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    expect(users().filter((u) => u.email === "twin@corp.example")).toHaveLength(1);
    expect(identities()).toHaveLength(1);
  });
});

describe("a flow cannot be forged, replayed or hijacked", () => {
  const failed = (attempt: Attempt) => {
    expect(attempt.error).toBe("oidc_failed");
    expect(attempt.session).toBeNull();
  };

  test("a callback without the flow cookie is refused", async () => {
    await configure();
    failed(await signIn(identity(), { tamper: () => ({ cookie: null }) }));
    expect(users()).toHaveLength(1);
  });

  test("a tampered, truncated or foreign flow cookie is refused", async () => {
    await configure();
    failed(await signIn(identity(), { tamper: (_, cookie) => ({ cookie: cookie.slice(0, -4) + (cookie.endsWith("AAAA") ? "BBBB" : "AAAA") }) }));
    failed(await signIn(identity(), { tamper: (_, cookie) => ({ cookie: cookie.slice(0, 40) }) }));
    failed(await signIn(identity(), { tamper: () => ({ cookie: "not-a-cookie" }) }));
    // A cookie from another sign-in does not match this callback's state.
    const other = await signIn(identity());
    expect(other.error).toBeNull();
    failed(await signIn(identity(), { tamper: () => ({ cookie: other.flowCookie }) }));
  });

  test("a callback with another state is refused", async () => {
    await configure();
    failed(
      await signIn(identity(), {
        tamper: (callback) => {
          callback.searchParams.set("state", "attacker-chosen-state");
          return { callback };
        },
      }),
    );
  });

  test("a callback without a code, or with a provider error, is refused", async () => {
    await configure();
    failed(
      await signIn(identity(), {
        tamper: (callback) => {
          callback.searchParams.delete("code");
          return { callback };
        },
      }),
    );
    failed(await signIn(null)); // the user refuses at the provider: error=access_denied
    failed(
      await signIn(identity(), {
        tamper: (callback) => {
          callback.searchParams.set("code", "forged-code");
          return { callback };
        },
      }),
    );
  });

  test("a callback cannot be replayed", async () => {
    await configure();
    const captured: { callback?: URL; cookie?: string } = {};
    const first = await signIn(identity(), {
      tamper: (callback, cookie) => {
        captured.callback = new URL(callback);
        captured.cookie = cookie;
        return {};
      },
    });
    expect(first.error).toBeNull();
    const again = await t.request(captured.callback!.pathname + captured.callback!.search, { headers: { Cookie: `gm_oidc=${captured.cookie}` } });
    expect(new URL(again.headers.get("location")!).searchParams.get("error")).toBe("oidc_failed");
    expect(setCookieValue(again, "gm_session")).toBeNull();
  });

  test("the flow cookie is consumed by the callback", async () => {
    await configure();
    const attempt = await signIn(identity());
    expect(attempt.error).toBeNull();
    const res = await t.request("/api/auth/oidc/callback?code=x&state=y");
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("oidc_failed");
  });

  test("ID tokens that fail verification are refused: foreign key, nonce, audience, expiry", async () => {
    await configure();
    for (const fault of [{ signWithUnknownKey: true }, { wrongNonce: true }, { wrongAudience: true }, { expired: true }] as const) {
      idp.faults = { ...fault };
      failed(await signIn(identity()));
    }
    expect(users()).toHaveLength(1);
    expect(identities()).toHaveLength(0);
    idp.faults = {};
    expect((await signIn(identity())).error).toBeNull(); // the provider is fine again
  });

  test("a wrong client secret at the provider fails the sign-in", async () => {
    await configure({ clientSecret: "the wrong secret" });
    failed(await signIn(identity()));
  });

  test("a flow cannot finish under a changed configuration", async () => {
    await configure();
    const attempt = await signIn(identity(), {
      tamper: () => {
        // The administrator changes the client between the redirect and the callback.
        setSetting(t.ctx.db, "oidc", { ...loadOidc(t.ctx.db), clientId: "another-client" });
        return {};
      },
    });
    failed(attempt);
  });
});

describe("behind https", () => {
  test("the whole flow works with an https BASE_URL, and both cookies are Secure", async () => {
    await t.cleanup();
    t = await testApp({ BASE_URL: "https://git.example.com" });
    admin = t.user({ role: "admin" });
    await configure();
    idp.identity = identity({ email: "tls@corp.example" });
    const start = await t.request("/api/auth/oidc/login");
    expect(setCookieLine(start, "gm_oidc")).toContain("Secure");
    const target = new URL(start.headers.get("location")!);
    expect(target.searchParams.get("redirect_uri")).toBe("https://git.example.com/api/auth/oidc/callback");
    const authorized = await fetch(target, { redirect: "manual" });
    const callback = new URL(authorized.headers.get("location")!);
    expect(callback.origin).toBe("https://git.example.com");
    const res = await t.request(callback.pathname + callback.search, { headers: { Cookie: `gm_oidc=${setCookieValue(start, "gm_oidc")}` } });
    expect(res.headers.get("location")).toBe("https://git.example.com/");
    expect(setCookieLine(res, "gm_session")).toContain("Secure");
    expect(setCookieLine(res, "gm_oidc")).toMatch(/Max-Age=0/);
  });
});

describe("working with different providers", () => {
  test("uses the form-post client authentication when the provider offers it, Basic when it only offers that", async () => {
    await configure();
    expect((await signIn(identity())).error).toBeNull();
    expect(idp.tokenRequests.at(-1)!.auth).toBe("post");

    idp.authMethods = ["client_secret_basic"];
    await configure(); // forgets the cached discovery
    expect((await signIn(identity())).error).toBeNull();
    expect(idp.tokenRequests.at(-1)!.auth).toBe("basic");

    idp.authMethods = undefined; // discovery default: client_secret_basic
    await configure();
    expect((await signIn(identity())).error).toBeNull();
    expect(idp.tokenRequests.at(-1)!.auth).toBe("basic");

    idp.authMethods = ["private_key_jwt"];
    await configure();
    expect((await signIn(identity())).error).toBe("oidc_failed");
  });

  test("works without a client secret (public client with PKCE)", async () => {
    idp.requireSecret = false;
    await configure({ clientSecret: "" });
    expect((await readJson(await asToken(admin, "/api/admin/oidc"))).hasClientSecret).toBe(false);
    expect((await signIn(identity())).error).toBeNull();
    expect(idp.tokenRequests.at(-1)!.auth).toBe("none");
    expect(idp.tokenRequests.at(-1)!.form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("works with an issuer under a path", async () => {
    const keycloakLike = new TestIdp({ path: "/realms/corp" });
    try {
      keycloakLike.identity = identity({ email: "kc@corp.example" });
      await configure({}, keycloakLike);
      const start = await t.request("/api/auth/oidc/login");
      const target = start.headers.get("location")!;
      expect(target).toStartWith(`${keycloakLike.origin}/realms/corp/authorize`);
      const authorized = await fetch(target, { redirect: "manual" });
      const callback = new URL(authorized.headers.get("location")!);
      const res = await t.request(callback.pathname + callback.search, { headers: { Cookie: `gm_oidc=${setCookieValue(start, "gm_oidc")}` } });
      expect(new URL(res.headers.get("location")!).pathname).toBe("/");
      expect(setCookieValue(res, "gm_session")).toBeString();
    } finally {
      keycloakLike.stop();
    }
  });

  test("does not follow redirects and refuses oversized provider responses", async () => {
    await configure();
    idp.faults = { discoveryRedirect: true };
    expect((await signIn(identity())).error).toBe("oidc_failed");
    idp.faults = { hugeDiscovery: true };
    await configure();
    expect((await signIn(identity())).error).toBe("oidc_failed");
  });
});

describe("when OIDC is broken, local sign-in keeps working", () => {
  test("an unreachable provider never affects password login or the sign-in page", async () => {
    const dead = new TestIdp();
    const settingsForDead = settings({}, dead);
    dead.stop();
    expect((await asToken(admin, "/api/admin/oidc", settingsForDead, "PUT")).status).toBe(200);
    createUser(t.ctx.db, { email: "local@corp.example", name: "Local", role: "admin", passwordHash: await hashPassword("local admin password") });

    expect((await post(t, "/api/auth/login", { login: "local@corp.example", password: "local admin password" })).status).toBe(200);
    expect((await t.request("/api/auth/providers")).status).toBe(200);
    expect((await t.request("/api/config")).status).toBe(200);
    // Starting an SSO sign-in lands back on the sign-in page with an error rather than an error page.
    const start = await t.request("/api/auth/oidc/login?returnTo=%2Falice%2Fdemo");
    expect(start.status).toBe(302);
    const target = new URL(start.headers.get("location")!);
    expect(target.origin + target.pathname).toBe(`${TEST_BASE_URL}/login`);
    expect(target.searchParams.get("error")).toBe("oidc_failed");
    expect(target.searchParams.get("returnTo")).toBe("/alice/demo");
  });

  test("corrupted or undecryptable settings are survivable", async () => {
    await configure();
    // The stored secret no longer decrypts (say the encryption key was replaced).
    setSetting(t.ctx.db, "oidc", { ...loadOidc(t.ctx.db), clientSecretSealed: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    expect((await signIn(identity())).error).toBe("oidc_failed");
    expect((await readJson(await asToken(admin, "/api/admin/oidc"))).hasClientSecret).toBe(true);
    // Garbage in the settings row: the public endpoints still answer, and an administrator can overwrite it.
    t.ctx.db.query("UPDATE settings SET value = '{broken' WHERE key = 'oidc'").run();
    expect((await readJson(await t.request("/api/auth/providers"))).oidc).toBeNull();
    expect((await t.request("/api/config")).status).toBe(200);
    expect((await signIn(identity())).error).toBe("oidc_failed");
    expect(await readJson(await asToken(admin, "/api/admin/oidc"))).toMatchObject({ enabled: false, issuer: "", hasClientSecret: false });
    await configure();
    expect((await signIn(identity())).error).toBeNull();
  });

  test("with OIDC disabled the sign-in start fails cleanly", async () => {
    const start = await t.request("/api/auth/oidc/login");
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get("location")!).searchParams.get("error")).toBe("oidc_failed");
    await configure({ enabled: false });
    expect((await signIn(identity())).error).toBe("oidc_failed");
  });

  test("starting a sign-in is rate limited", async () => {
    await configure();
    for (let i = 0; i < 30; i++) expect((await t.request("/api/auth/oidc/login")).status).toBe(302);
    const limited = await t.request("/api/auth/oidc/login");
    expect(limited.status).toBe(302);
    expect(limited.headers.get("location")).toStartWith(`${TEST_BASE_URL}/login`);
    expect(idp.authorizeRequests).toHaveLength(0); // the browser never followed; only discovery ran, once
    expect(idp.discoveryRequests).toBe(1);
  });
});

