/** Namespaces and repository listings: privacy, scopes, search, sorting and pagination. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { NamespaceDetail, Page, RepoSummary } from "../../shared/types";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { createUser } from "../users-core";
import { anonymousCaller, type Caller, disable, get, read } from "./testing";

let t: TestApp;
let anon: Caller;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, eve: TestUser, admin: TestUser;
let team: ReturnType<TestApp["group"]>;

const names = async (who: Caller, path: string) => {
  const res = await get(who, path);
  expect(res.status).toBe(200);
  return (await read<Page<RepoSummary>>(res)).items.map((r) => r.fullName).sort();
};

beforeAll(async () => {
  t = await testApp();
  anon = anonymousCaller(t);
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  eve = t.user({ name: "Eve", handle: "eve" });
  admin = t.user({ name: "Root", handle: "root-admin", role: "admin" });
  team = t.group({ name: "Team", slug: "team", admin: carol, members: [[dave, "write"]] });

  await t.repo({ owner: alice, name: "secret", visibility: "private", description: "alice private treasure" });
  await t.repo({ owner: alice, name: "inside", visibility: "internal", description: "internal tools" });
  await t.repo({ owner: alice, name: "open", visibility: "public", description: "open source" });
  const forEve = await t.repo({ owner: alice, name: "for-eve", visibility: "private" });
  t.collaborator(forEve, eve, "read");
  await t.repo({ owner: team, name: "service", visibility: "private", createdBy: carol });
  await t.repo({ owner: team, name: "docs", visibility: "public", createdBy: carol });
  const bobs = await t.repo({ owner: bob, name: "bobs", visibility: "private" });
  t.ctx.db.query("INSERT INTO repo_group_shares (repo_id, group_id, role, added_at) VALUES (?, ?, 'read', ?)").run(bobs.id, team.id, new Date().toISOString());
});

afterAll(() => t.cleanup());

describe("GET /api/namespaces/:path", () => {
  test("user and group namespaces are public; unknown ones are 404; the path ignores case", async () => {
    let res = await get(anon, "/api/namespaces/alice");
    expect(res.status).toBe(200);
    const user = await read<NamespaceDetail>(res);
    expect(user.namespace).toMatchObject({ kind: "user", path: "alice", name: "Alice", id: alice.user.id });
    expect(user.user).toEqual({ id: alice.user.id, name: "Alice", handle: "alice" });
    expect(user.group).toBeNull();
    expect(JSON.stringify(user)).not.toContain("example.com"); // no email addresses

    res = await get(anon, "/api/namespaces/TEAM");
    const group = await read<NamespaceDetail>(res);
    expect(group.namespace).toMatchObject({ kind: "group", path: "team", name: "Team" });
    expect(group.group).toMatchObject({ slug: "team", memberCount: 2 });
    expect(group.user).toBeNull();

    expect((await get(anon, "/api/namespaces/nobody")).status).toBe(404);
    expect((await get(alice, "/api/namespaces/nobody")).status).toBe(404);
  });

  test("a group's repository count only counts what the caller can read", async () => {
    const count = async (who: Caller) => (await read<NamespaceDetail>(await get(who, "/api/namespaces/team"))).group!.repoCount;
    expect(await count(anon)).toBe(1); // docs
    expect(await count(bob)).toBe(1);
    expect(await count(carol)).toBe(2);
    expect(await count(dave)).toBe(2);
    expect(await count(admin)).toBe(2);
  });

  test("canCreateRepos: own namespace, group maintain and admin, administrators; never anonymous", async () => {
    const can = async (who: Caller, path: string) => (await read<NamespaceDetail>(await get(who, `/api/namespaces/${path}`))).canCreateRepos;
    expect(await can(alice, "alice")).toBe(true);
    expect(await can(bob, "alice")).toBe(false);
    expect(await can(carol, "team")).toBe(true);
    expect(await can(dave, "team")).toBe(false);
    expect(await can(bob, "team")).toBe(false);
    expect(await can(admin, "team")).toBe(true);
    expect(await can(admin, "alice")).toBe(true);
    expect(await can(anon, "alice")).toBe(false);
  });

  test("canCreateRepos follows the personal repository setting", async () => {
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, personalRepoCreation: "admins" });
    try {
      expect((await read<NamespaceDetail>(await get(alice, "/api/namespaces/alice"))).canCreateRepos).toBe(false);
      expect((await read<NamespaceDetail>(await get(admin, "/api/namespaces/root-admin"))).canCreateRepos).toBe(true);
      expect((await read<NamespaceDetail>(await get(carol, "/api/namespaces/team"))).canCreateRepos).toBe(true);
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
  });

  test("people who have not signed in yet are only known to signed-in callers", async () => {
    createUser(t.ctx.db, { name: "Pending Pat", email: "pat@example.com", handle: "pat", role: "user", status: "invited" });
    expect((await get(anon, "/api/namespaces/pat")).status).toBe(404);
    expect((await get(anon, "/api/namespaces/pat/repos")).status).toBe(404);
    expect((await get(bob, "/api/namespaces/pat")).status).toBe(200);
  });

  test("a disabled user's token no longer works at all", async () => {
    const frank = t.user({ handle: "frank" });
    disable(t, frank);
    expect((await get(frank, "/api/namespaces/alice")).status).toBe(401);
    expect((await get(frank, "/api/repos")).status).toBe(401);
  });
});

describe("GET /api/namespaces/:path/repos", () => {
  test("lists exactly what the caller can read", async () => {
    expect(await names(anon, "/api/namespaces/alice/repos")).toEqual(["alice/open"]);
    expect(await names(bob, "/api/namespaces/alice/repos")).toEqual(["alice/inside", "alice/open"]);
    expect(await names(eve, "/api/namespaces/alice/repos")).toEqual(["alice/for-eve", "alice/inside", "alice/open"]);
    expect(await names(alice, "/api/namespaces/alice/repos")).toEqual(["alice/for-eve", "alice/inside", "alice/open", "alice/secret"]);
    expect(await names(admin, "/api/namespaces/alice/repos")).toEqual(["alice/for-eve", "alice/inside", "alice/open", "alice/secret"]);
  });

  test("group namespaces follow the member's role; shares add single repositories", async () => {
    expect(await names(anon, "/api/namespaces/team/repos")).toEqual(["team/docs"]);
    expect(await names(bob, "/api/namespaces/team/repos")).toEqual(["team/docs"]);
    expect(await names(dave, "/api/namespaces/team/repos")).toEqual(["team/docs", "team/service"]);
    expect(await names(dave, "/api/namespaces/bob/repos")).toEqual(["bob/bobs"]); // shared with the team
    expect(await names(bob, "/api/namespaces/bob/repos")).toEqual(["bob/bobs"]);
    expect(await names(carol, "/api/namespaces/bob/repos")).toEqual(["bob/bobs"]);
    expect(await names(eve, "/api/namespaces/bob/repos")).toEqual([]);
  });

  test("searching never finds what the caller cannot read", async () => {
    expect(await names(bob, "/api/namespaces/alice/repos?q=treasure")).toEqual([]);
    expect(await names(bob, "/api/namespaces/alice/repos?q=secret")).toEqual([]);
    expect(await names(alice, "/api/namespaces/alice/repos?q=treasure")).toEqual(["alice/secret"]);
    expect(await names(anon, "/api/namespaces/alice/repos?q=internal")).toEqual([]);
    expect(await names(bob, "/api/namespaces/alice/repos?q=internal")).toEqual(["alice/inside"]);
  });
});

describe("GET /api/repos", () => {
  test("explore (the default) is everything the caller can read", async () => {
    expect(await names(anon, "/api/repos")).toEqual(["alice/open", "team/docs"]);
    expect(await names(bob, "/api/repos")).toEqual(["alice/inside", "alice/open", "bob/bobs", "team/docs"]);
    expect(await names(eve, "/api/repos")).toEqual(["alice/for-eve", "alice/inside", "alice/open", "team/docs"]);
    expect(await names(dave, "/api/repos")).toEqual(["alice/inside", "alice/open", "bob/bobs", "team/docs", "team/service"]);
    expect((await names(admin, "/api/repos")).length).toBe(7);
    expect(await names(bob, "/api/repos?scope=explore")).toEqual(await names(bob, "/api/repos"));
  });

  test("sort=name orders by owner and then by name, ignoring case", async () => {
    const order = async (who: Caller) => (await read<Page<RepoSummary>>(await get(who, "/api/repos?sort=name"))).items.map((r) => r.fullName);
    expect(await order(bob)).toEqual(["alice/inside", "alice/open", "bob/bobs", "team/docs"]);
    expect(await order(dave)).toEqual(["alice/inside", "alice/open", "bob/bobs", "team/docs", "team/service"]);
    expect(await order(anon)).toEqual(["alice/open", "team/docs"]);
  });

  test("with public repositories off, anonymous callers see nothing and public ones act as internal", async () => {
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, allowPublicRepos: false });
    try {
      expect(await names(anon, "/api/repos")).toEqual([]);
      expect(await names(anon, "/api/namespaces/alice/repos")).toEqual([]);
      expect(await names(bob, "/api/repos")).toEqual(["alice/inside", "alice/open", "bob/bobs", "team/docs"]);
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
  });

  test("scope=mine is the caller's own namespace, scope=member is where they have a role", async () => {
    expect(await names(alice, "/api/repos?scope=mine")).toEqual(["alice/for-eve", "alice/inside", "alice/open", "alice/secret"]);
    expect(await names(bob, "/api/repos?scope=mine")).toEqual(["bob/bobs"]);
    expect(await names(carol, "/api/repos?scope=mine")).toEqual([]);
    expect(await names(admin, "/api/repos?scope=mine")).toEqual([]);
    expect(await names(carol, "/api/repos?scope=member")).toEqual(["bob/bobs", "team/docs", "team/service"]);
    expect(await names(dave, "/api/repos?scope=member")).toEqual(["bob/bobs", "team/docs", "team/service"]);
    expect(await names(eve, "/api/repos?scope=member")).toEqual(["alice/for-eve"]);
    expect(await names(bob, "/api/repos?scope=member")).toEqual(["bob/bobs"]);
    expect(await names(alice, "/api/repos?scope=member")).toEqual(["alice/for-eve", "alice/inside", "alice/open", "alice/secret"]);
  });

  test("scope=mine and scope=member ask anonymous callers to sign in; unknown scopes are refused", async () => {
    expect((await get(anon, "/api/repos?scope=mine")).status).toBe(401);
    expect((await get(anon, "/api/repos?scope=member")).status).toBe(401);
    expect((await get(alice, "/api/repos?scope=everything")).status).toBe(400);
  });

  test("q matches names, full names and descriptions; wildcards are literal", async () => {
    expect(await names(bob, "/api/repos?q=INSIDE")).toEqual(["alice/inside"]);
    expect(await names(bob, "/api/repos?q=open%20source")).toEqual(["alice/open"]);
    expect(await names(bob, "/api/repos?q=alice/op")).toEqual(["alice/open"]);
    expect(await names(bob, "/api/repos?q=team/")).toEqual(["team/docs"]);
    expect(await names(bob, "/api/repos?q=%25")).toEqual([]); // a literal percent sign
    expect(await names(bob, "/api/repos?q=_")).toEqual([]); // a literal underscore
    expect(await names(alice, "/api/repos?q=treasure")).toEqual(["alice/secret"]);
    expect(await names(bob, "/api/repos?q=treasure")).toEqual([]);
    expect(await names(anon, "/api/repos?q=treasure")).toEqual([]);
    expect(await names(bob, "/api/repos?q=")).toEqual(await names(bob, "/api/repos")); // an empty q means no search
  });

  test("the visibility filter narrows, never widens", async () => {
    expect(await names(alice, "/api/repos?visibility=private")).toEqual(["alice/for-eve", "alice/secret"]);
    expect(await names(bob, "/api/repos?visibility=private")).toEqual(["bob/bobs"]);
    expect(await names(bob, "/api/repos?visibility=internal")).toEqual(["alice/inside"]);
    expect(await names(anon, "/api/repos?visibility=public")).toEqual(["alice/open", "team/docs"]);
    expect(await names(anon, "/api/repos?visibility=private")).toEqual([]);
    expect((await get(alice, "/api/repos?visibility=secret")).status).toBe(400);
  });

  test("parents are only shown when the caller can read them", async () => {
    const source = await t.repo({ owner: alice, name: "origin-private", visibility: "private" });
    const fork = await t.repo({ owner: bob, name: "origin-private-fork", visibility: "public", forkOf: source });
    const summary = async (who: Caller) => (await read<Page<RepoSummary>>(await get(who, "/api/repos?q=origin-private-fork"))).items[0]!;
    expect((await summary(bob)).parent).toBeNull(); // bob cannot read alice's private repository
    expect((await summary(bob)).isFork).toBe(true);
    expect((await summary(alice)).parent).toEqual({ id: source.id, fullName: "alice/origin-private" });
    expect((await summary(anon)).parent).toBeNull();
    t.ctx.db.query("DELETE FROM repositories WHERE id IN (?, ?)").run(fork.id, source.id);
  });
});

describe("sorting and pagination", () => {
  let gina: TestUser;

  beforeAll(async () => {
    // Seven repositories with chosen timestamps, including ties, so that the order is fully determined.
    const spec: [string, string, string, string | null][] = [
      ["delta", "2001-01-01T00:00:00.000Z", "2001-03-01T00:00:00.000Z", "2001-05-01T00:00:00.000Z"],
      ["Alpha", "2001-01-02T00:00:00.000Z", "2001-03-01T00:00:00.000Z", null],
      ["charlie", "2001-01-03T00:00:00.000Z", "2001-03-03T00:00:00.000Z", "2001-05-01T00:00:00.000Z"],
      ["bravo", "2001-01-04T00:00:00.000Z", "2001-03-04T00:00:00.000Z", null],
      ["echo", "2001-01-05T00:00:00.000Z", "2001-03-05T00:00:00.000Z", "2001-05-09T00:00:00.000Z"],
      ["foxtrot", "2001-01-05T00:00:00.000Z", "2001-03-06T00:00:00.000Z", "2001-05-02T00:00:00.000Z"],
      ["golf", "2001-01-07T00:00:00.000Z", "2001-03-07T00:00:00.000Z", null],
    ];
    gina = t.user({ name: "Gina", handle: "gina" });
    for (const [name, created, updated, pushed] of spec) {
      const repo = await t.repo({ owner: gina, name, visibility: "public" });
      t.ctx.db.query("UPDATE repositories SET created_at = ?, updated_at = ?, pushed_at = ? WHERE id = ?").run(created, updated, pushed, repo.id);
    }
  });

  const expectedOrder = (sort: string): string[] => {
    const rows = t.ctx.db.query("SELECT r.id, r.name_key, r.created_at, r.updated_at, r.pushed_at FROM repositories r JOIN namespaces n ON n.id = r.namespace_id WHERE n.path = 'gina'").all() as {
      id: string;
      name_key: string;
      created_at: string;
      updated_at: string;
      pushed_at: string | null;
    }[];
    const key = (r: (typeof rows)[number]) => (sort === "created" ? r.created_at : sort === "pushed" ? (r.pushed_at ?? "") : sort === "name" ? r.name_key : r.updated_at);
    const dir = sort === "name" ? 1 : -1;
    return rows
      .sort((a, b) => (key(a) < key(b) ? -dir : key(a) > key(b) ? dir : a.id < b.id ? -dir : dir))
      .map((r) => r.id);
  };

  for (const sort of ["updated", "created", "pushed", "name"]) {
    test(`sort=${sort}: pages follow each other without gaps or repeats`, async () => {
      const ids: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res: Response = await get(anon, `/api/namespaces/gina/repos?sort=${sort}&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
        expect(res.status).toBe(200);
        const page: Page<RepoSummary> = await read(res);
        expect(page.items.length).toBeLessThanOrEqual(2);
        ids.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor;
        pages++;
      } while (cursor);
      expect(pages).toBe(4);
      expect(ids).toEqual(expectedOrder(sort));
    });
  }

  test("the default sort is updated, newest first", async () => {
    const page = await read<Page<RepoSummary>>(await get(anon, "/api/namespaces/gina/repos"));
    expect(page.items.map((r) => r.id)).toEqual(expectedOrder("updated"));
    expect(page.nextCursor).toBeNull();
  });

  test("a repository created between two pages does not disturb the next page", async () => {
    const first = await read<Page<RepoSummary>>(await get(anon, "/api/namespaces/gina/repos?limit=3"));
    const extra = await t.repo({ owner: gina, name: "late-arrival", visibility: "public" });
    const second = await read<Page<RepoSummary>>(await get(anon, `/api/namespaces/gina/repos?limit=3&cursor=${first.nextCursor}`));
    expect(second.items.map((r) => r.id).filter((id) => first.items.some((f) => f.id === id))).toEqual([]);
    expect([...first.items, ...second.items].map((r) => r.id)).toEqual(expectedOrder("updated").filter((id) => id !== extra.id).slice(0, 6));
    t.ctx.db.query("DELETE FROM repositories WHERE id = ?").run(extra.id);
  });

  test("limits: default 30, clamped to 1..100; bad cursors are refused", async () => {
    expect((await read<Page<RepoSummary>>(await get(anon, "/api/namespaces/gina/repos?limit=0"))).items.length).toBe(1);
    expect((await read<Page<RepoSummary>>(await get(anon, "/api/namespaces/gina/repos?limit=100000"))).items.length).toBe(7);
    expect((await get(anon, "/api/namespaces/gina/repos?limit=abc")).status).toBe(400);
    expect((await get(anon, "/api/namespaces/gina/repos?cursor=nonsense")).status).toBe(400);
    const page = await read<Page<RepoSummary>>(await get(anon, "/api/namespaces/gina/repos?limit=2&sort=name"));
    // A cursor belongs to the sort that made it.
    expect((await get(anon, `/api/namespaces/gina/repos?sort=created&cursor=${page.nextCursor}`)).status).toBe(400);
  });

  test("a cursor never widens what a caller sees (it only carries a position)", async () => {
    // Craft a cursor pointing at the very beginning: it still returns only readable repositories.
    const cursor = Buffer.from(JSON.stringify({ s: "updated", k: "9999", i: "ffffffff" })).toString("base64url");
    const page = await read<Page<RepoSummary>>(await get(bob, `/api/repos?cursor=${cursor}&limit=100`));
    expect(page.items.map((r) => r.fullName).filter((n) => n.startsWith("alice/secret"))).toEqual([]);
    expect(page.items.every((r) => r.visibility !== "private" || r.owner.path === "bob")).toBe(true);
  });
});
