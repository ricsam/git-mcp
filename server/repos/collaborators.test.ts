/** Collaborators and group shares: who sees them, who may change them, and what changes for the people affected. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Collaborator, CollaboratorsResponse, Repository } from "../../shared/types";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { anonymousCaller, auditEntries, type Caller, del, get, patch, post, put, read } from "./testing";

let t: TestApp;
let anon: Caller;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, erin: TestUser, admin: TestUser;
let reader: TestUser, writer: TestUser, maintainer: TestUser, collabAdmin: TestUser;
let design: ReturnType<TestApp["group"]>, ops: ReturnType<TestApp["group"]>;
let counter = 0;

/** A fresh private repository of alice with a collaborator of every role. */
async function fresh(visibility: "private" | "internal" | "public" = "private"): Promise<RepoRow> {
  const repo = await t.repo({ owner: alice, name: `collab-${++counter}`, visibility });
  t.collaborator(repo, reader, "read");
  t.collaborator(repo, writer, "write");
  t.collaborator(repo, maintainer, "maintain");
  t.collaborator(repo, collabAdmin, "admin");
  return repo;
}
const url = (repo: RepoRow) => `/api/repos/alice/${repo.name}`;
const collabs = async (who: Caller, repo: RepoRow) => read<CollaboratorsResponse>(await get(who, `${url(repo)}/collaborators`));
const roleOf = async (who: Caller, repo: RepoRow) => (await read<Repository>(await get(who, url(repo)))).permissions.role;

beforeAll(async () => {
  t = await testApp();
  anon = anonymousCaller(t);
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  erin = t.user({ name: "Erin", handle: "erin" });
  admin = t.user({ name: "Root", handle: "root-admin", role: "admin" });
  reader = t.user({ name: "Reader", handle: "reader" });
  writer = t.user({ name: "Writer", handle: "writer" });
  maintainer = t.user({ name: "Maintainer", handle: "maintainer" });
  collabAdmin = t.user({ name: "Collab Admin", handle: "collab-admin" });
  design = t.group({ name: "Design", slug: "design", admin: carol, members: [[dave, "read"], [erin, "write"]] });
  ops = t.group({ name: "Ops", slug: "ops", admin: carol });
});

afterAll(() => t.cleanup());

