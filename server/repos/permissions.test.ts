/**
 * The permission matrix: each route of the repos module against every kind of caller on every kind of repository.
 * What a caller gets follows from the contract (internal-docs/api.md): a repository the caller cannot read is 404,
 * a mutation without signing in is 401, a role below the route's minimum is 403 (401 for anonymous callers), and
 * otherwise the route succeeds. Cells that succeed get a fresh repository (they change it); cells that are refused
 * share one, and must leave it exactly as it was.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { atLeast } from "../../shared/roles";
import type { RepoRole } from "../../shared/types";
import { now } from "../db";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { anonymousCaller, type Caller, del, disable, get, patch, post, put, ROLES } from "./testing";

type Kind = "private" | "group" | "internal" | "public";

interface Fixture {
  kind: Kind;
  repo: RepoRow;
  /** /api/repos/<owner>/<name> */
  base: string;
  fullName: string;
  invitationId: string;
  protectionId: string;
}

interface Who {
  label: string;
  caller: Caller;
  signedIn: boolean;
  /** The caller's level on a repository of this kind: their role, read through visibility, or null when it is invisible to them. */
  level(kind: Kind): RepoRole | null;
  /** A namespace the caller may create repositories in (the target of a transfer). */
  transferTo: string;
  /** Whether the caller owns the namespace of a repository of this kind (the user, a group admin, an instance admin). */
  owns?(kind: Kind): boolean;
  kinds: Kind[];
}

interface Route {
  name: string;
  min: RepoRole;
  mutation: boolean;
  success: number;
  /** Also needs ownership of the repository's namespace (transfers), refused with 403 otherwise. */
  ownerOnly?: boolean;
  call(fx: Fixture, who: Who): Promise<Response>;
}

let t: TestApp;
let counter = 0;
let alice: TestUser, stranger: TestUser, root: TestUser, memberTarget: TestUser, inviteeTarget: TestUser, pendingInvitee: TestUser;
const collab = {} as Record<RepoRole, TestUser>;
const sharer = {} as Record<RepoRole, TestUser>;
const sharedGroup = {} as Record<RepoRole, ReturnType<TestApp["group"]>>;
const groupMember = {} as Record<RepoRole, TestUser>;
let acme: ReturnType<TestApp["group"]>;
let aliceCorp: ReturnType<TestApp["group"]>;
let targetGroup: ReturnType<TestApp["group"]>;
let callers: Who[] = [];

const ALL: Kind[] = ["private", "group", "internal", "public"];

async function fixture(kind: Kind, owner: TestUser = alice): Promise<Fixture> {
  const n = ++counter;
  const repo =
    kind === "group"
      ? await t.repo({ owner: acme, name: `matrix-${n}`, visibility: "private", createdBy: groupMember.admin })
      : await t.repo({ owner: owner, name: `matrix-${n}`, visibility: kind });
  const ownerPath = kind === "group" ? "acme" : owner.user.handle;
  if (kind !== "group") {
    for (const role of ROLES) {
      t.collaborator(repo, collab[role], role);
      t.ctx.db.query("INSERT INTO repo_group_shares (repo_id, group_id, role, added_at) VALUES (?, ?, ?, ?)").run(repo.id, sharedGroup[role].id, role, now());
    }
  }
  // Targets of the collaborator, group share, invitation and protection routes.
  t.collaborator(repo, memberTarget, "read");
  t.ctx.db.query("INSERT INTO repo_group_shares (repo_id, group_id, role, added_at) VALUES (?, ?, 'read', ?)").run(repo.id, targetGroup.id, now());
  const invitationId = crypto.randomUUID();
  t.ctx.db
    .query("INSERT INTO repo_invitations (id, repo_id, invitee_id, inviter_id, role, created_at, expires_at) VALUES (?, ?, ?, ?, 'read', ?, ?)")
    .run(invitationId, repo.id, pendingInvitee.user.id, owner.user.id, now(), new Date(Date.now() + 86_400_000).toISOString());
  const protectionId = crypto.randomUUID();
  t.ctx.db
    .query("INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, created_at, updated_at) VALUES (?, ?, 'protected-branch', 'write', 'write', ?, ?)")
    .run(protectionId, repo.id, now(), now());
  return { kind, repo, base: `/api/repos/${ownerPath}/${repo.name}`, fullName: `${ownerPath}/${repo.name}`, invitationId, protectionId };
}

/** Everything a refused request must leave alone. */
function snapshot(fx: Fixture): string {
  const q = (sql: string) => t.ctx.db.query(sql).all(fx.repo.id);
  return JSON.stringify([
    q("SELECT * FROM repositories WHERE id = ?"),
    q("SELECT * FROM repo_members WHERE repo_id = ? ORDER BY user_id"),
    q("SELECT * FROM repo_group_shares WHERE repo_id = ? ORDER BY group_id"),
    q("SELECT * FROM repo_invitations WHERE repo_id = ? ORDER BY id"),
    q("SELECT * FROM branch_protections WHERE repo_id = ? ORDER BY id"),
    q("SELECT id FROM repositories WHERE fork_of_id = ? ORDER BY id"),
  ]);
}

