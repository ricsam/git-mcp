import { afterEach, describe, expect, test } from "bun:test";
import { testApp, type TestApp } from "../test-utils";
import { authModule } from "./index";
import { purgeExpired } from "./jobs";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const DAY = 86_400_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const count = (table: string) => (t.ctx.db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("housekeeping", () => {
  test("purges expired sessions and long-dead tokens, and keeps everything else", async () => {
    t = await testApp();
    const { db } = t.ctx;
    const user = t.user(); // has a live token
    const session = (id: string, expires: string) => db.query("INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").run(id, user.user.id, iso(-40 * DAY), expires, iso(-40 * DAY));
    session("live-session", iso(DAY));
    session("expired-session", iso(-1000));

    const token = (id: string, expires: string | null, revoked: string | null) =>
      db
        .query("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, scopes, source, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, 'gmp_', '[]', 'manual', ?, ?, ?)")
        .run(id, user.user.id, id, `hash-${id}`, iso(-90 * DAY), expires, revoked);
    token("live-forever", null, null);
    token("live-dated", iso(DAY), null);
    token("just-expired", iso(-DAY), null);
    token("long-expired", iso(-31 * DAY), null);
    token("just-revoked", null, iso(-DAY));
    token("long-revoked", null, iso(-31 * DAY));

    const result = purgeExpired(db);
    expect(result).toEqual({ sessions: 1, tokens: 2 });
    expect((db.query("SELECT id FROM sessions ORDER BY id").all() as { id: string }[]).map((r) => r.id)).toEqual(["live-session"]);
    expect((db.query("SELECT id FROM api_tokens WHERE name != 'test' ORDER BY id").all() as { id: string }[]).map((r) => r.id)).toEqual(["just-expired", "just-revoked", "live-dated", "live-forever"]);
    expect(count("api_tokens")).toBe(5); // the helper's own token survives
    expect(purgeExpired(db)).toEqual({ sessions: 0, tokens: 0 });
  });

  test("dead OAuth tokens are purged like personal ones", async () => {
    t = await testApp();
    const { db } = t.ctx;
    const user = t.user();
    const oauth = (id: string, expires: string | null, revoked: string | null) =>
      db
        .query("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, scopes, source, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, 'gmo_', '[\"read\"]', 'oauth', ?, ?, ?)")
        .run(id, user.user.id, id, `hash-${id}`, iso(-90 * DAY), expires, revoked);
    oauth("fresh", iso(3600_000), null);
    oauth("old-expired", iso(-45 * DAY), null);
    oauth("old-revoked", iso(-10 * DAY), iso(-40 * DAY));
    expect(purgeExpired(db).tokens).toBe(2);
    expect((db.query("SELECT id FROM api_tokens WHERE source = 'oauth'").all() as { id: string }[]).map((r) => r.id)).toEqual(["fresh"]);
  });

  test("a later moment purges more", async () => {
    t = await testApp();
    const user = t.user();
    t.ctx.db.query("INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at) VALUES ('s', ?, ?, ?, ?)").run(user.user.id, iso(0), iso(DAY), iso(0));
    expect(purgeExpired(t.ctx.db, Date.now()).sessions).toBe(0);
    expect(purgeExpired(t.ctx.db, Date.now() + 2 * DAY).sessions).toBe(1);
  });

  test("the module starts a job and stops it again", async () => {
    t = await testApp();
    const stop = (await authModule.start!(t.ctx)) as () => void;
    expect(stop).toBeFunction();
    stop();
    stop(); // stopping twice is harmless
  });
});