describe("GET /api/repos/:owner/:repo/collaborators", () => {
  test("lists people, groups and pending invitations, without email addresses", async () => {
    const repo = await fresh();
    await put(alice, `${url(repo)}/collaborators/groups/design`, { role: "write" });
    const invitation = await read(await post(alice, `${url(repo)}/invitations`, { user: "bob", role: "read" }));
    const response = await collabs(alice, repo);
    expect(response.collaborators.map((c) => (c.kind === "user" ? `user:${c.user.handle}:${c.role}` : `group:${c.group.slug}:${c.role}`))).toEqual([
      "user:collab-admin:admin",
      "user:maintainer:maintain",
      "user:reader:read",
      "user:writer:write",
      "group:design:write",
    ]);
    const first = response.collaborators[0] as Extract<Collaborator, { kind: "user" }>;
    expect(first.user).toEqual({ id: collabAdmin.user.id, name: "Collab Admin", handle: "collab-admin" });
    expect(first.addedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(response.collaborators[4]).toMatchObject({ kind: "group", group: { id: design.id, slug: "design", name: "Design" } });
    expect(response.invitations).toHaveLength(1);
    expect(response.invitations[0]).toMatchObject({ id: invitation.id, role: "read", invitee: { handle: "bob" }, inviter: { handle: "alice" } });
    expect(JSON.stringify(response)).not.toContain("@example.com");
  });

  test("expired invitations are not listed", async () => {
    const repo = await fresh();
    await post(alice, `${url(repo)}/invitations`, { user: "bob", role: "read" });
    t.ctx.db.query("UPDATE repo_invitations SET expires_at = ? WHERE repo_id = ?").run("2020-01-01T00:00:00.000Z", repo.id);
    expect((await collabs(alice, repo)).invitations).toEqual([]);
  });

  test("maintainers and up may look; others may not", async () => {
    const repo = await fresh("public");
    for (const [who, status] of [
      [alice, 200], [admin, 200], [collabAdmin, 200], [maintainer, 200],
      [writer, 403], [reader, 403], [bob, 403],
    ] as [TestUser, number][])
      expect([who.user.handle, (await get(who, `${url(repo)}/collaborators`)).status]).toEqual([who.user.handle, status]);
    expect((await get(anon, `${url(repo)}/collaborators`)).status).toBe(401);
    const hidden = await fresh();
    expect((await get(bob, `${url(hidden)}/collaborators`)).status).toBe(404);
    expect((await get(anon, `${url(hidden)}/collaborators`)).status).toBe(404);
  });

  test("a group's maintainers and admins see them on the group's repositories", async () => {
    const repo = await t.repo({ owner: design, name: `grouped-${++counter}`, visibility: "private", createdBy: carol });
    const path = `/api/repos/design/${repo.name}/collaborators`;
    expect((await get(carol, path)).status).toBe(200);
    expect((await get(erin, path)).status).toBe(403); // write
    expect((await get(dave, path)).status).toBe(403); // read
    expect((await get(bob, path)).status).toBe(404);
  });
});

describe("PUT /api/repos/:owner/:repo/collaborators/users/:userId", () => {
  test("changes the role of an existing collaborator, by ID or handle", async () => {
    const repo = await fresh();
    expect(await roleOf(reader, repo)).toBe("read");
    const res = await put(alice, `${url(repo)}/collaborators/users/${reader.user.id}`, { role: "write" });
    expect(res.status).toBe(200);
    expect(await read(res)).toMatchObject({ kind: "user", user: { handle: "reader" }, role: "write" });
    expect(await roleOf(reader, repo)).toBe("write");
    expect((await put(alice, `${url(repo)}/collaborators/users/reader`, { role: "maintain" })).status).toBe(200);
    expect(await roleOf(reader, repo)).toBe("maintain");
    expect((await put(collabAdmin, `${url(repo)}/collaborators/users/reader`, { role: "read" })).status).toBe(200);
    expect(await roleOf(reader, repo)).toBe("read");
    const entries = auditEntries(t, "repo.collaborator.update").filter((e) => e.target_id === repo.id);
    expect(entries).toHaveLength(3);
    expect(entries[0]!.details).toMatchObject({ handle: "reader", from: "maintain", to: "read" });
  });

  test("an unchanged role is not audited again", async () => {
    const repo = await fresh();
    await put(alice, `${url(repo)}/collaborators/users/reader`, { role: "read" });
    expect(auditEntries(t, "repo.collaborator.update").filter((e) => e.target_id === repo.id)).toEqual([]);
  });

  test("new people are invited, not added: unknown collaborators are not found", async () => {
    const repo = await fresh();
    const res = await put(alice, `${url(repo)}/collaborators/users/${bob.user.id}`, { role: "read" });
    expect(res.status).toBe(404);
    expect((await read(res)).error.message).toContain("invite");
    expect((await put(alice, `${url(repo)}/collaborators/users/nobody-at-all`, { role: "read" })).status).toBe(404);
    expect((await put(alice, `${url(repo)}/collaborators/users/reader@example.com`, { role: "read" })).status).toBe(404); // no emails in paths
    expect((await put(alice, `${url(repo)}/collaborators/users/${alice.user.id}`, { role: "read" })).status).toBe(404); // the owner holds no row
    expect(await roleOf(bob, await t.repo({ owner: alice, name: `untouched-${++counter}`, visibility: "internal" }))).toBeNull();
  });

  test("the role must be valid", async () => {
    const repo = await fresh();
    for (const body of [{}, { role: "owner" }, { role: "nobody" }, { role: "read", extra: true }, { role: 1 }])
      expect([JSON.stringify(body), (await put(alice, `${url(repo)}/collaborators/users/reader`, body)).status]).toEqual([JSON.stringify(body), 400]);
  });

  test("needs admin, a signed-in caller with the write scope, and an unarchived repository", async () => {
    const repo = await fresh("public");
    for (const who of [reader, writer, maintainer, bob])
      expect([who.user.handle, (await put(who, `${url(repo)}/collaborators/users/reader`, { role: "write" })).status]).toEqual([who.user.handle, 403]);
    expect((await put(anon, `${url(repo)}/collaborators/users/reader`, { role: "write" })).status).toBe(401);
    const readOnly = t.user({ handle: "ro-collab", scopes: ["read"] });
    const mine = await t.repo({ owner: readOnly, name: "ro-repo", visibility: "private" });
    t.collaborator(mine, bob, "read");
    expect((await put(readOnly, "/api/repos/ro-collab/ro-repo/collaborators/users/bob", { role: "write" })).status).toBe(403);
    await patch(alice, url(repo), { archived: true });
    expect((await put(alice, `${url(repo)}/collaborators/users/reader`, { role: "write" })).status).toBe(403);
    const hidden = await fresh();
    expect((await put(bob, `${url(hidden)}/collaborators/users/reader`, { role: "write" })).status).toBe(404);
  });
});

describe("DELETE /api/repos/:owner/:repo/collaborators/users/:userId", () => {
  test("administrators remove collaborators; they lose access at once", async () => {
    const repo = await fresh();
    expect((await get(reader, url(repo))).status).toBe(200);
    expect((await del(alice, `${url(repo)}/collaborators/users/${reader.user.id}`)).status).toBe(204);
    expect((await get(reader, url(repo))).status).toBe(404);
    expect((await del(collabAdmin, `${url(repo)}/collaborators/users/writer`)).status).toBe(204);
    expect((await get(writer, url(repo))).status).toBe(404);
    expect((await del(admin, `${url(repo)}/collaborators/users/maintainer`)).status).toBe(204);
    const entries = auditEntries(t, "repo.collaborator.remove").filter((e) => e.target_id === repo.id);
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.details!.handle).sort()).toEqual(["maintainer", "reader", "writer"]);
    expect(entries.every((e) => e.details!.self === false)).toBe(true);
  });

  test("a collaborator can always remove themself, whatever their role", async () => {
    for (const [who, handle] of [[reader, "reader"], [writer, "writer"], [maintainer, "maintainer"], [collabAdmin, "collab-admin"]] as [TestUser, string][]) {
      const repo = await fresh();
      expect([handle, (await del(who, `${url(repo)}/collaborators/users/${who.user.id}`)).status]).toEqual([handle, 204]);
      expect((await get(who, url(repo))).status).toBe(404);
      expect(auditEntries(t, "repo.collaborator.remove")[0]!.details).toMatchObject({ handle, self: true });
    }
  });

  test("anyone else needs admin; strangers and unknown people are not found", async () => {
    const repo = await fresh();
    for (const who of [reader, writer, maintainer]) {
      const res = await del(who, `${url(repo)}/collaborators/users/collab-admin`);
      expect([who.user.handle, res.status]).toEqual([who.user.handle, 403]);
    }
    expect((await get(collabAdmin, url(repo))).status).toBe(200);
    expect((await del(alice, `${url(repo)}/collaborators/users/bob`)).status).toBe(404); // not a collaborator
    expect((await del(alice, `${url(repo)}/collaborators/users/nobody`)).status).toBe(404);
    expect((await del(bob, `${url(repo)}/collaborators/users/reader`)).status).toBe(404); // bob cannot even see the repository
    expect((await del(anon, `${url(repo)}/collaborators/users/reader`)).status).toBe(404);
    const open = await fresh("public");
    expect((await del(anon, `${url(open)}/collaborators/users/reader`)).status).toBe(401);
    expect((await del(bob, `${url(open)}/collaborators/users/reader`)).status).toBe(403);
    expect((await del(bob, `${url(open)}/collaborators/users/${bob.user.id}`)).status).toBe(404); // bob is no collaborator
  });

  test("access can still be revoked on archived repositories", async () => {
    const repo = await fresh();
    await patch(alice, url(repo), { archived: true });
    expect((await del(alice, `${url(repo)}/collaborators/users/reader`)).status).toBe(204);
    expect((await del(writer, `${url(repo)}/collaborators/users/${writer.user.id}`)).status).toBe(204);
  });
});

