/** Forks: who may fork, what a fork keeps, naming, and the fork lists. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page, Repository, RepoSummary } from "../../shared/types";
import type { EventMap } from "../events";
import type { RepoRow } from "../repos-core";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { anonymousCaller, auditEntries, type Caller, del, get, patch, post, read } from "./testing";

let t: TestApp;
let anon: Caller;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, erin: TestUser, admin: TestUser;
let team: ReturnType<TestApp["group"]>;
let counter = 0;

const url = (repo: RepoRow) => `/api/repos/alice/${repo.name}`;

/** A repository of alice with a few commits, a second branch and a tag. */
async function source(options: { visibility?: "private" | "internal" | "public"; name?: string } = {}): Promise<RepoRow> {
  const repo = await t.repo({ owner: alice, name: options.name ?? `source-${++counter}`, visibility: options.visibility ?? "private", init: true, description: "The original" });
  const main = await t.commit(repo, { branch: "main", files: { "a.txt": "a" } });
  await t.commit(repo, { branch: "develop", from: "main", files: { "b.txt": "b" } });
  await t.ctx.repos.git.run(["tag", "v1", main], { gitDir: t.ctx.repos.path(repo.id) });
  return repo;
}

beforeAll(async () => {
  t = await testApp();
  anon = anonymousCaller(t);
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  erin = t.user({ name: "Erin", handle: "erin" });
  admin = t.user({ name: "Root", handle: "root-admin", role: "admin" });
  team = t.group({ name: "Team", slug: "team", admin: carol, members: [[dave, "write"], [erin, "maintain"]] });
});

afterAll(() => t.cleanup());

