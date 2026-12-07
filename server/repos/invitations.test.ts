/** Invitations: the way into private repositories, from invitation to acceptance, expiry, declining and cancelling. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Me, RepoInvitation, Repository, RepoSummary } from "../../shared/types";
import type { RepoRow } from "../repos-core";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { createUser } from "../users-core";
import { anonymousCaller, auditEntries, type Caller, del, disable, get, patch, post, put, read } from "./testing";
import { reposModule } from "./index";
import { purgeExpiredInvitations } from "./invitations";

let t: TestApp;
let anon: Caller;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, admin: TestUser;
let reader: TestUser, writer: TestUser, maintainer: TestUser, collabAdmin: TestUser;
let team: ReturnType<TestApp["group"]>;
let counter = 0;
const DAY = 24 * 60 * 60 * 1000;

async function fresh(visibility: "private" | "internal" | "public" = "private"): Promise<RepoRow> {
  const repo = await t.repo({ owner: alice, name: `invite-${++counter}`, visibility, description: "A repository to be invited to" });
  t.collaborator(repo, reader, "read");
  t.collaborator(repo, writer, "write");
  t.collaborator(repo, maintainer, "maintain");
  t.collaborator(repo, collabAdmin, "admin");
  return repo;
}
const url = (repo: RepoRow) => `/api/repos/alice/${repo.name}`;
const invite = (who: Caller, repo: RepoRow, user: string, role: string) => post(who, `${url(repo)}/invitations`, { user, role });
const mine = async (who: Caller) => read<RepoInvitation[]>(await get(who, "/api/me/invitations"));
const pending = async (who: TestUser) => (await read<Me>(await get(who, "/api/me"))).pendingInvitations;
const roleOf = async (who: Caller, repo: RepoRow) => (await read<Repository>(await get(who, url(repo)))).permissions.role;

beforeAll(async () => {
  t = await testApp();
  anon = anonymousCaller(t);
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob", email: "bob@example.org" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  admin = t.user({ name: "Root", handle: "root-admin", role: "admin" });
  reader = t.user({ handle: "reader" });
  writer = t.user({ handle: "writer" });
  maintainer = t.user({ handle: "maintainer" });
  collabAdmin = t.user({ handle: "collab-admin" });
  team = t.group({ name: "Team", slug: "team", admin: carol, members: [[dave, "write"]] });
});

afterAll(() => t.cleanup());
// Tests share their users: start every test without invitations.
afterEach(() => void t.ctx.db.query("DELETE FROM repo_invitations").run());

describe("an invitation from start to finish", () => {
  test("invite, see, accept: the invitee gets exactly the invited role", async () => {
    const repo = await fresh();
    expect((await get(bob, url(repo))).status).toBe(404); // a private repository does not exist for bob
    expect(await pending(bob)).toBe(0);

    const res = await invite(alice, repo, "bob", "write");
    expect(res.status).toBe(201);
    const invitation = await read<RepoInvitation>(res);
    expect(invitation).toMatchObject({
      repo: { id: repo.id, fullName: `alice/${repo.name}`, visibility: "private", description: "A repository to be invited to" },
      invitee: { id: bob.user.id, handle: "bob", name: "Bob" },
      inviter: { id: alice.user.id, handle: "alice" },
      role: "write",
    });
    expect(Date.parse(invitation.expiresAt) - Date.parse(invitation.createdAt)).toBe(7 * DAY);
    expect(JSON.stringify(invitation)).not.toContain("bob@example.org"); // no email addresses in invitations

    // The invitation alone gives no access, but the invitee sees it, with enough to decide.
    expect((await get(bob, url(repo))).status).toBe(404);
    expect(await pending(bob)).toBe(1);
    expect(await mine(bob)).toEqual([invitation]);

    const accepted = await post(bob, `/api/me/invitations/${invitation.id}/accept`);
    expect(accepted.status).toBe(200);
    expect(await read<RepoSummary>(accepted)).toMatchObject({ id: repo.id, fullName: `alice/${repo.name}`, visibility: "private" });
    expect(await roleOf(bob, repo)).toBe("write");
    expect(await mine(bob)).toEqual([]);
    expect(await pending(bob)).toBe(0);
    expect(t.ctx.db.query("SELECT role, added_by FROM repo_members WHERE repo_id = ? AND user_id = ?").get(repo.id, bob.user.id)).toEqual({ role: "write", added_by: alice.user.id });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM repo_invitations WHERE repo_id = ?").get(repo.id)).toEqual({ n: 0 });
    // A second try finds nothing.
    expect((await post(bob, `/api/me/invitations/${invitation.id}/accept`)).status).toBe(404);

    const created = auditEntries(t, "repo.invitation.create").find((e) => e.target_id === repo.id)!;
    expect(created).toMatchObject({ actor_id: alice.user.id, details: { inviteeId: bob.user.id, role: "write", invitationId: invitation.id } });
    expect(auditEntries(t, "repo.invitation.accept").find((e) => e.target_id === repo.id)).toMatchObject({ actor_id: bob.user.id, details: { role: "write" } });
  });

  test("the invitee can be named by handle, email address or ID", async () => {
    const repo = await fresh();
    expect((await invite(alice, repo, "Carol", "read")).status).toBe(201); // handles ignore case
    expect((await invite(alice, repo, dave.user.email!, "read")).status).toBe(201);
    expect((await invite(alice, repo, bob.user.id, "read")).status).toBe(201);
    expect((await invite(alice, repo, "  BOB@example.org ", "read")).status).toBe(409); // the same person again, now by email
    expect((await invite(alice, repo, "nobody", "read")).status).toBe(404);
    expect((await invite(alice, repo, "nobody@example.com", "read")).status).toBe(404);
    expect((await invite(alice, repo, "00000000-0000-4000-8000-000000000000", "read")).status).toBe(404);
  });

  test("declining removes the invitation and gives nothing", async () => {
    const repo = await fresh();
    const invitation = await read<RepoInvitation>(await invite(alice, repo, "bob", "admin"));
    const res = await post(bob, `/api/me/invitations/${invitation.id}/decline`);
    expect(res.status).toBe(204);
    expect(await mine(bob)).toEqual([]);
    expect((await get(bob, url(repo))).status).toBe(404);
    expect((await post(bob, `/api/me/invitations/${invitation.id}/accept`)).status).toBe(404);
    expect((await post(bob, `/api/me/invitations/${invitation.id}/decline`)).status).toBe(404);
    expect(auditEntries(t, "repo.invitation.decline").find((e) => e.target_id === repo.id)).toMatchObject({ actor_id: bob.user.id });
    // The repository's admins can invite again afterwards.
    expect((await invite(alice, repo, "bob", "read")).status).toBe(201);
  });

  test("cancelling an invitation withdraws it", async () => {
    const repo = await fresh();
    const invitation = await read<RepoInvitation>(await invite(alice, repo, "bob", "read"));
    expect((await del(maintainer, `${url(repo)}/invitations/${invitation.id}`)).status).toBe(403);
    expect((await del(collabAdmin, `${url(repo)}/invitations/${invitation.id}`)).status).toBe(204);
    expect(await mine(bob)).toEqual([]);
    expect((await post(bob, `/api/me/invitations/${invitation.id}/accept`)).status).toBe(404);
    expect((await del(alice, `${url(repo)}/invitations/${invitation.id}`)).status).toBe(404);
    expect(auditEntries(t, "repo.invitation.cancel").find((e) => e.target_id === repo.id)).toMatchObject({ actor_id: collabAdmin.user.id });
    // An invitation is addressed through its own repository only.
    const other = await fresh();
    const second = await read<RepoInvitation>(await invite(alice, other, "bob", "read"));
    expect((await del(alice, `${url(repo)}/invitations/${second.id}`)).status).toBe(404);
    expect(await mine(bob)).toHaveLength(1);
  });

  test("only the invitee can act on an invitation; everyone else gets 404", async () => {
    const repo = await fresh();
    const invitation = await read<RepoInvitation>(await invite(alice, repo, "bob", "read"));
    for (const who of [alice, admin, carol, collabAdmin]) {
      expect([who.user.handle, (await post(who, `/api/me/invitations/${invitation.id}/accept`)).status]).toEqual([who.user.handle, 404]);
      expect([who.user.handle, (await post(who, `/api/me/invitations/${invitation.id}/decline`)).status]).toEqual([who.user.handle, 404]);
    }
    expect(await mine(carol)).toEqual([]);
    expect(await mine(alice)).toEqual([]);
    expect((await post(anon, `/api/me/invitations/${invitation.id}/accept`)).status).toBe(401);
    expect((await get(anon, "/api/me/invitations")).status).toBe(401);
    expect((await post(bob, "/api/me/invitations/not-an-id/accept")).status).toBe(404);
    expect(await mine(bob)).toHaveLength(1); // untouched
  });

  test("accepting raises a role to the invited one and never lowers one the person has", async () => {
    // Invited higher than the current role: raised.
    const raise = await fresh();
    t.collaborator(raise, dave, "write");
    const toAdmin = await read<RepoInvitation>(await invite(alice, raise, "dave", "admin"));
    expect((await post(dave, `/api/me/invitations/${toAdmin.id}/accept`)).status).toBe(200);
    expect(await roleOf(dave, raise)).toBe("admin");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM repo_members WHERE repo_id = ? AND user_id = ?").get(raise.id, dave.user.id)).toEqual({ n: 1 });

    // The person got more in the meantime: nothing is lowered.
    const keep = await fresh();
    const stale = await read<RepoInvitation>(await invite(alice, keep, "carol", "read"));
    t.collaborator(keep, carol, "maintain");
    expect((await post(carol, `/api/me/invitations/${stale.id}/accept`)).status).toBe(200);
    expect(await roleOf(carol, keep)).toBe("maintain");

    // Equal roles stay as they are.
    const same = await fresh();
    const equal = await read<RepoInvitation>(await invite(alice, same, "bob", "write"));
    t.collaborator(same, bob, "write");
    expect((await post(bob, `/api/me/invitations/${equal.id}/accept`)).status).toBe(200);
    expect(await roleOf(bob, same)).toBe("write");
  });
});

describe("who may be invited, and to what", () => {
  test("the invitee must exist and be active; people who have not signed in yet can be invited", async () => {
    const repo = await fresh();
    const gone = t.user({ handle: "gone-user", name: "Gone" });
    disable(t, gone);
    expect((await invite(alice, repo, "gone-user", "read")).status).toBe(404);
    expect((await invite(alice, repo, gone.user.id, "read")).status).toBe(404);
    const pendingUser = createUser(t.ctx.db, { name: "Pending Pat", email: "pat@example.com", handle: "pat", role: "user", status: "invited" });
    const res = await invite(alice, repo, "pat", "read");
    expect(res.status).toBe(201);
    expect((await read<RepoInvitation>(res)).invitee.id).toBe(pendingUser.id);
  });

  test("409 when an invitation is pending, and when the person already has that role or more", async () => {
    const repo = await fresh();
    expect((await invite(alice, repo, "bob", "read")).status).toBe(201);
    const again = await invite(alice, repo, "bob", "write");
    expect(again.status).toBe(409);
    expect((await read(again)).error.message).toContain("pending");
    // Existing roles: direct collaborator, owner, instance administrator, group member.
    const cases: [string, string, number][] = [
      ["reader", "read", 409], ["reader", "write", 201],
      ["writer", "read", 409], ["writer", "write", 409], ["writer", "maintain", 201],
      ["maintainer", "maintain", 409], ["maintainer", "admin", 201],
      ["collab-admin", "admin", 409], ["collab-admin", "read", 409],
      ["alice", "read", 409], ["alice", "admin", 409],
      ["root-admin", "admin", 409],
    ];
    for (const [handle, role, status] of cases) {
      const res = await invite(alice, repo, handle, role);
      expect([handle, role, res.status]).toEqual([handle, role, status]);
    }
    const message = (await read(await invite(alice, repo, "writer", "read"))).error.message as string;
    expect(message).toContain("already has the write role");
    // Roles through a group's namespace count as well: dave is a writer in the team.
    const grouped = await t.repo({ owner: team, name: `grouped-${++counter}`, visibility: "private", createdBy: carol });
    const inGroup = (user: string, role: string) => post(carol, `/api/repos/team/${grouped.name}/invitations`, { user, role });
    expect((await inGroup("dave", "read")).status).toBe(409);
    expect((await inGroup("dave", "write")).status).toBe(409);
    expect((await inGroup("dave", "maintain")).status).toBe(201);
    expect((await inGroup("carol", "read")).status).toBe(409); // a group admin
  });

  test("a person who can only read through visibility has no role yet and can be invited", async () => {
    const repo = await fresh("internal");
    expect(await roleOf(bob, repo)).toBeNull();
    expect((await invite(alice, repo, "bob", "read")).status).toBe(201);
    expect((await post(bob, `/api/me/invitations/${(await mine(bob))[0]!.id}/accept`)).status).toBe(200);
    expect(await roleOf(bob, repo)).toBe("read");
  });

  test("the role and the body are validated", async () => {
    const repo = await fresh();
    for (const body of [{}, { user: "bob" }, { role: "read" }, { user: "bob", role: "owner" }, { user: "", role: "read" }, { user: "bob", role: "read", extra: 1 }, { user: 7, role: "read" }])
      expect([JSON.stringify(body), (await post(alice, `${url(repo)}/invitations`, body)).status]).toEqual([JSON.stringify(body), 400]);
  });

  test("only repository admins invite; archived repositories take no new invitations", async () => {
    const repo = await fresh("public");
    for (const who of [reader, writer, maintainer, dave]) expect([who.user.handle, (await invite(who, repo, "bob", "read")).status]).toEqual([who.user.handle, 403]);
    expect((await invite(anon, repo, "bob", "read")).status).toBe(401);
    expect((await invite(collabAdmin, repo, "bob", "read")).status).toBe(201);
    expect((await invite(admin, repo, "carol", "read")).status).toBe(201);
    const hidden = await fresh();
    expect((await invite(bob, hidden, "carol", "read")).status).toBe(404);
    expect((await invite(anon, hidden, "carol", "read")).status).toBe(404);
    const archived = await fresh();
    const open = await read<RepoInvitation>(await invite(alice, archived, "bob", "read"));
    await patch(alice, url(archived), { archived: true });
    expect((await invite(alice, archived, "carol", "read")).status).toBe(403);
    // What was offered before can be cancelled, accepted or declined.
    expect((await post(bob, `/api/me/invitations/${open.id}/accept`)).status).toBe(200);
    expect(await roleOf(bob, archived)).toBe("read");
    const second = await fresh();
    const withdrawn = await read<RepoInvitation>(await invite(alice, second, "carol", "read"));
    await patch(alice, url(second), { archived: true });
    expect((await del(alice, `${url(second)}/invitations/${withdrawn.id}`)).status).toBe(204);
  });

  test("tokens need the write scope to invite and to answer, the read scope to list", async () => {
    const readOnly = t.user({ handle: "ro-invites", scopes: ["read"] });
    await t.repo({ owner: readOnly, name: "ro-repo", visibility: "private" });
    expect((await post(readOnly, "/api/repos/ro-invites/ro-repo/invitations", { user: "bob", role: "read" })).status).toBe(403);
    // An invitation for the read-only token's user: listing works, answering does not.
    const owner = t.user({ handle: "w-invites" });
    await t.repo({ owner, name: "w-repo", visibility: "private" });
    const invitation = await read<RepoInvitation>(await post(owner, "/api/repos/w-invites/w-repo/invitations", { user: "ro-invites", role: "read" }));
    expect((await mine(readOnly)).map((i) => i.id)).toEqual([invitation.id]);
    expect((await post(readOnly, `/api/me/invitations/${invitation.id}/accept`)).status).toBe(403);
    expect((await post(readOnly, `/api/me/invitations/${invitation.id}/decline`)).status).toBe(403);
    expect((await mine(readOnly)).length).toBe(1);
  });
});

describe("expiry", () => {
  test("invitations expire after the configured number of days", async () => {
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, invitationExpiryDays: 2 });
    try {
      const repo = await fresh();
      const invitation = await read<RepoInvitation>(await invite(alice, repo, "bob", "read"));
      expect(Date.parse(invitation.expiresAt) - Date.parse(invitation.createdAt)).toBe(2 * DAY);
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
  });

  test("an expired invitation is invisible and cannot be accepted or declined; the person can be invited again", async () => {
    const repo = await fresh();
    const invitation = await read<RepoInvitation>(await invite(alice, repo, "bob", "write"));
    t.ctx.db.query("UPDATE repo_invitations SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), invitation.id);
    expect(await mine(bob)).toEqual([]);
    expect(await pending(bob)).toBe(0);
    expect((await post(bob, `/api/me/invitations/${invitation.id}/accept`)).status).toBe(404);
    expect((await post(bob, `/api/me/invitations/${invitation.id}/decline`)).status).toBe(404);
    expect((await get(bob, url(repo))).status).toBe(404);
    const again = await invite(alice, repo, "bob", "read");
    expect(again.status).toBe(201); // the expired one does not count as pending
    expect((await read<RepoInvitation>(again)).id).not.toBe(invitation.id);
    expect(await mine(bob)).toHaveLength(1);
  });

  test("the module starts and stops its background job cleanly", async () => {
    const stop = await reposModule.start!(t.ctx);
    expect(typeof stop).toBe("function");
    await stop();
  });

  test("the purge job removes expired invitations and leaves the others", async () => {
    const repo = await fresh();
    const keep = await read<RepoInvitation>(await invite(alice, repo, "bob", "read"));
    const drop = await read<RepoInvitation>(await invite(alice, repo, "carol", "read"));
    const edge = await read<RepoInvitation>(await invite(alice, repo, "dave", "read"));
    t.ctx.db.query("UPDATE repo_invitations SET expires_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", drop.id);
    t.ctx.db.query("UPDATE repo_invitations SET expires_at = ? WHERE id = ?").run(new Date(Date.now() + 60_000).toISOString(), edge.id);
    expect(purgeExpiredInvitations(t.ctx.db)).toBe(1);
    const left = (t.ctx.db.query("SELECT id FROM repo_invitations WHERE repo_id = ?").all(repo.id) as { id: string }[]).map((r) => r.id).sort();
    expect(left).toEqual([keep.id, edge.id].sort());
    expect(purgeExpiredInvitations(t.ctx.db, Date.now() + 10 * DAY)).toBeGreaterThanOrEqual(2);
    expect(purgeExpiredInvitations(t.ctx.db)).toBe(0);
  });
});

describe("invitations and the repository", () => {
  test("deleting the repository takes its invitations along", async () => {
    const repo = await fresh();
    const invitation = await read<RepoInvitation>(await invite(alice, repo, "bob", "read"));
    expect((await del(alice, url(repo), { confirm: `alice/${repo.name}` })).status).toBe(204);
    expect(await mine(bob)).toEqual([]);
    expect((await post(bob, `/api/me/invitations/${invitation.id}/accept`)).status).toBe(404);
  });

  test("the invitation list shows the repository's current name and only the caller's own invitations", async () => {
    const repo = await fresh();
    await invite(alice, repo, "bob", "read");
    await invite(alice, repo, "carol", "write");
    await patch(alice, url(repo), { name: `renamed-${repo.name}`, description: "now described differently" });
    const list = await mine(bob);
    expect(list).toHaveLength(1);
    expect(list[0]!.repo).toMatchObject({ fullName: `alice/renamed-${repo.name}`, description: "now described differently" });
    expect(list[0]!.invitee.handle).toBe("bob");
    expect((await mine(carol))[0]!.role).toBe("write");
  });

  test("newest invitations come first", async () => {
    const first = await fresh();
    const second = await fresh();
    await invite(alice, first, "dave", "read");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await invite(alice, second, "dave", "read");
    expect((await mine(dave)).map((i) => i.repo.id)).toEqual([second.id, first.id]);
    await put(alice, `${url(first)}/collaborators/groups/team`, { role: "read" }); // unrelated changes do not matter
    expect((await mine(dave)).map((i) => i.repo.id)).toEqual([second.id, first.id]);
  });
});