describe("collaborators/groups/:groupIdOrSlug", () => {
  test("sharing gives every member of the group the role, by slug or ID; changing and removing work", async () => {
    const repo = await fresh();
    expect((await get(dave, url(repo))).status).toBe(404); // the private repository does not exist for dave yet

    const shared = await put(alice, `${url(repo)}/collaborators/groups/design`, { role: "read" });
    expect(shared.status).toBe(200);
    expect(await read(shared)).toMatchObject({ kind: "group", group: { id: design.id, slug: "design", name: "Design" }, role: "read" });
    expect(await roleOf(dave, repo)).toBe("read");
    expect(await roleOf(erin, repo)).toBe("read");
    expect((await get(bob, url(repo))).status).toBe(404); // only the group's members

    const changed = await put(collabAdmin, `${url(repo)}/collaborators/groups/${design.id}`, { role: "maintain" });
    expect(changed.status).toBe(200);
    expect(await roleOf(dave, repo)).toBe("maintain");
    expect((await collabs(alice, repo)).collaborators.filter((c) => c.kind === "group")).toHaveLength(1); // updated in place

    expect((await del(alice, `${url(repo)}/collaborators/groups/design`)).status).toBe(204);
    expect((await get(dave, url(repo))).status).toBe(404);
    expect(auditEntries(t, "repo.group_share.add")[0]).toMatchObject({ target_id: repo.id, details: { slug: "design", role: "read" } });
    expect(auditEntries(t, "repo.group_share.update")[0]).toMatchObject({ target_id: repo.id, details: { slug: "design", from: "read", to: "maintain" } });
    expect(auditEntries(t, "repo.group_share.remove")[0]).toMatchObject({ target_id: repo.id, details: { slug: "design", role: "maintain" } });
  });

  test("the highest role wins when someone has several", async () => {
    const repo = await fresh();
    await put(alice, `${url(repo)}/collaborators/groups/design`, { role: "write" });
    await put(alice, `${url(repo)}/collaborators/groups/ops`, { role: "admin" }); // carol administers ops
    t.collaborator(repo, carol, "read"); // and has a direct read role
    expect(await roleOf(carol, repo)).toBe("admin");
    expect(await roleOf(erin, repo)).toBe("write");
    t.collaborator(repo, erin, "maintain");
    expect(await roleOf(erin, repo)).toBe("maintain");
  });

  test("unknown groups, invalid roles, missing shares", async () => {
    const repo = await fresh();
    expect((await put(alice, `${url(repo)}/collaborators/groups/no-such-group`, { role: "read" })).status).toBe(404);
    expect((await put(alice, `${url(repo)}/collaborators/groups/design`, { role: "boss" })).status).toBe(400);
    expect((await del(alice, `${url(repo)}/collaborators/groups/design`)).status).toBe(404); // not shared
    expect((await del(alice, `${url(repo)}/collaborators/groups/no-such-group`)).status).toBe(404);
  });

  test("needs admin; changes need an unarchived repository, removals do not", async () => {
    const repo = await fresh("public");
    for (const who of [reader, writer, maintainer, bob])
      expect([who.user.handle, (await put(who, `${url(repo)}/collaborators/groups/design`, { role: "read" })).status]).toEqual([who.user.handle, 403]);
    expect((await put(anon, `${url(repo)}/collaborators/groups/design`, { role: "read" })).status).toBe(401);
    expect((await put(collabAdmin, `${url(repo)}/collaborators/groups/design`, { role: "read" })).status).toBe(200);
    for (const who of [reader, writer, maintainer]) expect((await del(who, `${url(repo)}/collaborators/groups/design`)).status).toBe(403);
    await patch(alice, url(repo), { archived: true });
    expect((await put(alice, `${url(repo)}/collaborators/groups/ops`, { role: "read" })).status).toBe(403);
    expect((await del(alice, `${url(repo)}/collaborators/groups/design`)).status).toBe(204);
  });

  test("a group can be a collaborator of repositories in its own namespace too", async () => {
    const repo = await t.repo({ owner: design, name: `own-${++counter}`, visibility: "private", createdBy: carol });
    // Members hold their group role; a share can only add to it.
    expect((await put(carol, `/api/repos/design/${repo.name}/collaborators/groups/design`, { role: "maintain" })).status).toBe(200);
    expect((await read<Repository>(await get(dave, `/api/repos/design/${repo.name}`))).permissions.role).toBe("maintain");
    expect((await read<Repository>(await get(erin, `/api/repos/design/${repo.name}`))).permissions.role).toBe("maintain");
  });
});