describe("POST /api/repos/:owner/:repo/forks", () => {
  test("a fork is a copy in the forker's namespace that remembers its parent and gives the forker admin", async () => {
    const repo = await source({ visibility: "public" });
    t.collaborator(repo, bob, "read");
    const created: EventMap["repo.created"][] = [];
    const off = t.ctx.events.on("repo.created", (event) => void created.push(event));
    const res = await post(bob, `${url(repo)}/forks`, {});
    off();
    expect(res.status).toBe(201);
    const fork = await read<Repository>(res);
    expect(fork).toMatchObject({
      name: repo.name,
      fullName: `bob/${repo.name}`,
      owner: { kind: "user", path: "bob" },
      description: "The original",
      defaultBranch: "main",
      isFork: true,
      parent: { id: repo.id, fullName: `alice/${repo.name}` },
      branchCount: 2,
      tagCount: 1,
      empty: false,
      forkCount: 0,
    });
    expect(fork.permissions).toMatchObject({ role: "admin", push: true, admin: true });
    expect(created).toEqual([{ repoId: fork.id, actorId: bob.user.id, forkOf: repo.id }]);
    expect((t.ctx.db.query("SELECT created_by FROM repositories WHERE id = ?").get(fork.id) as { created_by: string }).created_by).toBe(bob.user.id);
    // The copy has its own storage and its own HEAD.
    expect(t.ctx.repos.path(fork.id)).not.toBe(t.ctx.repos.path(repo.id));
    expect(await t.ctx.repos.git.text(["symbolic-ref", "HEAD"], { gitDir: t.ctx.repos.path(fork.id) })).toBe("refs/heads/main\n");
    // The parent counts it.
    expect((await read<Repository>(await get(alice, url(repo)))).forkCount).toBe(1);
    expect(auditEntries(t, "repo.fork")[0]).toMatchObject({ actor_id: bob.user.id, target_id: fork.id, details: { fullName: `bob/${repo.name}`, source: `alice/${repo.name}` } });
  });

  test("a fork keeps the visibility of its parent", async () => {
    for (const visibility of ["private", "internal", "public"] as const) {
      const repo = await source({ visibility });
      t.collaborator(repo, bob, "read");
      const fork = await read<Repository>(await post(bob, `${url(repo)}/forks`));
      expect([visibility, fork.visibility]).toEqual([visibility, visibility]);
      const stranger = await get(erin, `/api/repos/bob/${fork.name}`);
      expect([visibility, stranger.status]).toEqual([visibility, visibility === "private" ? 404 : 200]);
      const anonymous = await get(anon, `/api/repos/bob/${fork.name}`);
      expect([visibility, anonymous.status]).toEqual([visibility, visibility === "public" ? 200 : 404]);
    }
  });

  test("a public repository on a server without public repositories forks as internal", async () => {
    const repo = await source({ visibility: "public" });
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, allowPublicRepos: false });
    try {
      const fork = await read<Repository>(await post(bob, `${url(repo)}/forks`));
      expect(fork.visibility).toBe("internal");
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
  });

  test("anyone who can read the repository may fork it; nobody else", async () => {
    const privateRepo = await source({ visibility: "private" });
    t.collaborator(privateRepo, bob, "read");
    expect((await post(bob, `${url(privateRepo)}/forks`)).status).toBe(201);
    expect((await post(dave, `${url(privateRepo)}/forks`)).status).toBe(404); // cannot read it: does not exist for dave
    expect((await post(anon, `${url(privateRepo)}/forks`)).status).toBe(404);
    const publicRepo = await source({ visibility: "public" });
    expect((await post(dave, `${url(publicRepo)}/forks`)).status).toBe(201);
    expect((await post(anon, `${url(publicRepo)}/forks`)).status).toBe(401);
    const internal = await source({ visibility: "internal" });
    expect((await post(erin, `${url(internal)}/forks`)).status).toBe(201);
    expect((await post(anon, `${url(internal)}/forks`)).status).toBe(404);
    // A fork needs the write scope on the token.
    const readOnly = t.user({ handle: "readonly-forker", scopes: ["read"] });
    expect((await post(readOnly, `${url(publicRepo)}/forks`)).status).toBe(403);
  });

  test("forking can be turned off, for everyone", async () => {
    const repo = await source({ visibility: "public" });
    expect((await patch(alice, url(repo), { allowForking: false })).status).toBe(200);
    for (const who of [bob, alice, admin]) {
      const res = await post(who, `${url(repo)}/forks`);
      expect([who.user.handle, res.status]).toEqual([who.user.handle, 403]);
      expect((await read(res)).error.message).toContain("Forking");
    }
    expect((await read<Repository>(await get(bob, url(repo)))).permissions.fork).toBe(false);
    await patch(alice, url(repo), { allowForking: true });
    expect((await post(bob, `${url(repo)}/forks`)).status).toBe(201);
  });

  test("the name defaults to the original's; a taken name conflicts; another name or namespace can be chosen", async () => {
    const repo = await source({ visibility: "public" });
    expect((await post(bob, `${url(repo)}/forks`)).status).toBe(201);
    const again = await post(bob, `${url(repo)}/forks`);
    expect(again.status).toBe(409);
    expect((await read(again)).error.code).toBe("conflict");
    expect((await post(bob, `${url(repo)}/forks`, { name: repo.name.toUpperCase() })).status).toBe(409); // ignoring case
    const renamed = await read<Repository>(await post(bob, `${url(repo)}/forks`, { name: "My-Take" }));
    expect(renamed).toMatchObject({ fullName: "bob/My-Take", name: "My-Take" });
    expect((await post(bob, `${url(repo)}/forks`, { name: "bad name" })).status).toBe(400);
    expect((await post(bob, `${url(repo)}/forks`, { name: ".bad" })).status).toBe(400);
    // The owner can fork their own repository under another name, not under the same one.
    expect((await post(alice, `${url(repo)}/forks`)).status).toBe(409);
    expect((await post(alice, `${url(repo)}/forks`, { name: `${repo.name}-copy` })).status).toBe(201);
    expect((await post(bob, `${url(repo)}/forks`, { name: "x", extra: 1 })).status).toBe(400);
  });

  test("forking into a group needs maintain or admin there", async () => {
    const repo = await source({ visibility: "public" });
    const into = (who: TestUser, name: string) => post(who, `${url(repo)}/forks`, { namespace: "team", name });
    const fork = await read<Repository>(await into(carol, "by-admin"));
    expect(fork).toMatchObject({ fullName: "team/by-admin", owner: { kind: "group", path: "team" }, isFork: true });
    expect((await into(erin, "by-maintainer")).status).toBe(201);
    expect((await into(dave, "by-writer")).status).toBe(403);
    expect((await into(bob, "by-outsider")).status).toBe(403);
    expect((await post(bob, `${url(repo)}/forks`, { namespace: "alice", name: "into-alice" })).status).toBe(403);
    expect((await post(bob, `${url(repo)}/forks`, { namespace: "nobody" })).status).toBe(404);
    expect((await post(admin, `${url(repo)}/forks`, { namespace: "dave", name: "for-dave" })).status).toBe(201);
    // The group's members get their group roles on the fork.
    expect((await get(dave, "/api/repos/team/by-admin")).status).toBe(200);
  });

  test("personal repositories limited to administrators limit forks into the personal namespace too", async () => {
    const repo = await source({ visibility: "public" });
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, personalRepoCreation: "admins" });
    try {
      expect((await post(bob, `${url(repo)}/forks`)).status).toBe(403);
      expect((await post(carol, `${url(repo)}/forks`, { namespace: "team" })).status).toBe(201);
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
  });

  test("an empty repository can be forked", async () => {
    const empty = await t.repo({ owner: alice, name: `empty-${++counter}`, visibility: "public", defaultBranch: "trunk" });
    const fork = await read<Repository>(await post(bob, `${url(empty)}/forks`));
    expect(fork).toMatchObject({ empty: true, branchCount: 0, defaultBranch: "trunk", isFork: true });
    expect(await t.ctx.repos.git.text(["symbolic-ref", "HEAD"], { gitDir: t.ctx.repos.path(fork.id) })).toBe("refs/heads/trunk\n");
    // The fork is usable: commits land in it only.
    const row = t.ctx.db.query("SELECT * FROM repositories WHERE id = ?").get(fork.id) as RepoRow;
    await t.commit(row, { branch: "trunk", files: { "new.txt": "new" } });
    expect((await read<Repository>(await get(bob, `/api/repos/bob/${empty.name}`))).branchCount).toBe(1);
    expect((await read<Repository>(await get(alice, url(empty)))).branchCount).toBe(0);
  });

  test("an archived repository can be forked; the fork is not archived", async () => {
    const repo = await source({ visibility: "public" });
    await patch(alice, url(repo), { archived: true });
    const fork = await read<Repository>(await post(bob, `${url(repo)}/forks`));
    expect(fork.archived).toBe(false);
    expect(fork.permissions.push).toBe(true);
  });

  test("a fork of a fork points at the fork it was made from", async () => {
    const repo = await source({ visibility: "public" });
    const first = await read<Repository>(await post(bob, `${url(repo)}/forks`));
    const second = await read<Repository>(await post(dave, `/api/repos/bob/${first.name}/forks`));
    expect(second.parent).toEqual({ id: first.id, fullName: `bob/${first.name}` });
    expect((await read<Repository>(await get(alice, url(repo)))).forkCount).toBe(1); // direct forks only
    expect((await read<Repository>(await get(alice, `/api/repos/bob/${first.name}`))).forkCount).toBe(1);
    const root = await read<Page<RepoSummary>>(await get(alice, `${url(repo)}/forks`));
    expect(root.items.map((f) => f.id)).toEqual([first.id]);
    // Deleting the middle one detaches the last one.
    expect((await del(bob, `/api/repos/bob/${first.name}`, { confirm: `bob/${first.name}` })).status).toBe(204);
    const orphan = await read<Repository>(await get(dave, `/api/repos/dave/${second.name}`));
    expect(orphan).toMatchObject({ id: second.id, parent: null, isFork: false, branchCount: 2 });
  });

  test("the fork is independent: its commits stay in it, deleting the parent keeps it", async () => {
    const repo = await source({ visibility: "public" });
    const fork = await read<Repository>(await post(bob, `${url(repo)}/forks`));
    const row = t.ctx.db.query("SELECT * FROM repositories WHERE id = ?").get(fork.id) as RepoRow;
    const sha = await t.commit(row, { branch: "feature", from: "main", files: { "feature.txt": "f" } });
    expect(await t.head(repo, "feature")).toBeNull();
    expect(await t.head(row, "feature")).toBe(sha);
    expect((await del(alice, url(repo), { confirm: `alice/${repo.name}` })).status).toBe(204);
    const after = await read<Repository>(await get(bob, `/api/repos/bob/${fork.name}`));
    expect(after).toMatchObject({ parent: null, isFork: false, branchCount: 3, tagCount: 1 });
    expect(await t.head(row, "feature")).toBe(sha);
  });

  test("unknown repositories", async () => {
    expect((await post(bob, "/api/repos/alice/does-not-exist/forks")).status).toBe(404);
  });
});