const ROUTES: Route[] = [
  { name: "GET repository", min: "read", mutation: false, success: 200, call: (fx, who) => get(who.caller, fx.base) },
  { name: "PATCH settings", min: "maintain", mutation: true, success: 200, call: (fx, who) => patch(who.caller, fx.base, { description: "from the matrix" }) },
  { name: "PATCH rename", min: "admin", mutation: true, success: 200, call: (fx, who) => patch(who.caller, fx.base, { name: `renamed-${++counter}` }) },
  { name: "PATCH visibility", min: "admin", mutation: true, success: 200, call: (fx, who) => patch(who.caller, fx.base, { visibility: fx.kind === "public" ? "internal" : "public" }) },
  { name: "PATCH archive", min: "admin", mutation: true, success: 200, call: (fx, who) => patch(who.caller, fx.base, { archived: true }) },
  { name: "DELETE repository", min: "admin", mutation: true, success: 204, call: (fx, who) => del(who.caller, fx.base, { confirm: fx.fullName }) },
  { name: "POST transfer", min: "admin", mutation: true, success: 200, ownerOnly: true, call: (fx, who) => post(who.caller, `${fx.base}/transfer`, { namespace: who.transferTo }) },
  { name: "GET forks", min: "read", mutation: false, success: 200, call: (fx, who) => get(who.caller, `${fx.base}/forks`) },
  { name: "POST fork", min: "read", mutation: true, success: 201, call: (fx, who) => post(who.caller, `${fx.base}/forks`, { name: `fork-${++counter}` }) },
  { name: "GET collaborators", min: "maintain", mutation: false, success: 200, call: (fx, who) => get(who.caller, `${fx.base}/collaborators`) },
  { name: "PUT collaborator", min: "admin", mutation: true, success: 200, call: (fx, who) => put(who.caller, `${fx.base}/collaborators/users/${memberTarget.user.id}`, { role: "write" }) },
  { name: "DELETE collaborator", min: "admin", mutation: true, success: 204, call: (fx, who) => del(who.caller, `${fx.base}/collaborators/users/${memberTarget.user.id}`) },
  { name: "PUT group share", min: "admin", mutation: true, success: 200, call: (fx, who) => put(who.caller, `${fx.base}/collaborators/groups/${targetGroup.slug}`, { role: "write" }) },
  { name: "DELETE group share", min: "admin", mutation: true, success: 204, call: (fx, who) => del(who.caller, `${fx.base}/collaborators/groups/${targetGroup.slug}`) },
  { name: "POST invitation", min: "admin", mutation: true, success: 201, call: (fx, who) => post(who.caller, `${fx.base}/invitations`, { user: inviteeTarget.user.handle, role: "read" }) },
  { name: "DELETE invitation", min: "admin", mutation: true, success: 204, call: (fx, who) => del(who.caller, `${fx.base}/invitations/${fx.invitationId}`) },
  { name: "GET protections", min: "write", mutation: false, success: 200, call: (fx, who) => get(who.caller, `${fx.base}/protections`) },
  { name: "POST protection", min: "maintain", mutation: true, success: 201, call: (fx, who) => post(who.caller, `${fx.base}/protections`, { pattern: "new-rule" }) },
  { name: "PATCH protection", min: "maintain", mutation: true, success: 200, call: (fx, who) => patch(who.caller, `${fx.base}/protections/${fx.protectionId}`, { requiredApprovals: 1 }) },
  { name: "DELETE protection", min: "maintain", mutation: true, success: 204, call: (fx, who) => del(who.caller, `${fx.base}/protections/${fx.protectionId}`) },
];

/** The contract: what a caller with this level gets from this route. */
function expected(route: Route, who: Who, kind: Kind): number {
  const level = who.level(kind);
  if (level === null) return 404;
  if (route.mutation && !who.signedIn) return 401;
  if (!atLeast(level, route.min)) return who.signedIn ? 403 : 401;
  if (route.ownerOnly && !who.owns?.(kind)) return 403;
  return route.success;
}

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice" });
  stranger = t.user({ name: "Stranger", handle: "stranger" });
  root = t.user({ name: "Root", handle: "root", role: "admin" });
  memberTarget = t.user({ handle: "member-target" });
  inviteeTarget = t.user({ handle: "invitee-target" });
  pendingInvitee = t.user({ handle: "pending-invitee" });
  aliceCorp = t.group({ name: "Alice Corp", slug: "alice-corp", admin: alice });
  targetGroup = t.group({ name: "Target", slug: "target-group" });
  for (const role of ROLES) {
    collab[role] = t.user({ handle: `c-${role}` });
    sharer[role] = t.user({ handle: `s-${role}` });
    sharedGroup[role] = t.group({ name: `Shared ${role}`, slug: `shared-${role}`, members: [[sharer[role], "read"]] });
    groupMember[role] = t.user({ handle: `g-${role}` });
  }
  acme = t.group({ name: "Acme", slug: "acme", members: ROLES.map((role) => [groupMember[role], role] as [TestUser, typeof role]) });

  const user = (who: TestUser, label: string, level: Who["level"], kinds: Kind[], transferTo = who.user.handle): Who => ({ label, caller: who, signedIn: true, level, transferTo, kinds });
  const personal = ["private", "internal", "public"] as Kind[];
  const visibility = (kind: Kind): RepoRole | null => (kind === "internal" || kind === "public" ? "read" : null);
  callers = [
    { ...user(alice, "owner", (kind) => (kind === "group" ? null : "admin"), personal, aliceCorp.slug), owns: (kind) => kind !== "group" },
    ...ROLES.map((role) => user(collab[role], `collaborator ${role}`, (kind) => (kind === "group" ? null : role), ["private"])),
    ...ROLES.map((role) => user(sharer[role], `member of a group with a ${role} share`, (kind) => (kind === "group" ? null : role), ["private"])),
    ...ROLES.map((role) => ({ ...user(groupMember[role], `group ${role}`, (kind) => (kind === "group" ? role : visibility(kind)), ["group"]), owns: (kind: Kind) => kind === "group" && role === "admin" })),
    user(stranger, "signed-in stranger", visibility, ALL),
    { ...user(root, "instance administrator", () => "admin", ALL), owns: () => true },
    { label: "anonymous", caller: anonymousCaller(t), signedIn: false, level: (kind) => (kind === "public" ? "read" : null), transferTo: aliceCorp.slug, kinds: ALL },
  ];
});

