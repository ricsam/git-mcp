import { afterEach, describe, expect, test } from "bun:test";
import { createUser } from "../users-core";
import { findRepo, getRepo } from "../repos-core";
import { testApp, type TestApp, type TestUser } from "../test-utils";
import { asSession, asToken, auditActions, readJson } from "./testing";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const api = (user: TestUser, path: string, body?: unknown, method?: string) => asToken(user, path, body, method);

async function createGroup(user: TestUser, body: Record<string, unknown> = { name: "Design Team" }) {
  const res = await api(user, "/api/groups", body);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return readJson(res);
}

/** Whether every one of the bare repositories exists on disk. */
const reposExist = (...ids: string[]) => ids.every((id) => t.ctx.repos.exists(id));

const roleOf = (groupId: string, userId: string) => (t.ctx.db.query("SELECT role FROM group_members WHERE group_id = ? AND user_id = ?").get(groupId, userId) as { role: string } | null)?.role ?? null;

describe("creating groups", () => {
  test("by default everyone creates groups; the creator becomes group admin and the group gets a namespace", async () => {
    t = await testApp();
    const user = t.user({ name: "Ada", handle: "ada" });
    const created = await createGroup(user, { name: "Design Team!", description: "  Pixels and paper  " });
    expect(created).toMatchObject({ slug: "design-team", name: "Design Team!", description: "Pixels and paper", memberCount: 1, repoCount: 0, myRole: "admin" });
    expect(created.id).toBeString();
    expect(created.createdAt).toBeString();
    expect(Array.isArray(created.members)).toBe(false); // POST returns the Group, not a GroupDetail
    expect(t.ctx.db.query("SELECT kind, group_id FROM namespaces WHERE path = 'design-team'").get()).toEqual({ kind: "group", group_id: created.id });
    expect(roleOf(created.id, user.user.id)).toBe("admin");
    expect(auditActions(t)).toEqual(["group.create"]);
  });

  test("with groupCreation set to admins, only administrators create groups", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    expect((await api(admin, "/api/admin/settings", { groupCreation: "admins" }, "PUT")).status).toBe(200);
    const denied = await api(user, "/api/groups", { name: "Nope" });
    expect(denied.status).toBe(403);
    expect((await readJson(denied)).error.code).toBe("forbidden");
    expect((await createGroup(admin, { name: "Admin's Group" })).myRole).toBe("admin");
    expect((await api(admin, "/api/admin/settings", { groupCreation: "everyone" }, "PUT")).status).toBe(200);
    expect((await createGroup(user, { name: "Book Club" })).myRole).toBe("admin");
  });

  test("a token needs the write scope, and an administrator's token needs the admin scope for admin-only creation", async () => {
    t = await testApp();
    const reader = t.user({ role: "admin", scopes: ["read", "admin"] });
    expect((await api(reader, "/api/groups", { name: "x" })).status).toBe(403);
    const full = t.user({ role: "admin" });
    expect((await api(full, "/api/admin/settings", { groupCreation: "admins" }, "PUT")).status).toBe(200);
    const adminWithoutScope = t.user({ role: "admin", scopes: ["read", "write"] });
    expect((await api(adminWithoutScope, "/api/groups", { name: "Needs scope" })).status).toBe(403);
    expect((await api(full, "/api/groups", { name: "Fine" })).status).toBe(201);
    expect((await t.request("/api/groups", { method: "POST", headers: { Origin: "http://127.0.0.1:3999" }, body: JSON.stringify({ name: "Anon" }) })).status).toBe(401);
  });

  test("slugs: derived from the name and made unique, or chosen and validated", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    expect((await createGroup(admin, { name: "Design Team" })).slug).toBe("design-team");
    expect((await createGroup(admin, { name: "Design Team" })).slug).toBe("design-team-2");
    expect((await createGroup(admin, { name: "Ünïcode Crew" })).slug).toBe("unicode-crew");
    expect((await createGroup(admin, { name: "Admin" })).slug).toBe("admin-group"); // "admin" is reserved
    expect((await createGroup(admin, { name: "Chosen", slug: "my-slug" })).slug).toBe("my-slug");
    expect((await createGroup(admin, { name: "Cased", slug: "  Mixed-Case  " })).slug).toBe("mixed-case"); // namespaces are lowercase
    expect((await createGroup(admin, { name: "123e4567-e89b-12d3-a456-426614174000" })).slug).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/); // never ID-shaped

    const taken = await api(admin, "/api/groups", { name: "Other", slug: "my-slug" });
    expect(taken.status).toBe(409);
    expect((await readJson(taken)).error.code).toBe("conflict");
    for (const slug of ["a", "has space", "double--dash", "-lead", "trail-", "admin", "me", "groups", "settings", "x".repeat(40), "123e4567-e89b-12d3-a456-426614174000", "ünï"]) {
      const bad = await api(admin, "/api/groups", { name: "Bad", slug });
      expect(bad.status, slug).toBe(400);
    }
    expect((await api(admin, "/api/groups", { name: "" })).status).toBe(400);
    expect((await api(admin, "/api/groups", { name: "n", description: "d".repeat(1001) })).status).toBe(400);
    expect((await api(admin, "/api/groups", { name: "n", extra: true })).status).toBe(400);
    expect((await api(admin, "/api/groups", {})).status).toBe(400);
  });

  test("a slug cannot be a user's handle, and a handle cannot be a group's slug", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", handle: "boss" });
    t.user({ handle: "maria" });
    for (const slug of ["maria", "MARIA", "boss"]) {
      const res = await api(admin, "/api/groups", { name: "Collides", slug });
      expect(res.status, slug).toBe(409);
      expect((await readJson(res)).error.code).toBe("conflict");
    }
    // A derived slug steps around a user's namespace instead of failing.
    expect((await createGroup(admin, { name: "Maria" })).slug).toBe("maria-2");
    expect((await createGroup(admin, { name: "Team" })).slug).toBe("team");
    // The other direction: a user cannot take the namespace of a group.
    expect((await api(t.user({ handle: "mover" }), "/api/me", { handle: "team" }, "PATCH")).status).toBe(409);
    expect((await api(admin, "/api/admin/users", { name: "T", email: "t@example.com", handle: "team", role: "user" })).status).toBe(409);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM namespaces WHERE path = 'team'").get()).toEqual({ n: 1 });
  });

  test("two concurrent creations of the same slug produce one group", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const results = await Promise.all([1, 2, 3].map(() => api(admin, "/api/groups", { name: "Race", slug: "the-race" })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM groups WHERE slug = 'the-race'").get()).toEqual({ n: 1 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM namespaces WHERE path = 'the-race'").get()).toEqual({ n: 1 });
  });
});