describe("GET /api/repos/:owner/:repo/forks", () => {
  test("lists only the forks the caller can read, and counts only those", async () => {
    const repo = await source({ visibility: "public" });
    const publicFork = await read<Repository>(await post(bob, `${url(repo)}/forks`));
    const privateFork = await t.repo({ owner: dave, name: `secret-fork-${++counter}`, visibility: "private", forkOf: repo });
    const internalFork = await read<Repository>(await post(erin, `${url(repo)}/forks`, { name: "internal-fork" }));
    await patch(erin, `/api/repos/erin/internal-fork`, { visibility: "internal" });
    const ids = async (who: Caller) => (await read<Page<RepoSummary>>(await get(who, `${url(repo)}/forks`))).items.map((f) => f.id).sort();
    const count = async (who: Caller) => (await read<Repository>(await get(who, url(repo)))).forkCount;
    const everything = [publicFork.id, privateFork.id, internalFork.id].sort();
    expect(await ids(admin)).toEqual(everything);
    expect(await count(admin)).toBe(3);
    expect(await ids(dave)).toEqual(everything);
    expect(await count(dave)).toBe(3);
    expect(await ids(alice)).toEqual([publicFork.id, internalFork.id].sort()); // alice cannot read dave's private fork
    expect(await count(alice)).toBe(2);
    expect(await ids(bob)).toEqual([publicFork.id, internalFork.id].sort());
    expect(await ids(anon)).toEqual([publicFork.id]);
    expect(await count(anon)).toBe(1);
  });

  test("needs read access to the repository", async () => {
    const repo = await source({ visibility: "private" });
    expect((await get(bob, `${url(repo)}/forks`)).status).toBe(404);
    expect((await get(anon, `${url(repo)}/forks`)).status).toBe(404);
    expect((await get(alice, `${url(repo)}/forks`)).status).toBe(200);
  });

  test("pages through the forks", async () => {
    const repo = await source({ visibility: "public" });
    const made: string[] = [];
    for (const who of [bob, dave, erin]) made.push((await read<Repository>(await post(who, `${url(repo)}/forks`))).id);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Page<RepoSummary> = await read(await get(anon, `${url(repo)}/forks?limit=2${cursor ? `&cursor=${cursor}` : ""}`));
      seen.push(...page.items.map((f) => f.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(2);
    expect(seen.sort()).toEqual(made.sort());
  });
});
