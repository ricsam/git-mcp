import { afterEach, describe, expect, test } from "bun:test";
import { createUser } from "../users-core";
import { testApp, type TestApp } from "../test-utils";
import { recoverAdmin } from "./recover-admin";
import { auditActions, post, readJson } from "./testing";
import { hashPassword } from "./util";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const login = (name: string, password: string) => post(t, "/api/auth/login", { login: name, password });

describe("recovering an administrator", () => {
  test("resets an existing account: administrator, active, temporary password that must be changed, no sessions", async () => {
    t = await testApp();
    const lost = createUser(t.ctx.db, { email: "lost@example.com", name: "Lost", handle: "lost", role: "user", status: "disabled", passwordHash: await hashPassword("forgotten forever") });
    const session = t.user({ email: "other@example.com" }).sessionHeaders(); // an unrelated session stays
    t.ctx.db.query("INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at) VALUES ('old', ?, ?, ?, ?)").run(lost.id, "2026-01-01", "2099-01-01", "2026-01-01");

    const result = await recoverAdmin(t.ctx, " Lost@Example.com ");
    expect(result.created).toBe(false);
    expect(result.user.id).toBe(lost.id);
    expect(result.password.length).toBeGreaterThanOrEqual(20);

    const signedIn = await login("lost@example.com", result.password);
    expect(signedIn.status).toBe(200);
    expect((await readJson(signedIn)).user).toMatchObject({ id: lost.id, role: "admin", status: "active", mustChangePassword: true, handle: "lost" });
    expect((await login("lost", result.password)).status).toBe(200); // the handle works as well
    expect((await login("lost@example.com", "forgotten forever")).status).toBe(401);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM sessions WHERE id = 'old'").get()).toEqual({ n: 0 });
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(200);
    expect(auditActions(t)).toContain("user.recover");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain(result.password);
  });

  test("works while OIDC is broken: it only touches the local account", async () => {
    t = await testApp();
    t.ctx.db.query("INSERT INTO settings (key, value, updated_at) VALUES ('oidc', ?, ?)").run("{ not json", new Date().toISOString());
    const result = await recoverAdmin(t.ctx, "admin@example.com");
    expect((await login("admin@example.com", result.password)).status).toBe(200);
  });

  test("creates the account when there is none, with a namespace", async () => {
    t = await testApp();
    const result = await recoverAdmin(t.ctx, "brand-new@example.com", "Brand New");
    expect(result.created).toBe(true);
    const signedIn = await readJson(await login("brand-new@example.com", result.password));
    expect(signedIn.user).toMatchObject({ name: "Brand New", role: "admin", mustChangePassword: true, handle: "brand-new" });
    expect(t.ctx.db.query("SELECT kind FROM namespaces WHERE path = 'brand-new'").get()).toEqual({ kind: "user" });
    // Without a name, the part before the @ is used.
    expect((await recoverAdmin(t.ctx, "second@example.com")).user.name).toBe("second");
  });

  test("the handle of a created account avoids namespaces that are taken", async () => {
    t = await testApp();
    t.group({ name: "Root", slug: "root-team" });
    t.user({ handle: "ops" });
    expect((await recoverAdmin(t.ctx, "ops@example.com")).user.handle).toBe("ops-2");
    expect((await recoverAdmin(t.ctx, "admin@example.com")).user.handle).toMatch(/^[a-z0-9][a-z0-9._-]+$/); // "admin" is reserved
  });

  test("refuses things that are not email addresses", async () => {
    t = await testApp();
    await expect(recoverAdmin(t.ctx, "not-an-email")).rejects.toThrow("not an email");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
  });

  test("the command line script recovers an administrator in a data directory", async () => {
    t = await testApp();
    const dataDir = t.dataDir;
    // The test app keeps the database open; WAL mode lets the script write to it from another process.
    const proc = Bun.spawn(["bun", "server/auth/recover-admin.ts", "cli@example.com", "--name", "Cli Admin"], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: "test", DATA_DIR: dataDir, BASE_URL: "http://127.0.0.1:3999", SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), SSH_ENABLED: "false" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    expect(out).toContain("Created administrator cli@example.com (handle cli).");
    const password = /: (\S+)\s*$/.exec(out.trim())![1]!;
    const signedIn = await login("cli@example.com", password);
    expect(signedIn.status).toBe(200);
    expect((await readJson(signedIn)).user).toMatchObject({ name: "Cli Admin", role: "admin", mustChangePassword: true });

    const bad = Bun.spawn(["bun", "server/auth/recover-admin.ts"], { cwd: process.cwd(), env: { ...process.env, DATA_DIR: dataDir, SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") }, stdout: "pipe", stderr: "pipe" });
    expect(await bad.exited).toBe(2);
    expect(await new Response(bad.stderr).text()).toContain("Usage");
  });
});