describe("seeing groups", () => {
  test("lists the caller's groups, and every group with scope=all", async () => {
    t = await testApp();
    const alice = t.user();
    const bob = t.user();
    t.group({ name: "Zebra", admin: alice });
    t.group({ name: "Alpha", admin: bob });
    t.group({ name: "Mid", admin: bob, members: [[alice, "read"]] });

    const own = await readJson(await api(alice, "/api/groups"));
    expect(Array.isArray(own)).toBe(true);
    expect(own.map((g: any) => [g.slug, g.myRole])).toEqual([["mid", "read"], ["zebra", "admin"]]);
    expect(own[0].memberCount).toBe(2);
    expect(own[1].memberCount).toBe(1);

    const mine = await readJson(await api(alice, "/api/groups?scope=mine"));
    expect(mine).toEqual(own);
    const all = await readJson(await api(alice, "/api/groups?scope=all"));
    expect(all.map((g: any) => [g.slug, g.myRole])).toEqual([["alpha", null], ["mid", "read"], ["zebra", "admin"]]);
    expect((await api(alice, "/api/groups?scope=everything")).status).toBe(400);
    expect((await t.request("/api/groups")).status).toBe(401);
    expect((await asSession(t, alice, "/api/groups?scope=all")).status).toBe(200);
  });

  test("filters by name or slug", async () => {
    t = await testApp();
    const user = t.user();
    t.group({ name: "Platform Team", slug: "platform" });
    t.group({ name: "Data", slug: "data-eng" });
    t.group({ name: "100%_odd", slug: "odd-one" });
    const find = async (q: string) => (await readJson(await api(user, `/api/groups?scope=all&q=${encodeURIComponent(q)}`))).map((g: any) => g.slug);
    expect(await find("plat")).toEqual(["platform"]);
    expect(await find("eng")).toEqual(["data-eng"]);
    expect(await find("TEAM")).toEqual(["platform"]);
    expect(await find("%")).toEqual(["odd-one"]); // a literal percent sign, not a wildcard
    expect(await find("nope")).toEqual([]);
  });

  test("group pages are public: anybody can read the group, but only signed-in callers see its members", async () => {
    t = await testApp();
    const owner = t.user({ name: "Olive" });
    const reader = t.user({ name: "Vic" });
    const outsider = t.user();
    const group = t.group({ name: "Secret Club", slug: "secret-club", admin: owner, members: [[reader, "read"]] });

    for (const key of [group.id, "secret-club", "SECRET-CLUB", group.id.toUpperCase()]) {
      const detail = await readJson(await api(outsider, `/api/groups/${key}`));
      expect(detail.group).toMatchObject({ id: group.id, slug: "secret-club", name: "Secret Club", myRole: null, memberCount: 2 });
      expect(detail.members.map((m: any) => [m.user.name, m.role])).toEqual([["Olive", "admin"], ["Vic", "read"]]);
      expect(detail.members[0]).toEqual({ user: { id: owner.user.id, name: "Olive", handle: owner.user.handle }, role: "admin", addedAt: expect.any(String) });
    }
    expect((await readJson(await api(reader, "/api/groups/secret-club"))).group.myRole).toBe("read");

    const anonymous = await t.request("/api/groups/secret-club");
    expect(anonymous.status).toBe(200);
    const anon = await readJson(anonymous);
    expect(anon.group).toMatchObject({ slug: "secret-club", myRole: null, memberCount: 2 });
    expect(anon.members).toEqual([]);
    expect((await t.request(`/api/groups/${group.id}`)).status).toBe(200);
    expect((await api(outsider, "/api/groups/no-such-group")).status).toBe(404);
    expect((await t.request("/api/groups/no-such-group")).status).toBe(404);
    expect((await api(outsider, "/api/groups/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    // A token without the read scope cannot even look.
    expect((await api(t.user({ scopes: ["write"] }), "/api/groups/secret-club")).status).toBe(403);
  });

  test("repoCount counts the repositories in the group's namespace that the caller can see", async () => {
    t = await testApp();
    const owner = t.user();
    const member = t.user();
    const outsider = t.user();
    const admin = t.user({ role: "admin" });
    const group = t.group({ name: "Shipyard", slug: "shipyard", admin: owner, members: [[member, "read"]] });
    await t.repo({ owner: group, name: "secret", visibility: "private", createdBy: owner });
    await t.repo({ owner: group, name: "inside", visibility: "internal", createdBy: owner });
    await t.repo({ owner: group, name: "open", visibility: "public", createdBy: owner });
    const count = async (who: TestUser | null) => (await readJson(who ? await api(who, "/api/groups/shipyard") : await t.request("/api/groups/shipyard"))).group.repoCount;
    expect(await count(owner)).toBe(3);
    expect(await count(member)).toBe(3);
    expect(await count(admin)).toBe(3);
    expect(await count(outsider)).toBe(2); // internal + public
    expect(await count(null)).toBe(1); // public only
  });
});

describe("changing a group", () => {
  test("group admins and administrators rename it and change its description; others may not", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const maintainer = t.user();
    const outsider = t.user();
    const group = t.group({ name: "Old Name", slug: "old-name", admin: owner, members: [[maintainer, "maintain"]] });

    const renamed = await api(owner, "/api/groups/old-name", { name: "New Name", description: "  Now with words  " }, "PATCH");
    expect(renamed.status).toBe(200);
    expect(await readJson(renamed)).toMatchObject({ id: group.id, slug: "old-name", name: "New Name", description: "Now with words", myRole: "admin" });
    expect((await api(admin, `/api/groups/${group.id}`, { description: "By an administrator" }, "PATCH")).status).toBe(200);
    expect((await readJson(await api(admin, `/api/groups/${group.id}`, {}, "PATCH"))).myRole).toBeNull(); // viewer-specific

    for (const who of [maintainer, outsider]) {
      const denied = await api(who, "/api/groups/old-name", { name: "Hijacked" }, "PATCH");
      expect(denied.status).toBe(403);
    }
    expect((await t.request("/api/groups/old-name", { method: "PATCH", headers: { Origin: "http://127.0.0.1:3999" }, body: "{}" })).status).toBe(401);
    expect((await api(owner, "/api/groups/nope", { name: "x" }, "PATCH")).status).toBe(404);
    expect((await api(owner, "/api/groups/old-name", { name: "" }, "PATCH")).status).toBe(400);
    expect((await api(owner, "/api/groups/old-name", { description: "d".repeat(1001) }, "PATCH")).status).toBe(400);
    expect((await api(owner, "/api/groups/old-name", { id: "x" }, "PATCH")).status).toBe(400);
    expect((await readJson(await api(owner, "/api/groups/old-name"))).group.name).toBe("New Name");
    const entries = t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'group.update' ORDER BY id").all() as { details: string }[];
    expect(JSON.parse(entries[0]!.details)).toEqual({ changes: { name: { from: "Old Name", to: "New Name" }, description: { from: "", to: "Now with words" } } });
  });

  test("an administrator's token needs the admin scope to manage groups it is not a group admin of", async () => {
    t = await testApp();
    const owner = t.user();
    const adminWithoutScope = t.user({ role: "admin", scopes: ["read", "write"] });
    t.group({ name: "Theirs", slug: "theirs", admin: owner });
    expect((await api(adminWithoutScope, "/api/groups/theirs", { name: "Mine now" }, "PATCH")).status).toBe(403);
    expect((await api(adminWithoutScope, "/api/groups/theirs", { confirm: "theirs" }, "DELETE")).status).toBe(403);
  });

  test("renaming the slug moves the namespace and the repositories' URLs; the old slug is free", async () => {
    t = await testApp();
    const owner = t.user();
    const group = t.group({ name: "Movers", slug: "movers", admin: owner });
    const one = await t.repo({ owner: group, name: "one", visibility: "private", createdBy: owner });
    const two = await t.repo({ owner: group, name: "two", visibility: "public", createdBy: owner });
    expect(findRepo(t.ctx.db, "movers", "one")?.id).toBe(one.id);

    const res = await api(owner, "/api/groups/movers", { slug: "Shakers" }, "PATCH");
    expect(res.status).toBe(200);
    expect((await readJson(res)).slug).toBe("shakers");
    expect(t.ctx.db.query("SELECT slug FROM groups WHERE id = ?").get(group.id)).toEqual({ slug: "shakers" });
    expect(t.ctx.db.query("SELECT path, kind FROM namespaces WHERE group_id = ?").get(group.id)).toEqual({ path: "shakers", kind: "group" });
    // The repositories' URLs follow the new name; the old URLs stop resolving.
    expect(findRepo(t.ctx.db, "shakers", "one")?.id).toBe(one.id);
    expect(findRepo(t.ctx.db, "SHAKERS", "Two.git")?.id).toBe(two.id);
    expect(findRepo(t.ctx.db, "movers", "one")).toBeNull();
    expect(reposExist(one.id, two.id)).toBe(true); // nothing moves on disk
    // The group is found by its new slug and by ID, not by the old slug.
    expect((await api(owner, "/api/groups/shakers")).status).toBe(200);
    expect((await api(owner, `/api/groups/${group.id}`)).status).toBe(200);
    expect((await api(owner, "/api/groups/movers")).status).toBe(404);
    // Access is unchanged: the role of the group's members is by group, not by name.
    expect((await readJson(await api(owner, "/api/groups/shakers"))).group.repoCount).toBe(2);
    // The old namespace is free again, for a user or for a group.
    expect((await createGroup(owner, { name: "Reuse", slug: "movers" })).slug).toBe("movers");
    const entry = t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'group.update'").get() as { details: string };
    expect(JSON.parse(entry.details)).toEqual({ changes: { slug: { from: "movers", to: "shakers" } } });
  });

  test("a slug that is taken by a group or a user is a conflict; invalid ones are rejected; the same slug is a no-op", async () => {
    t = await testApp();
    const owner = t.user({ handle: "olga" });
    t.user({ handle: "taken-user" });
    t.group({ name: "Mine", slug: "mine", admin: owner });
    t.group({ name: "Other", slug: "other" });
    expect((await api(owner, "/api/groups/mine", { slug: "other" }, "PATCH")).status).toBe(409);
    expect((await api(owner, "/api/groups/mine", { slug: "Taken-User" }, "PATCH")).status).toBe(409);
    expect((await api(owner, "/api/groups/mine", { slug: "olga" }, "PATCH")).status).toBe(409); // the caller's own handle, too
    for (const slug of ["a", "admin", "has space", "-x-", "123e4567-e89b-12d3-a456-426614174000"]) expect((await api(owner, "/api/groups/mine", { slug }, "PATCH")).status, slug).toBe(400);
    expect((await api(owner, "/api/groups/mine", { slug: "mine" }, "PATCH")).status).toBe(200);
    expect((await api(owner, "/api/groups/mine", { slug: "MINE" }, "PATCH")).status).toBe(200);
    expect(t.ctx.db.query("SELECT slug FROM groups WHERE name = 'Mine'").get()).toEqual({ slug: "mine" });
    // A failed rename applies nothing of the same request.
    expect((await api(owner, "/api/groups/mine", { name: "Renamed anyway", slug: "other" }, "PATCH")).status).toBe(409);
    expect(t.ctx.db.query("SELECT name FROM groups WHERE slug = 'mine'").get()).toEqual({ name: "Mine" });
  });
});

describe("deleting groups", () => {
  test("a group admin deletes the group with its slug as confirmation, and every repository goes with it", async () => {
    t = await testApp();
    const owner = t.user();
    const member = t.user();
    const bystander = t.user({ handle: "bystander" });
    const group = t.group({ name: "Doomed", slug: "doomed", admin: owner, members: [[member, "write"]] });
    const repoA = await t.repo({ owner: group, name: "a", visibility: "private", init: true, createdBy: owner });
    const repoB = await t.repo({ owner: group, name: "b", visibility: "public", createdBy: owner });
    const fork = await t.repo({ owner: bystander, name: "a-fork", visibility: "public", forkOf: repoB });
    // A repository elsewhere that was shared with the group: only the share disappears.
    const shared = await t.repo({ owner: bystander, name: "shared", visibility: "private" });
    t.ctx.db.query("INSERT INTO repo_group_shares (repo_id, group_id, role, added_at) VALUES (?, ?, 'write', ?)").run(shared.id, group.id, new Date().toISOString());
    const deleting: string[] = [];
    t.ctx.events.on("repo.deleting", (e) => void deleting.push(e.repoId));
    expect(reposExist(repoA.id, repoB.id)).toBe(true);

    expect((await api(owner, "/api/groups/doomed", {}, "DELETE")).status).toBe(400); // confirmation missing
    expect((await api(owner, "/api/groups/doomed", { confirm: "Doomed" }, "DELETE")).status).toBe(400); // exact slug
    expect((await api(owner, "/api/groups/doomed", { confirm: "other" }, "DELETE")).status).toBe(400);
    expect((await api(member, "/api/groups/doomed", { confirm: "doomed" }, "DELETE")).status).toBe(403); // not a group admin
    expect(getRepo(t.ctx.db, repoA.id)).not.toBeNull();

    const res = await api(owner, "/api/groups/doomed", { confirm: "doomed" }, "DELETE");
    expect(res.status).toBe(204);
    expect(deleting.sort()).toEqual([repoA.id, repoB.id].sort());
    // Repositories: rows and bare repositories are gone.
    expect(getRepo(t.ctx.db, repoA.id)).toBeNull();
    expect(getRepo(t.ctx.db, repoB.id)).toBeNull();
    expect(reposExist(repoA.id, repoB.id)).toBe(false);
    // The group, its namespace, memberships and shares are gone; unrelated repositories remain, forks lose their parent.
    expect(t.ctx.db.query("SELECT count(*) AS n FROM groups WHERE id = ?").get(group.id)).toEqual({ n: 0 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM namespaces WHERE path = 'doomed'").get()).toEqual({ n: 0 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM group_members WHERE group_id = ?").get(group.id)).toEqual({ n: 0 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM repo_group_shares WHERE group_id = ?").get(group.id)).toEqual({ n: 0 });
    expect(getRepo(t.ctx.db, shared.id)).not.toBeNull();
    expect(getRepo(t.ctx.db, fork.id)?.fork_of_id).toBeNull();
    expect((await api(owner, "/api/groups/doomed")).status).toBe(404);
    expect(auditActions(t)).toContain("group.delete");
    const entry = t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'group.delete'").get() as { details: string };
    expect(JSON.parse(entry.details)).toMatchObject({ slug: "doomed", name: "Doomed", repositories: 2 });
    // The slug is free again.
    expect((await createGroup(owner, { name: "Phoenix", slug: "doomed" })).slug).toBe("doomed");
  });

  test("an administrator deletes any group; non-members and other members cannot", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const outsider = t.user();
    t.group({ name: "Target", slug: "target", admin: owner });
    expect((await api(outsider, "/api/groups/target", { confirm: "target" }, "DELETE")).status).toBe(403);
    expect((await t.request("/api/groups/target", { method: "DELETE", headers: { Origin: "http://127.0.0.1:3999" }, body: JSON.stringify({ confirm: "target" }) })).status).toBe(401);
    expect((await api(admin, "/api/groups/target", { confirm: "target" }, "DELETE")).status).toBe(204);
    expect((await api(admin, "/api/groups/target", { confirm: "target" }, "DELETE")).status).toBe(404);
  });

  test("deleting an empty group, and a user's own namespace is untouched", async () => {
    t = await testApp();
    const owner = t.user({ handle: "olive" });
    const mine = await t.repo({ owner, name: "mine", visibility: "private" });
    t.group({ name: "Empty", slug: "empty", admin: owner });
    expect((await api(owner, "/api/groups/empty", { confirm: "empty" }, "DELETE")).status).toBe(204);
    expect(getRepo(t.ctx.db, mine.id)).not.toBeNull();
    expect(t.ctx.db.query("SELECT count(*) AS n FROM namespaces WHERE path = 'olive'").get()).toEqual({ n: 1 });
  });
});

describe("members", () => {
  test("group admins add members with a role and change it; the response is the member", async () => {
    t = await testApp();
    const owner = t.user({ name: "Olive" });
    const member = t.user({ name: "Mo", handle: "mo" });
    const group = t.group({ name: "Crew", slug: "crew", admin: owner });
    for (const role of ["read", "write", "maintain", "admin"] as const) {
      const res = await api(owner, `/api/groups/crew/members/${member.user.id}`, { role }, "PUT");
      expect(res.status).toBe(200);
      expect(await readJson(res)).toEqual({ user: { id: member.user.id, name: "Mo", handle: "mo" }, role, addedAt: expect.any(String) });
      expect(roleOf(group.id, member.user.id)).toBe(role);
    }
    await api(owner, `/api/groups/crew/members/${member.user.id}`, { role: "write" }, "PUT");
    // By ID or by handle; the ID of the group may stand for its slug.
    const other = t.user({ handle: "other-one" });
    expect((await api(owner, `/api/groups/${group.id}/members/other-one`, { role: "read" }, "PUT")).status).toBe(200);
    expect(roleOf(group.id, other.user.id)).toBe("read");
    expect(auditActions(t)).toEqual(["group.member.add", "group.member.update", "group.member.update", "group.member.update", "group.member.update", "group.member.add"]);
    // Re-setting the same role changes nothing and is not audited.
    const before = auditActions(t).length;
    expect((await api(owner, `/api/groups/crew/members/${member.user.id}`, { role: "write" }, "PUT")).status).toBe(200);
    expect(auditActions(t)).toHaveLength(before);
  });

  test("the member list and counts follow, with admins first", async () => {
    t = await testApp();
    const owner = t.user({ name: "Zed Admin" });
    const a = t.user({ name: "Anna" });
    const b = t.user({ name: "Bo" });
    t.group({ name: "Crew", slug: "crew", admin: owner });
    await api(owner, `/api/groups/crew/members/${b.user.id}`, { role: "read" }, "PUT");
    await api(owner, `/api/groups/crew/members/${a.user.id}`, { role: "maintain" }, "PUT");
    const detail = await readJson(await api(owner, "/api/groups/crew"));
    expect(detail.group.memberCount).toBe(3);
    expect(detail.members.map((m: any) => [m.user.name, m.role])).toEqual([["Zed Admin", "admin"], ["Anna", "maintain"], ["Bo", "read"]]);
  });

  test("only group admins and administrators manage members", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const maintainer = t.user();
    const writer = t.user();
    const outsider = t.user();
    const target = t.user();
    const group = t.group({ name: "Crew", slug: "crew", admin: owner, members: [[maintainer, "maintain"], [writer, "write"]] });
    for (const who of [maintainer, writer, outsider]) {
      expect((await api(who, `/api/groups/crew/members/${target.user.id}`, { role: "read" }, "PUT")).status).toBe(403);
      expect((await api(who, `/api/groups/crew/members/${writer.user.id}`, undefined, "DELETE")).status).toBe(who === writer ? 204 : 403);
    }
    expect(roleOf(group.id, target.user.id)).toBeNull();
    // An administrator who is not a member manages any group.
    expect((await api(admin, `/api/groups/crew/members/${target.user.id}`, { role: "write" }, "PUT")).status).toBe(200);
    expect(roleOf(group.id, target.user.id)).toBe("write");
    expect((await api(admin, `/api/groups/crew/members/${target.user.id}`, undefined, "DELETE")).status).toBe(204);
    // Anonymous callers and tokens without write are refused.
    expect((await t.request(`/api/groups/crew/members/${target.user.id}`, { method: "PUT", headers: { Origin: "http://127.0.0.1:3999" }, body: JSON.stringify({ role: "read" }) })).status).toBe(401);
    expect((await api(t.user({ scopes: ["read"] }), `/api/groups/crew/members/${target.user.id}`, { role: "read" }, "PUT")).status).toBe(403);
  });

  test("validates the role and the user", async () => {
    t = await testApp();
    const owner = t.user();
    const target = t.user();
    t.group({ name: "Crew", slug: "crew", admin: owner });
    for (const role of ["owner", "editor", "viewer", "", null, undefined]) expect((await api(owner, `/api/groups/crew/members/${target.user.id}`, { role }, "PUT")).status, String(role)).toBe(400);
    expect((await api(owner, `/api/groups/crew/members/${target.user.id}`, {}, "PUT")).status).toBe(400);
    expect((await api(owner, `/api/groups/crew/members/${target.user.id}`, { role: "read", extra: 1 }, "PUT")).status).toBe(400);
    expect((await api(owner, "/api/groups/crew/members/nobody", { role: "read" }, "PUT")).status).toBe(404);
    expect((await api(owner, "/api/groups/crew/members/00000000-0000-4000-8000-000000000000", { role: "read" }, "PUT")).status).toBe(404);
    expect((await api(owner, `/api/groups/nope/members/${target.user.id}`, { role: "read" }, "PUT")).status).toBe(404);
    const disabled = createUser(t.ctx.db, { email: "off@example.com", name: "Off", role: "user", status: "disabled" });
    const refused = await api(owner, `/api/groups/crew/members/${disabled.id}`, { role: "read" }, "PUT");
    expect(refused.status).toBe(409);
    // Invited users may be given a role ahead of their first sign-in.
    const invited = createUser(t.ctx.db, { email: "soon@example.com", name: "Soon", role: "user", status: "invited" });
    expect((await api(owner, `/api/groups/crew/members/${invited.id}`, { role: "write" }, "PUT")).status).toBe(200);
  });

  test("a group always keeps an admin: demoting, removing or leaving as the last admin is a conflict, for everyone", async () => {
    t = await testApp();
    const instanceAdmin = t.user({ role: "admin" });
    const owner = t.user();
    const second = t.user();
    const group = t.group({ name: "Crew", slug: "crew", admin: owner });

    for (const [who, label] of [[owner, "group admin"], [instanceAdmin, "instance administrator"]] as const) {
      const demote = await api(who, `/api/groups/crew/members/${owner.user.id}`, { role: "write" }, "PUT");
      expect(demote.status, `demote by ${label}`).toBe(409);
      expect((await readJson(demote)).error.code).toBe("conflict");
      expect((await api(who, `/api/groups/crew/members/${owner.user.id}`, undefined, "DELETE")).status, `remove by ${label}`).toBe(409);
    }
    expect((await api(owner, `/api/groups/crew/members/${owner.user.id}`, undefined, "DELETE")).status).toBe(409); // leaving
    expect(roleOf(group.id, owner.user.id)).toBe("admin");

    // Promoting someone else makes the first admin free to go.
    expect((await api(owner, `/api/groups/crew/members/${second.user.id}`, { role: "admin" }, "PUT")).status).toBe(200);
    expect((await api(owner, `/api/groups/crew/members/${owner.user.id}`, { role: "read" }, "PUT")).status).toBe(200);
    // ... but now `second` is the last admin.
    expect((await api(second, `/api/groups/crew/members/${second.user.id}`, undefined, "DELETE")).status).toBe(409);
    expect((await api(instanceAdmin, `/api/groups/crew/members/${second.user.id}`, { role: "maintain" }, "PUT")).status).toBe(409);
    expect((await api(owner, `/api/groups/crew/members/${second.user.id}`, { role: "read" }, "PUT")).status).toBe(403); // `owner` is only a reader now
    expect(roleOf(group.id, second.user.id)).toBe("admin");
    // An administrator can still put an admin in, and then the other may go.
    expect((await api(instanceAdmin, `/api/groups/crew/members/${owner.user.id}`, { role: "admin" }, "PUT")).status).toBe(200);
    expect((await api(second, `/api/groups/crew/members/${second.user.id}`, undefined, "DELETE")).status).toBe(204);
  });

  test("two concurrent demotions of the two admins leave one", async () => {
    t = await testApp();
    const a = t.user();
    const b = t.user();
    const group = t.group({ name: "Crew", slug: "crew", admin: a, members: [[b, "admin"]] });
    const results = await Promise.all([api(a, `/api/groups/crew/members/${a.user.id}`, { role: "read" }, "PUT"), api(b, `/api/groups/crew/members/${b.user.id}`, { role: "read" }, "PUT")]);
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM group_members WHERE group_id = ? AND role = 'admin'").get(group.id)).toEqual({ n: 1 });
  });

  test("a member may leave at any time (non-admins freely); others cannot remove them without being admin", async () => {
    t = await testApp();
    const owner = t.user();
    const member = t.user();
    const other = t.user();
    const group = t.group({ name: "Crew", slug: "crew", admin: owner, members: [[member, "write"], [other, "read"]] });
    expect((await api(member, `/api/groups/crew/members/${other.user.id}`, undefined, "DELETE")).status).toBe(403);
    const left = await api(member, `/api/groups/crew/members/${member.user.id}`, undefined, "DELETE");
    expect(left.status).toBe(204);
    expect(roleOf(group.id, member.user.id)).toBeNull();
    // Leaving a group one is not in (or removing a stranger) is a 404, not a silent success.
    expect((await api(member, `/api/groups/crew/members/${member.user.id}`, undefined, "DELETE")).status).toBe(404);
    expect((await api(owner, `/api/groups/crew/members/${member.user.id}`, undefined, "DELETE")).status).toBe(404);
    expect((await api(owner, "/api/groups/crew/members/nobody", undefined, "DELETE")).status).toBe(404);
    expect((await api(owner, `/api/groups/crew/members/${other.user.id}`, undefined, "DELETE")).status).toBe(204);
    const entries = t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'group.member.remove' ORDER BY id").all() as { details: string }[];
    expect(entries.map((e) => JSON.parse(e.details).self)).toEqual([true, false]);
    // The removed member loses what the membership gave: they are no longer listed.
    expect((await readJson(await api(owner, "/api/groups/crew"))).members.map((m: any) => m.user.id)).toEqual([owner.user.id]);
    expect((await readJson(await api(member, "/api/me"))).groups).toEqual([]);
  });

  test("a member's role is the role on every repository in the group's namespace, at once", async () => {
    t = await testApp();
    const owner = t.user();
    const member = t.user();
    const group = t.group({ name: "Crew", slug: "crew", admin: owner });
    const repo = await t.repo({ owner: group, name: "service", visibility: "private", createdBy: owner });
    const { repoAccess } = await import("../access");
    const as = (u: TestUser) => ({ kind: "user", user: u.user }) as const;
    expect(repoAccess(t.ctx.db, as(member), repo).level).toBeNull();
    await api(owner, `/api/groups/crew/members/${member.user.id}`, { role: "write" }, "PUT");
    expect(repoAccess(t.ctx.db, as(member), repo)).toEqual({ role: "write", level: "write" });
    await api(owner, `/api/groups/crew/members/${member.user.id}`, { role: "maintain" }, "PUT");
    expect(repoAccess(t.ctx.db, as(member), repo).role).toBe("maintain");
    await api(member, `/api/groups/crew/members/${member.user.id}`, undefined, "DELETE");
    expect(repoAccess(t.ctx.db, as(member), repo).level).toBeNull();
  });
});
