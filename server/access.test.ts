import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { canCreateIn, canRead, type Principal, readableReposSql, repoAccess, repoPermissions } from "./access";
import { now } from "./db";
import { namespaceOfGroup, namespaceOfUser } from "./namespaces-core";
import type { RepoRow } from "./repos-core";
import { setInstanceSettings, getInstanceSettings } from "./settings-core";
import { type TestApp, testApp, type TestUser } from "./test-utils";
import { getUser } from "./users-core";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, admin: TestUser;
let priv: RepoRow, internal: RepoRow, pub: RepoRow, groupRepo: RepoRow, shared: RepoRow;

const as = (u: TestUser | null): Principal => (u ? { kind: "user", user: getUser(t.ctx.db, u.user.id)! } : { kind: "anonymous" });

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  admin = t.user({ name: "Admin", handle: "root-admin", role: "admin" });
  priv = await t.repo({ owner: alice, name: "secret", visibility: "private" });
  internal = await t.repo({ owner: alice, name: "inside", visibility: "internal" });
  pub = await t.repo({ owner: alice, name: "open", visibility: "public" });
  const team = t.group({ name: "Team", slug: "team", admin: carol, members: [[dave, "write"]] });
  groupRepo = await t.repo({ owner: team, name: "service", visibility: "private", createdBy: carol });
  shared = await t.repo({ owner: bob, name: "bobs", visibility: "private" });
  // Bob's repository shared with the team (read), plus Alice as a direct collaborator (maintain).
  t.ctx.db.query("INSERT INTO repo_group_shares (repo_id, group_id, role, added_at) VALUES (?, ?, 'read', ?)").run(shared.id, team.id, now());
  t.collaborator(shared, alice, "maintain");
});

afterAll(() => t.cleanup());

describe("repoAccess", () => {
  test("private: owner admin, others nothing, instance admin admin", () => {
    expect(repoAccess(t.ctx.db, as(alice), priv)).toEqual({ role: "admin", level: "admin" });
    expect(repoAccess(t.ctx.db, as(bob), priv)).toEqual({ role: null, level: null });
    expect(repoAccess(t.ctx.db, as(null), priv)).toEqual({ role: null, level: null });
    expect(repoAccess(t.ctx.db, as(admin), priv)).toEqual({ role: "admin", level: "admin" });
  });

  test("internal: signed-in users read, anonymous nothing", () => {
    expect(repoAccess(t.ctx.db, as(bob), internal)).toEqual({ role: null, level: "read" });
    expect(repoAccess(t.ctx.db, as(null), internal).level).toBeNull();
  });

  test("public: everyone reads; with public repositories off it acts as internal", () => {
    expect(repoAccess(t.ctx.db, as(null), pub).level).toBe("read");
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, allowPublicRepos: false });
    try {
      expect(repoAccess(t.ctx.db, as(null), pub).level).toBeNull();
      expect(repoAccess(t.ctx.db, as(bob), pub).level).toBe("read");
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
  });

  test("group namespace: the member's group role applies", () => {
    expect(repoAccess(t.ctx.db, as(carol), groupRepo).role).toBe("admin");
    expect(repoAccess(t.ctx.db, as(dave), groupRepo).role).toBe("write");
    expect(repoAccess(t.ctx.db, as(bob), groupRepo).level).toBeNull();
  });

  test("collaborators and group shares; the highest role wins", () => {
    expect(repoAccess(t.ctx.db, as(alice), shared).role).toBe("maintain");
    expect(repoAccess(t.ctx.db, as(carol), shared).role).toBe("read");
    expect(repoAccess(t.ctx.db, as(dave), shared).role).toBe("read");
    t.collaborator(shared, dave, "write");
    expect(repoAccess(t.ctx.db, { kind: "user", user: getUser(t.ctx.db, dave.user.id)! }, shared).role).toBe("write");
  });

  test("disabled users have no access, even to public repositories' roles", () => {
    const user = { ...getUser(t.ctx.db, alice.user.id)!, status: "disabled" as const };
    expect(repoAccess(t.ctx.db, { kind: "user", user }, priv).level).toBeNull();
    expect(repoAccess(t.ctx.db, { kind: "user", user }, pub).level).toBe("read");
  });

  test("deploy keys: only their repository", () => {
    expect(repoAccess(t.ctx.db, { kind: "deploy_key", keyId: "k", repoId: priv.id, readOnly: true }, priv)).toEqual({ role: "read", level: "read" });
    expect(repoAccess(t.ctx.db, { kind: "deploy_key", keyId: "k", repoId: priv.id, readOnly: false }, priv).role).toBe("write");
    expect(repoAccess(t.ctx.db, { kind: "deploy_key", keyId: "k", repoId: priv.id, readOnly: false }, pub).level).toBeNull();
  });

  test("permissions: archived repositories refuse pushes; anonymous cannot fork", () => {
    expect(repoPermissions(t.ctx.db, as(alice), { ...priv, archived_at: now() }).push).toBe(false);
    expect(repoPermissions(t.ctx.db, as(null), pub)).toMatchObject({ read: true, push: false, fork: false });
    expect(repoPermissions(t.ctx.db, as(bob), pub)).toMatchObject({ read: true, push: false, fork: true, openMergeRequest: false });
  });
});

describe("readableReposSql agrees with canRead", () => {
  for (const [label, who] of [
    ["anonymous", () => null],
    ["alice", () => alice],
    ["bob", () => bob],
    ["carol", () => carol],
    ["dave", () => dave],
    ["admin", () => admin],
  ] as const) {
    test(label, () => {
      const p = as(who());
      const filter = readableReposSql(t.ctx.db, p);
      const listed = new Set((t.ctx.db.query(`SELECT r.id FROM repositories r WHERE ${filter.sql}`).all(...filter.params) as { id: string }[]).map((r) => r.id));
      const all = t.ctx.db.query("SELECT * FROM repositories").all() as RepoRow[];
      for (const repo of all) expect([repo.name, listed.has(repo.id)]).toEqual([repo.name, canRead(t.ctx.db, p, repo)]);
    });
  }
});

describe("canCreateIn", () => {
  test("own namespace, group maintain+, administrators anywhere", () => {
    const team = t.ctx.db.query("SELECT * FROM groups WHERE slug = 'team'").get() as { id: string };
    expect(canCreateIn(t.ctx.db, as(alice), namespaceOfUser(t.ctx.db, alice.user.id))).toBe(true);
    expect(canCreateIn(t.ctx.db, as(bob), namespaceOfUser(t.ctx.db, alice.user.id))).toBe(false);
    expect(canCreateIn(t.ctx.db, as(carol), namespaceOfGroup(t.ctx.db, team.id))).toBe(true);
    expect(canCreateIn(t.ctx.db, as(dave), namespaceOfGroup(t.ctx.db, team.id))).toBe(false);
    expect(canCreateIn(t.ctx.db, as(admin), namespaceOfGroup(t.ctx.db, team.id))).toBe(true);
    expect(canCreateIn(t.ctx.db, as(null), namespaceOfUser(t.ctx.db, alice.user.id))).toBe(false);
  });
});