afterAll(() => t.cleanup());

describe("every route against every caller", () => {
  for (const route of ROUTES) {
    test(route.name, async () => {
      const problems: unknown[] = [];
      for (const kind of ALL) {
        let shared: Fixture | null = null;
        for (const who of callers.filter((w) => w.kinds.includes(kind))) {
          const want = expected(route, who, kind);
          const changes = route.mutation && want < 300;
          const fx = changes ? await fixture(kind) : (shared ??= await fixture(kind));
          const before = snapshot(fx);
          const res = await route.call(fx, who);
          const detail = want === res.status ? null : await res.clone().text();
          if (res.status !== want) problems.push({ kind, caller: who.label, expected: want, got: res.status, detail });
          else if (want >= 300 && snapshot(fx) !== before) problems.push({ kind, caller: who.label, problem: "a refused request changed the repository", status: want });
        }
      }
      expect(problems).toEqual([]);
    });
  }
});

describe("unreadable repositories are indistinguishable from missing ones", () => {
  test("the same 404 for every route, whoever asks", async () => {
    const fx = await fixture("private");
    const missing = { ...fx, base: "/api/repos/alice/no-such-repository", invitationId: crypto.randomUUID(), protectionId: crypto.randomUUID() };
    for (const route of ROUTES) {
      for (const who of callers.filter((w) => w.level("private") === null && w.kinds.includes("private"))) {
        const hidden = await route.call(fx, who);
        const absent = await route.call({ ...missing, fullName: "alice/no-such-repository" }, who);
        expect([route.name, who.label, hidden.status]).toEqual([route.name, who.label, 404]);
        expect([route.name, who.label, absent.status]).toEqual([route.name, who.label, 404]);
        expect(await hidden.json()).toEqual(await absent.json());
      }
    }
  });
});

describe("tokens and sessions", () => {
  test("a token without the write scope can read but never change anything", async () => {
    const owner = t.user({ handle: "token-owner", scopes: ["read"] });
    const who: Who = { label: "read-only token", caller: owner, signedIn: true, level: () => "admin", transferTo: "token-owner", kinds: ["private"] };
    for (const route of ROUTES) {
      const fx = await fixture("private", owner);
      const before = snapshot(fx);
      const res = await route.call(fx, who);
      expect([route.name, res.status]).toEqual([route.name, route.mutation ? 403 : 200]);
      expect([route.name, snapshot(fx) === before]).toEqual([route.name, true]);
    }
  });

  test("a disabled user's tokens are rejected outright, their sessions count as signed out", async () => {
    const collaborator = t.user({ handle: "soon-disabled" });
    const fx = await fixture("private");
    t.collaborator(fx.repo, collaborator, "admin");
    const session = collaborator.sessionHeaders();
    expect((await get(collaborator, fx.base)).status).toBe(200);
    disable(t, collaborator);
    const who = (caller: Caller): Who => ({ label: "disabled", caller, signedIn: false, level: () => null, transferTo: "alice-corp", kinds: ["private"] });
    const viaToken = who(collaborator);
    const viaSession = who({ request: (path, init = {}) => t.request(path, { ...init, headers: { ...session, ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}) } }) });
    for (const route of ROUTES) {
      const before = snapshot(fx);
      expect([route.name, "token", (await route.call(fx, viaToken)).status]).toEqual([route.name, "token", 401]);
      expect([route.name, "session", (await route.call(fx, viaSession)).status]).toEqual([route.name, "session", 404]);
      expect(snapshot(fx)).toBe(before);
    }
    // Public repositories stay readable for them, as for anyone signed out.
    const open = await fixture("public");
    expect((await get(viaSession.caller, open.base)).status).toBe(200);
    expect((await get(collaborator, open.base)).status).toBe(401);
  });
});
