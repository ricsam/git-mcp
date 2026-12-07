/** Creating, reading, updating, deleting and transferring repositories. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { NamespaceDetail, Page, Repository, RepoSummary } from "../../shared/types";
import { branchRef } from "../../shared/refs";
import type { EventMap } from "../events";
import { commitOf, getCommit, repoGit } from "../git/read";
import { gitIdentityOf, type RepoRow } from "../repos-core";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, TEST_BASE_URL, testApp, type TestUser } from "../test-utils";
import { anonymousCaller, auditEntries, type Caller, del, get, patch, post, read } from "./testing";

let t: TestApp;
let anon: Caller;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, admin: TestUser;
let reader: TestUser, writer: TestUser, maintainer: TestUser, collabAdmin: TestUser;
let team: ReturnType<TestApp["group"]>;
let counter = 0;

const withSettings = async (change: Partial<ReturnType<typeof getInstanceSettings>>, run: () => Promise<void>) => {
  const before = getInstanceSettings(t.ctx.db);
  setInstanceSettings(t.ctx.db, { ...before, ...change });
  try {
    await run();
  } finally {
    setInstanceSettings(t.ctx.db, before);
  }
};

/** Records events of a kind while `run` executes. */
async function events<K extends keyof EventMap>(name: K, run: () => Promise<void>): Promise<EventMap[K][]> {
  const seen: EventMap[K][] = [];
  const off = t.ctx.events.on(name, (event) => void seen.push(event));
  try {
    await run();
    await t.ctx.events.drain();
  } finally {
    off();
  }
  return seen;
}

/** A fresh private repository of alice with one collaborator of every role. */
async function fresh(options: { visibility?: "private" | "internal" | "public"; init?: boolean } = {}): Promise<RepoRow> {
  const repo = await t.repo({ owner: alice, name: `fixture-${++counter}`, visibility: options.visibility ?? "private", init: options.init });
  t.collaborator(repo, reader, "read");
  t.collaborator(repo, writer, "write");
  t.collaborator(repo, maintainer, "maintain");
  t.collaborator(repo, collabAdmin, "admin");
  return repo;
}
const url = (repo: RepoRow) => `/api/repos/alice/${repo.name}`;

beforeAll(async () => {
  t = await testApp();
  anon = anonymousCaller(t);
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  admin = t.user({ name: "Root", handle: "root-admin", role: "admin" });
  reader = t.user({ handle: "reader" });
  writer = t.user({ handle: "writer" });
  maintainer = t.user({ handle: "maintainer" });
  collabAdmin = t.user({ handle: "collab-admin" });
  team = t.group({ name: "Team", slug: "team", admin: carol, members: [[dave, "maintain"], [bob, "write"], [reader, "read"]] });
});

afterAll(() => t.cleanup());

describe("POST /api/repos", () => {
  test("creates an empty repository in the caller's namespace with the instance's default branch", async () => {
    await withSettings({ defaultBranch: "trunk" }, async () => {
      const res = await post(alice, "/api/repos", { name: "First", visibility: "private" });
      expect(res.status).toBe(201);
      const repo = await read<Repository>(res);
      expect(repo).toMatchObject({
        name: "First",
        fullName: "alice/First",
        owner: { kind: "user", path: "alice" },
        visibility: "private",
        defaultBranch: "trunk",
        empty: true,
        archived: false,
        isFork: false,
        parent: null,
        description: "",
        branchCount: 0,
        tagCount: 0,
        forkCount: 0,
      });
      expect(repo.permissions).toMatchObject({ role: "admin", read: true, push: true, maintain: true, admin: true });
      expect(repo.cloneUrls.https).toBe(`${TEST_BASE_URL}/alice/First.git`);
      expect(repo.settings).toEqual({ allowForking: true, mergeMethods: ["merge", "squash", "fast_forward", "rebase"], defaultMergeMethod: "merge", deleteBranchOnMerge: false });
      const row = t.ctx.db.query("SELECT * FROM repositories WHERE id = ?").get(repo.id) as RepoRow;
      expect(row.created_by).toBe(alice.user.id);
      expect(await t.ctx.repos.git.text(["symbolic-ref", "HEAD"], { gitDir: t.ctx.repos.path(repo.id) })).toBe("refs/heads/trunk\n");
    });
  });

  test("names: valid names keep their case; invalid ones are refused; duplicates conflict ignoring case", async () => {
    for (const name of ["", " ", "a b", ".hidden", "-dash", "x.git", "bad..name", "ends.", "slash/name", "ünï", "x".repeat(101)]) {
      const res = await post(alice, "/api/repos", { name, visibility: "private" });
      expect([name, res.status]).toEqual([name, 400]);
    }
    expect((await post(alice, "/api/repos", { name: "My_Repo-1.0", visibility: "private" })).status).toBe(201);
    const duplicate = await post(alice, "/api/repos", { name: "my_repo-1.0", visibility: "internal" });
    expect(duplicate.status).toBe(409);
    expect((await read(duplicate)).error.code).toBe("conflict");
    // The same name is fine in another namespace.
    expect((await post(bob, "/api/repos", { name: "My_Repo-1.0", visibility: "private" })).status).toBe(201);
  });

  test("the body is validated: unknown fields, visibility, description", async () => {
    expect((await post(alice, "/api/repos", { name: "v1" })).status).toBe(400);
    expect((await post(alice, "/api/repos", { name: "v2", visibility: "secret" })).status).toBe(400);
    expect((await post(alice, "/api/repos", { name: "v3", visibility: "private", owner: "bob" })).status).toBe(400);
    expect((await post(alice, "/api/repos", { name: "v4", visibility: "private", description: "bell\u0007" })).status).toBe(400);
    expect((await post(alice, "/api/repos", { name: "v4b", visibility: "private", description: "separator\u2028here" })).status).toBe(400);
    expect((await post(alice, "/api/repos", { name: "v5", visibility: "private", description: "x".repeat(1001) })).status).toBe(400);
    expect((await alice.request("/api/repos", { method: "POST", body: "not json" })).status).toBe(400);
    expect((await alice.request("/api/repos", { method: "POST", body: "x".repeat(100_000) })).status).toBe(413);
    const ok = await read<Repository>(await post(alice, "/api/repos", { name: "v6", visibility: "private", description: "  spaced out  " }));
    expect(ok.description).toBe("spaced out");
    // Line breaks are fine (the settings page edits the description in a text area); they are stored as \n.
    const multi = await read<Repository>(await post(alice, "/api/repos", { name: "v7", visibility: "private", description: "first line\r\nsecond line\n" }));
    expect(multi.description).toBe("first line\nsecond line");
  });

  test("default branch: custom names work, invalid ones are refused", async () => {
    const repo = await read<Repository>(await post(alice, "/api/repos", { name: "branchy", visibility: "private", defaultBranch: "release/1.x" }));
    expect(repo.defaultBranch).toBe("release/1.x");
    expect(await t.ctx.repos.git.text(["symbolic-ref", "HEAD"], { gitDir: t.ctx.repos.path(repo.id) })).toBe("refs/heads/release/1.x\n");
    for (const defaultBranch of ["a..b", "refs/heads/x", "-x", "with space", "HEAD", "x.lock"]) {
      const res = await post(alice, "/api/repos", { name: "branchy-bad", visibility: "private", defaultBranch });
      expect([defaultBranch, res.status]).toEqual([defaultBranch, 400]);
    }
  });

  test("the namespace: own by default, groups need maintain or admin, other people's namespaces are off limits", async () => {
    const inTeam = (who: TestUser, name: string) => post(who, "/api/repos", { namespace: "team", name, visibility: "private" });
    expect((await inTeam(carol, "by-admin")).status).toBe(201);
    expect((await inTeam(dave, "by-maintainer")).status).toBe(201);
    expect((await inTeam(bob, "by-writer")).status).toBe(403);
    expect((await inTeam(reader, "by-reader")).status).toBe(403);
    expect((await inTeam(alice, "by-stranger")).status).toBe(403);
    const created = await read<Repository>(await inTeam(admin, "by-instance-admin"));
    expect(created.fullName).toBe("team/by-instance-admin");
    expect(created.owner).toMatchObject({ kind: "group", path: "team" });
    expect((await post(alice, "/api/repos", { namespace: "bob", name: "intruder", visibility: "private" })).status).toBe(403);
    expect((await post(alice, "/api/repos", { namespace: "nobody", name: "ghost", visibility: "private" })).status).toBe(404);
    expect((await post(alice, "/api/repos", { namespace: "ALICE", name: "explicit-own", visibility: "private" })).status).toBe(201);
    expect((await post(admin, "/api/repos", { namespace: "alice", name: "made-by-admin", visibility: "private" })).status).toBe(201);
    // The creator of a group repository is recorded; permissions follow the group role.
    const row = t.ctx.db.query("SELECT created_by FROM repositories WHERE name = 'by-maintainer'").get() as { created_by: string };
    expect(row.created_by).toBe(dave.user.id);
  });

  test("personal repositories can be limited to administrators", async () => {
    await withSettings({ personalRepoCreation: "admins" }, async () => {
      const res = await post(alice, "/api/repos", { name: "not-allowed", visibility: "private" });
      expect(res.status).toBe(403);
      expect((await read(res)).error.message).toContain("administrators");
      expect((await post(admin, "/api/repos", { name: "admin-repo", visibility: "private" })).status).toBe(201);
      expect((await post(carol, "/api/repos", { namespace: "team", name: "group-still-ok", visibility: "private" })).status).toBe(201);
    });
  });

  test("public repositories can be turned off", async () => {
    await withSettings({ allowPublicRepos: false }, async () => {
      const res = await post(alice, "/api/repos", { name: "nope-public", visibility: "public" });
      expect(res.status).toBe(403);
      expect((await post(alice, "/api/repos", { name: "yes-internal", visibility: "internal" })).status).toBe(201);
    });
    expect((await post(alice, "/api/repos", { name: "yes-public", visibility: "public" })).status).toBe(201);
  });

  test("initReadme creates a first commit authored by the caller", async () => {
    const repo = await read<Repository>(await post(alice, "/api/repos", { name: "with-readme", visibility: "private", description: "Hello there", initReadme: true }));
    expect(repo.empty).toBe(false);
    expect(repo.branchCount).toBe(1);
    expect(repo.pushedAt).not.toBeNull();
    const git = repoGit(t.ctx.repos, repo.id);
    const sha = (await commitOf(git, branchRef("main")))!;
    const commit = (await getCommit(git, sha))!;
    expect(commit.subject).toBe("Initial commit");
    expect(commit.author).toMatchObject({ name: "Alice", email: alice.user.email });
    const readme = await t.ctx.repos.git.text(["show", `${sha}:README.md`], { gitDir: t.ctx.repos.path(repo.id) });
    expect(readme).toBe("# with-readme\n\nHello there\n");
    // Without it the repository is empty.
    const empty = await read<Repository>(await post(alice, "/api/repos", { name: "no-readme", visibility: "private", initReadme: false }));
    expect(empty).toMatchObject({ empty: true, branchCount: 0, pushedAt: null });
  });

  test("the identity of a commit made for a user: noreply address without an email, no failing display names", async () => {
    const noMail = t.user({ name: "Quiet Quentin", handle: "quentin" });
    t.ctx.db.query("UPDATE users SET email = NULL WHERE id = ?").run(noMail.user.id);
    const repo = await read<Repository>(await post(noMail, "/api/repos", { name: "quiet", visibility: "private", initReadme: true }));
    const git = repoGit(t.ctx.repos, repo.id);
    const commit = (await getCommit(git, (await commitOf(git, branchRef("main")))!))!;
    expect(commit.author).toMatchObject({ name: "Quiet Quentin", email: "quentin@users.noreply.127.0.0.1" });

    // A display name git would refuse falls back to the handle; the commit succeeds.
    const odd = t.user({ name: "<>", handle: "oddname" });
    const res = await post(odd, "/api/repos", { name: "odd", visibility: "private", initReadme: true });
    expect(res.status).toBe(201);
    const oddRepo = await read<Repository>(res);
    const oddGit = repoGit(t.ctx.repos, oddRepo.id);
    expect((await getCommit(oddGit, (await commitOf(oddGit, branchRef("main")))!))!.author.name).toBe("oddname");
  });

  test("gitIdentityOf", () => {
    const config = t.ctx.config;
    const id = (name: string, email: string | null) => gitIdentityOf(config, { name, email, handle: "hh" });
    expect(id("Jane Doe", "jane@example.com")).toEqual({ name: "Jane Doe", email: "jane@example.com" });
    expect(id("  Jane\n<Doe>  ", "<jane@example.com>")).toEqual({ name: "Jane Doe", email: "jane@example.com" });
    expect(id("'", "x")).toEqual({ name: "hh", email: "hh@users.noreply.127.0.0.1" });
    expect(id("...;", null).name).toBe("hh");
    expect(id("J. R.", null).name).toBe("J. R.");
    expect(gitIdentityOf({ ...config, baseUrl: "https://git.example.org" }, { name: "A", email: null, handle: "aa" }).email).toBe("aa@users.noreply.git.example.org");
    expect(gitIdentityOf({ ...config, baseUrl: "http://[::1]:3000" }, { name: "A", email: null, handle: "aa" }).email).toBe("aa@users.noreply.--1");
  });

  test("callers: anonymous is asked to sign in, tokens need the write scope, sessions need the site's origin", async () => {
    expect((await post(anon, "/api/repos", { name: "anon", visibility: "private" })).status).toBe(401);
    const readOnly = t.user({ handle: "readonly", scopes: ["read"] });
    expect((await post(readOnly, "/api/repos", { name: "ro", visibility: "private" })).status).toBe(403);
    const session = bob.sessionHeaders();
    const viaSession = await t.request("/api/repos", { method: "POST", headers: session, body: JSON.stringify({ name: "via-session", visibility: "private" }) });
    expect(viaSession.status).toBe(201);
    const foreign = await t.request("/api/repos", { method: "POST", headers: { ...bob.sessionHeaders(), Origin: "https://evil.example" }, body: JSON.stringify({ name: "via-evil", visibility: "private" }) });
    expect(foreign.status).toBe(403);
  });

  test("the creation is audited", async () => {
    const res = await post(alice, "/api/repos", { name: "audited", visibility: "internal" });
    const repo = await read<Repository>(res);
    const entry = auditEntries(t, "repo.create").find((e) => e.target_id === repo.id)!;
    expect(entry).toMatchObject({ actor_id: alice.user.id, target_type: "repo", details: { fullName: "alice/audited", visibility: "internal" } });
  });
});

describe("GET /api/repos/:owner/:repo", () => {
  test("returns the repository with counts, clone URLs and the caller's permissions", async () => {
    const repo = await fresh({ init: true });
    const sha = await t.commit(repo, { branch: "main", files: { "a.txt": "a" } });
    await t.commit(repo, { branch: "develop", from: "main", files: { "b.txt": "b" } });
    await t.ctx.repos.git.run(["tag", "v1", sha], { gitDir: t.ctx.repos.path(repo.id) });
    const body = await read<Repository>(await get(alice, url(repo)));
    expect(body).toMatchObject({ id: repo.id, branchCount: 2, tagCount: 1, empty: false, defaultBranch: "main", forkCount: 0 });
    expect(body.cloneUrls).toEqual({ https: `${TEST_BASE_URL}/alice/${repo.name}.git`, ssh: `git@127.0.0.1:alice/${repo.name}.git` });
  });

  test("the address ignores case and a trailing .git", async () => {
    const repo = await t.repo({ owner: alice, name: "MixedCase", visibility: "public" });
    for (const path of ["/api/repos/alice/MixedCase", "/api/repos/ALICE/mixedcase", "/api/repos/alice/MixedCase.git", "/api/repos/Alice/MIXEDCASE.GIT"])
      expect([path, (await get(anon, path)).status]).toEqual([path, 200]);
    expect((await read<Repository>(await get(anon, "/api/repos/alice/mixedcase"))).id).toBe(repo.id);
  });

  test("permissions follow the role; anonymous visitors of public repositories only read", async () => {
    const repo = await fresh({ visibility: "public" });
    const permissions = async (who: Caller) => (await read<Repository>(await get(who, url(repo)))).permissions;
    expect(await permissions(anon)).toEqual({ role: null, read: true, push: false, openMergeRequest: false, fork: false, maintain: false, admin: false });
    expect(await permissions(bob)).toEqual({ role: null, read: true, push: false, openMergeRequest: false, fork: true, maintain: false, admin: false });
    expect(await permissions(reader)).toMatchObject({ role: "read", push: false, maintain: false, admin: false });
    expect(await permissions(writer)).toMatchObject({ role: "write", push: true, openMergeRequest: true, maintain: false });
    expect(await permissions(maintainer)).toMatchObject({ role: "maintain", maintain: true, admin: false });
    expect(await permissions(collabAdmin)).toMatchObject({ role: "admin", admin: true });
    expect(await permissions(admin)).toMatchObject({ role: "admin", admin: true });
  });

  test("unreadable and unknown repositories look the same", async () => {
    const repo = await fresh();
    const hidden = await get(bob, url(repo));
    const missing = await get(bob, "/api/repos/alice/does-not-exist");
    expect(hidden.status).toBe(404);
    expect(await read(hidden)).toEqual(await read(missing));
    expect((await get(anon, url(repo))).status).toBe(404);
    expect((await get(bob, "/api/repos/nobody/anything")).status).toBe(404);
  });
});

describe("PATCH /api/repos/:owner/:repo", () => {
  test("settings need maintain; name, visibility and archived need admin", async () => {
    const callers: [string, TestUser | null, number, number][] = [
      // [caller, who, status for a setting, status for a rename]
      ["anonymous", null, 404, 404],
      ["stranger", bob, 404, 404],
      ["reader", reader, 403, 403],
      ["writer", writer, 403, 403],
      ["maintainer", maintainer, 200, 403],
      ["collaborator admin", collabAdmin, 200, 200],
      ["owner", alice, 200, 200],
      ["instance admin", admin, 200, 200],
    ];
    // Every cell gets its own repository: a successful rename or archiving changes what the next call would address.
    for (const [label, who, setting, rename] of callers) {
      const call = who ?? anon;
      const statuses = {
        setting: (await patch(call, url(await fresh()), { description: "changed" })).status,
        rename: (await patch(call, url(await fresh()), { name: `renamed-${++counter}` })).status,
        visibility: (await patch(call, url(await fresh()), { visibility: "internal" })).status,
        archive: (await patch(call, url(await fresh()), { archived: true })).status,
      };
      expect([label, statuses]).toEqual([label, { setting, rename, visibility: rename, archive: rename }]);
    }
    // A public repository: anonymous callers are asked to sign in, signed-in readers are refused.
    const open = await fresh({ visibility: "public" });
    expect((await patch(anon, url(open), { description: "x" })).status).toBe(401);
    expect((await patch(bob, url(open), { description: "x" })).status).toBe(403);
  });

  test("fields that do not change are no-ops and need no role", async () => {
    const repo = await fresh();
    const res = await patch(maintainer, url(repo), { description: "same", name: repo.name, visibility: "private", archived: false });
    expect(res.status).toBe(200);
    expect((await patch(maintainer, url(repo), {})).status).toBe(200);
    expect((await patch(writer, url(repo), {})).status).toBe(403);
  });

  test("description, forking and merge settings", async () => {
    const repo = await fresh();
    const body = await read<Repository>(await patch(maintainer, url(repo), { description: "  A fine repository  ", allowForking: false, deleteBranchOnMerge: true }));
    expect(body.description).toBe("A fine repository");
    expect(body.settings).toMatchObject({ allowForking: false, deleteBranchOnMerge: true });
    expect(body.permissions.fork).toBe(false);
    expect(body.updatedAt >= repo.updated_at).toBe(true);

    // Methods are stored in a fixed order without duplicates.
    const methods = await read<Repository>(await patch(maintainer, url(repo), { mergeMethods: ["rebase", "squash", "squash"], defaultMergeMethod: "squash" }));
    expect(methods.settings).toMatchObject({ mergeMethods: ["squash", "rebase"], defaultMergeMethod: "squash" });
    // Changing the allowed methods away from the default needs a new default.
    const away = await patch(maintainer, url(repo), { mergeMethods: ["rebase"] });
    expect(away.status).toBe(400);
    expect((await read(away)).error.message).toContain("default merge method");
    expect((await patch(maintainer, url(repo), { defaultMergeMethod: "fast_forward" })).status).toBe(400);
    expect((await patch(maintainer, url(repo), { mergeMethods: [] })).status).toBe(400);
    expect((await patch(maintainer, url(repo), { mergeMethods: ["octopus"] })).status).toBe(400);
    expect((await patch(maintainer, url(repo), { defaultMergeMethod: "octopus" })).status).toBe(400);
    const both = await read<Repository>(await patch(maintainer, url(repo), { mergeMethods: ["fast_forward"], defaultMergeMethod: "fast_forward" }));
    expect(both.settings.mergeMethods).toEqual(["fast_forward"]);
    // Unchanged after the refusals.
    expect((await read<Repository>(await get(alice, url(repo)))).settings).toMatchObject({ mergeMethods: ["fast_forward"], defaultMergeMethod: "fast_forward" });
  });

  test("unknown fields and wrong types are refused", async () => {
    const repo = await fresh();
    for (const body of [{ owner: "bob" }, { id: "x" }, { description: 5 }, { archived: "yes" }, { visibility: "secret" }, { allowForking: 1 }, { description: "a\u0007b" }, { description: "x".repeat(1001) }])
      expect([JSON.stringify(body), (await patch(alice, url(repo), body)).status]).toEqual([JSON.stringify(body), 400]);
  });

  test("the default branch must exist, and HEAD follows", async () => {
    const repo = await fresh({ init: true });
    await t.commit(repo, { branch: "develop", from: "main", files: { "d.txt": "d" } });
    const head = () => t.ctx.repos.git.text(["symbolic-ref", "HEAD"], { gitDir: t.ctx.repos.path(repo.id) });
    expect(await head()).toBe("refs/heads/main\n");
    const missing = await patch(maintainer, url(repo), { defaultBranch: "nope" });
    expect(missing.status).toBe(400);
    expect((await read(missing)).error.message).toContain("does not exist");
    expect((await patch(maintainer, url(repo), { defaultBranch: "bad..name" })).status).toBe(400);
    expect(await head()).toBe("refs/heads/main\n");
    const moved = await read<Repository>(await patch(maintainer, url(repo), { defaultBranch: "develop" }));
    expect(moved.defaultBranch).toBe("develop");
    expect(await head()).toBe("refs/heads/develop\n");
    expect((t.ctx.db.query("SELECT default_branch FROM repositories WHERE id = ?").get(repo.id) as { default_branch: string }).default_branch).toBe("develop");
    // A tag with that name is not a branch.
    await t.ctx.repos.git.run(["tag", "v2", "develop"], { gitDir: t.ctx.repos.path(repo.id) });
    expect((await patch(maintainer, url(repo), { defaultBranch: "v2" })).status).toBe(400);
    // Callers below maintain cannot move it.
    expect((await patch(writer, url(repo), { defaultBranch: "main" })).status).toBe(403);
  });

  test("an empty repository accepts any valid default branch name", async () => {
    const repo = await fresh();
    const res = await patch(maintainer, url(repo), { defaultBranch: "trunk" });
    expect(res.status).toBe(200);
    expect(await t.ctx.repos.git.text(["symbolic-ref", "HEAD"], { gitDir: t.ctx.repos.path(repo.id) })).toBe("refs/heads/trunk\n");
    await t.commit(repo, { branch: "trunk", files: { "x": "x" } });
    expect((await read<Repository>(await get(alice, url(repo)))).defaultBranch).toBe("trunk");
  });

  test("renaming: new URLs work, old ones do not, the disk stays, the event and audit entry say what happened", async () => {
    const repo = await fresh({ init: true });
    const diskBefore = t.ctx.repos.path(repo.id);
    const renamed = await events("repo.renamed", async () => {
      const res = await patch(collabAdmin, url(repo), { name: "Fresh-Name" });
      expect(res.status).toBe(200);
      const body = await read<Repository>(res);
      expect(body).toMatchObject({ name: "Fresh-Name", fullName: "alice/Fresh-Name", id: repo.id });
      expect(body.cloneUrls.https).toBe(`${TEST_BASE_URL}/alice/Fresh-Name.git`);
    });
    expect(renamed).toEqual([{ repoId: repo.id, actorId: collabAdmin.user.id, from: `alice/${repo.name}`, to: "alice/Fresh-Name" }]);
    expect((await get(alice, url(repo))).status).toBe(404);
    expect((await get(alice, "/api/repos/alice/fresh-name")).status).toBe(200);
    expect(t.ctx.repos.path(repo.id)).toBe(diskBefore);
    expect(t.ctx.repos.exists(repo.id)).toBe(true);
    expect(auditEntries(t, "repo.rename")[0]).toMatchObject({ target_id: repo.id, details: { from: `alice/${repo.name}`, to: "alice/Fresh-Name" } });
    // Collaborators and everything else follow the repository.
    expect((await get(reader, "/api/repos/alice/Fresh-Name")).status).toBe(200);
  });

  test("renaming: invalid names, taken names (ignoring case), and a case-only change", async () => {
    const repo = await fresh();
    const other = await fresh();
    for (const name of ["", "a b", ".x", "y.git", "z..z"]) expect([name, (await patch(alice, url(repo), { name })).status]).toEqual([name, 400]);
    const taken = await patch(alice, url(repo), { name: other.name.toUpperCase() });
    expect(taken.status).toBe(409);
    expect((await get(alice, url(repo))).status).toBe(200); // unchanged
    // Only the case changes: allowed (it is the same repository).
    const recased = await patch(alice, url(repo), { name: repo.name.toUpperCase() });
    expect(recased.status).toBe(200);
    expect((await read<Repository>(recased)).name).toBe(repo.name.toUpperCase());
    // Taking a name that another namespace uses is fine.
    expect((await patch(alice, url(repo), { name: "shared-name-ok" })).status).toBe(200);
  });

  test("visibility: admins change it, an event says so, public can be turned off", async () => {
    const repo = await fresh();
    const seen = await events("repo.visibility", async () => {
      const res = await patch(alice, url(repo), { visibility: "internal" });
      expect((await read<Repository>(res)).visibility).toBe("internal");
    });
    expect(seen).toEqual([{ repoId: repo.id, actorId: alice.user.id, from: "private", to: "internal" }]);
    expect((await get(bob, url(repo))).status).toBe(200); // internal: every signed-in user reads
    expect((await get(anon, url(repo))).status).toBe(404);
    expect((await patch(alice, url(repo), { visibility: "private" })).status).toBe(200);
    expect((await get(bob, url(repo))).status).toBe(404); // hidden again
    expect(auditEntries(t, "repo.visibility")[0]).toMatchObject({ target_id: repo.id, details: { from: "internal", to: "private" } });
    await withSettings({ allowPublicRepos: false }, async () => {
      expect((await patch(alice, url(repo), { visibility: "public" })).status).toBe(403);
      expect((await patch(alice, url(repo), { visibility: "internal" })).status).toBe(200);
    });
    const unchanged = await events("repo.visibility", async () => void (await patch(alice, url(repo), { visibility: "internal" })));
    expect(unchanged).toEqual([]);
  });

  test("archiving: read-only until an admin un-archives it", async () => {
    const repo = await fresh();
    const archived = await read<Repository>(await patch(alice, url(repo), { archived: true }));
    expect(archived).toMatchObject({ archived: true });
    expect(archived.permissions).toMatchObject({ push: false, openMergeRequest: false, admin: true });
    expect(t.ctx.db.query("SELECT archived_at FROM repositories WHERE id = ?").get(repo.id)).toMatchObject({ archived_at: expect.any(String) });
    expect(auditEntries(t, "repo.archive")[0]).toMatchObject({ target_id: repo.id });

    // Everything else is refused, for every role.
    for (const who of [alice, admin, maintainer, collabAdmin]) {
      const res = await patch(who, url(repo), { description: "edit" });
      expect([who.user.handle, res.status]).toEqual([who.user.handle, 403]);
      expect((await read(res)).error.message).toContain("archived");
    }
    expect((await patch(alice, url(repo), { archived: false, description: "edit while unarchiving" })).status).toBe(403);
    expect((await patch(alice, url(repo), { archived: false, name: "other-name" })).status).toBe(403);
    expect((await patch(alice, url(repo), { archived: true })).status).toBe(200); // already archived: a no-op
    expect((await patch(maintainer, url(repo), { archived: false })).status).toBe(403); // admins only
    expect((await patch(writer, url(repo), { archived: false })).status).toBe(403);

    const restored = await read<Repository>(await patch(collabAdmin, url(repo), { archived: false }));
    expect(restored.archived).toBe(false);
    expect(restored.permissions.push).toBe(true);
    expect(auditEntries(t, "repo.unarchive")[0]).toMatchObject({ target_id: repo.id });
    expect((await patch(maintainer, url(repo), { description: "editable again" })).status).toBe(200);
  });

  test("settings changes are audited with what changed", async () => {
    const repo = await fresh();
    await patch(maintainer, url(repo), { description: "audited description", allowForking: false });
    const entry = auditEntries(t, "repo.update").find((e) => e.target_id === repo.id)!;
    expect(entry.actor_id).toBe(maintainer.user.id);
    expect(entry.details!.changes).toEqual({ description: { from: "", to: "audited description" }, allowForking: { from: true, to: false } });
  });
});

describe("DELETE /api/repos/:owner/:repo", () => {
  test("needs admin and the full name typed", async () => {
    const repo = await fresh();
    for (const who of [anon, bob, reader, writer, maintainer]) {
      const res = await del(who, url(repo), { confirm: `alice/${repo.name}` });
      expect([404, 401, 403]).toContain(res.status);
    }
    expect((await get(alice, url(repo))).status).toBe(200);
    expect((await del(alice, url(repo))).status).toBe(400); // no body
    expect((await del(alice, url(repo), { confirm: repo.name })).status).toBe(400);
    expect((await del(alice, url(repo), { confirm: "alice/other" })).status).toBe(400);
    expect((await get(alice, url(repo))).status).toBe(200);
    expect((await del(collabAdmin, url(repo), { confirm: ` ALICE/${repo.name.toUpperCase()} ` })).status).toBe(204);
    expect((await get(alice, url(repo))).status).toBe(404);
    expect(auditEntries(t, "repo.delete")[0]).toMatchObject({ target_id: repo.id, details: { fullName: `alice/${repo.name}` } });
  });

  test("removes the repository from disk and everything attached to it; forks survive", async () => {
    const repo = await fresh({ init: true });
    const fork = await t.repo({ owner: bob, name: "survivor", visibility: "private", forkOf: repo });
    t.ctx.db.query("INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, created_at, updated_at) VALUES (?, ?, 'main', 'write', 'write', ?, ?)").run(crypto.randomUUID(), repo.id, "2026-01-01", "2026-01-01");
    await post(alice, `${url(repo)}/invitations`, { user: "bob", role: "read" });
    expect(t.ctx.repos.exists(repo.id)).toBe(true);
    const deleting = await events("repo.deleting", async () => void (await del(alice, url(repo), { confirm: `alice/${repo.name}` })));
    expect(deleting).toEqual([{ repoId: repo.id, actorId: alice.user.id }]);
    expect(t.ctx.repos.exists(repo.id)).toBe(false);
    for (const table of ["repo_members", "repo_invitations", "branch_protections"])
      expect([table, (t.ctx.db.query(`SELECT count(*) AS n FROM ${table} WHERE repo_id = ?`).get(repo.id) as { n: number }).n]).toEqual([table, 0]);
    // The fork lives on, without a parent, and keeps its commits.
    const survivor = await read<Repository>(await get(bob, "/api/repos/bob/survivor"));
    expect(survivor).toMatchObject({ id: fork.id, parent: null, isFork: false, branchCount: 1 });
    expect(t.ctx.repos.exists(fork.id)).toBe(true);
  });

  test("archived repositories can be deleted", async () => {
    const repo = await fresh();
    await patch(alice, url(repo), { archived: true });
    expect((await del(alice, url(repo), { confirm: `alice/${repo.name}` })).status).toBe(204);
  });

  test("tokens need the write scope", async () => {
    const readOnly = t.user({ handle: "ro-deleter", scopes: ["read"] });
    const repo = await t.repo({ owner: readOnly, name: "mine", visibility: "private" });
    expect((await del(readOnly, "/api/repos/ro-deleter/mine", { confirm: "ro-deleter/mine" })).status).toBe(403);
    expect(t.ctx.repos.exists(repo.id)).toBe(true);
  });
});

describe("POST /api/repos/:owner/:repo/transfer", () => {
  /** A repository in carol's personal namespace (she is admin of the team) with the usual collaborators. */
  async function carols(init = false): Promise<RepoRow> {
    const repo = await t.repo({ owner: carol, name: `carols-${++counter}`, visibility: "private", init });
    t.collaborator(repo, reader, "read");
    t.collaborator(repo, writer, "write");
    return repo;
  }

  test("moves the repository to a group the caller can create repositories in; URLs change, the disk does not", async () => {
    const repo = await carols(true);
    const disk = t.ctx.repos.path(repo.id);
    const renamed = await events("repo.renamed", async () => {
      const res = await post(carol, `/api/repos/carol/${repo.name}/transfer`, { namespace: "team" });
      expect(res.status).toBe(200);
      const body = await read<Repository>(res);
      expect(body).toMatchObject({ id: repo.id, fullName: `team/${repo.name}`, owner: { kind: "group", path: "team" } });
      expect(body.cloneUrls.https).toBe(`${TEST_BASE_URL}/team/${repo.name}.git`);
    });
    expect(renamed).toEqual([{ repoId: repo.id, actorId: carol.user.id, from: `carol/${repo.name}`, to: `team/${repo.name}` }]);
    expect((await get(carol, `/api/repos/carol/${repo.name}`)).status).toBe(404);
    expect((await get(carol, `/api/repos/team/${repo.name}`)).status).toBe(200);
    expect((await get(dave, `/api/repos/team/${repo.name}`)).status).toBe(200); // group members now have their group role
    expect((await get(alice, `/api/repos/team/${repo.name}`)).status).toBe(404); // alice has none
    expect(t.ctx.repos.path(repo.id)).toBe(disk);
    expect(t.ctx.repos.exists(repo.id)).toBe(true);
    expect(auditEntries(t, "repo.transfer")[0]).toMatchObject({ target_id: repo.id, details: { from: `carol/${repo.name}`, to: `team/${repo.name}` } });
    // Direct collaborators keep their access.
    expect((await get(reader, `/api/repos/team/${repo.name}`)).status).toBe(200);
    expect((await get(writer, `/api/repos/team/${repo.name}`)).status).toBe(200);
  });

  test("the caller must be able to create repositories in the target namespace", async () => {
    const repo = await fresh();
    const outsiders = t.group({ name: "Outsiders", slug: "outsiders", admin: bob });
    // alice is admin of her repository but has no role in the team, in outsiders or in bob's namespace.
    for (const namespace of ["team", outsiders.slug, "bob"]) expect([namespace, (await post(alice, `${url(repo)}/transfer`, { namespace })).status]).toEqual([namespace, 403]);
    expect((await post(alice, `${url(repo)}/transfer`, { namespace: "nobody" })).status).toBe(404);
    expect((await get(alice, url(repo))).status).toBe(200);
    // bob is a writer in the team and an admin collaborator of this repository: that is not enough to take the
    // repository out of the team, even into namespaces he may create repositories in.
    const grouped = await t.repo({ owner: team, name: `grouped-${++counter}`, visibility: "private", createdBy: carol });
    t.collaborator(grouped, bob, "admin");
    for (const namespace of ["outsiders", "bob"]) expect([namespace, (await post(bob, `/api/repos/team/${grouped.name}/transfer`, { namespace })).status]).toEqual([namespace, 403]);
    expect((await get(bob, `/api/repos/team/${grouped.name}`)).status).toBe(200); // still in the team
    // carol, an admin of the team, can move it to her own namespace.
    expect((await post(carol, `/api/repos/team/${grouped.name}/transfer`, { namespace: "carol" })).status).toBe(200);
    // An admin collaborator on someone's personal repository cannot move it either.
    const personal = await carols();
    t.collaborator(personal, bob, "admin");
    expect((await post(bob, `/api/repos/carol/${personal.name}/transfer`, { namespace: "bob" })).status).toBe(403);
    expect((await get(carol, `/api/repos/carol/${personal.name}`)).status).toBe(200);
  });

  test("an instance administrator can move a repository anywhere", async () => {
    const repo = await fresh();
    const res = await post(admin, `${url(repo)}/transfer`, { namespace: "bob" });
    expect(res.status).toBe(200);
    expect((await get(bob, `/api/repos/bob/${repo.name}`)).status).toBe(200);
  });

  test("a name taken in the target namespace conflicts (ignoring case); moving to the same namespace is refused", async () => {
    const repo = await fresh();
    await t.repo({ owner: team, name: repo.name.toUpperCase(), visibility: "private", createdBy: carol });
    const res = await post(admin, `${url(repo)}/transfer`, { namespace: "team" });
    expect(res.status).toBe(409);
    expect((await get(alice, url(repo))).status).toBe(200); // still where it was
    expect((await post(alice, `${url(repo)}/transfer`, { namespace: "alice" })).status).toBe(400);
  });

  test("needs admin on the repository, and an unarchived repository", async () => {
    const repo = await fresh();
    for (const who of [reader, writer, maintainer]) expect([who.user.handle, (await post(who, `${url(repo)}/transfer`, { namespace: who.user.handle })).status]).toEqual([who.user.handle, 403]);
    expect((await post(bob, `${url(repo)}/transfer`, { namespace: "bob" })).status).toBe(404);
    expect((await post(anon, `${url(repo)}/transfer`, { namespace: "team" })).status).toBe(404);
    await patch(alice, url(repo), { archived: true });
    expect((await post(alice, `${url(repo)}/transfer`, { namespace: "team" })).status).toBe(403);
    expect((await post(alice, `${url(repo)}/transfer`, {})).status).toBe(403); // the archived check comes first
  });

  test("forks and their parent link survive a transfer", async () => {
    const repo = await carols(true);
    const fork = await t.repo({ owner: bob, name: `fork-${repo.name}`, visibility: "private", forkOf: repo });
    t.collaborator(repo, bob, "read");
    expect((await post(carol, `/api/repos/carol/${repo.name}/transfer`, { namespace: "team" })).status).toBe(200);
    const summary = (await read<Page<RepoSummary>>(await get(bob, `/api/repos/team/${repo.name}/forks`))).items;
    expect(summary.map((f) => f.id)).toEqual([fork.id]);
    const forkRepo = await read<Repository>(await get(bob, `/api/repos/bob/${fork.name}`));
    expect(forkRepo.parent).toEqual({ id: repo.id, fullName: `team/${repo.name}` });
  });
});

describe("namespaces", () => {
  test("repositories follow their namespace when a handle or a slug changes: new URLs work, old ones do not, disks stay", async () => {
    const mover = t.user({ name: "Mover", handle: "mover" });
    const crew = t.group({ name: "Crew", slug: "crew", admin: mover });
    const personal = await t.repo({ owner: mover, name: "app", visibility: "internal", init: true });
    const grouped = await t.repo({ owner: crew, name: "lib", visibility: "private", createdBy: mover });
    const disks = [t.ctx.repos.path(personal.id), t.ctx.repos.path(grouped.id)];

    expect((await patch(mover, "/api/me", { handle: "mover-new" })).status).toBe(200);
    expect((await get(mover, "/api/repos/mover/app")).status).toBe(404);
    const moved = await read<Repository>(await get(mover, "/api/repos/mover-new/app"));
    expect(moved).toMatchObject({ id: personal.id, fullName: "mover-new/app", owner: { path: "mover-new" } });
    expect(moved.cloneUrls.https).toBe(`${TEST_BASE_URL}/mover-new/app.git`);
    expect((await get(bob, "/api/namespaces/mover")).status).toBe(404);
    expect((await get(bob, "/api/namespaces/mover-new/repos")).status).toBe(200);

    expect((await patch(mover, "/api/groups/crew", { slug: "crew-new" })).status).toBe(200);
    expect((await get(mover, "/api/repos/crew/lib")).status).toBe(404);
    expect((await get(mover, "/api/repos/crew-new/lib")).status).toBe(200);
    expect((await get(bob, "/api/repos/crew-new/lib")).status).toBe(404); // still private

    expect([t.ctx.repos.path(personal.id), t.ctx.repos.path(grouped.id)]).toEqual(disks);
    expect(t.ctx.repos.exists(personal.id) && t.ctx.repos.exists(grouped.id)).toBe(true);
  });

  test("people and groups share one namespace: neither can take the other's path, so addresses are never ambiguous", async () => {
    const owner = t.user({ handle: "ns-owner" });
    await t.repo({ owner, name: "keep", visibility: "public" });
    expect((await post(owner, "/api/groups", { name: "Ns Owner", slug: "ns-owner" })).status).toBe(409); // a group cannot take a handle
    t.group({ name: "Taken", slug: "ns-taken", admin: owner });
    expect((await patch(owner, "/api/me", { handle: "ns-taken" })).status).toBe(409); // a handle cannot take a slug
    expect((await post(owner, "/api/groups", { name: "Another", slug: "NS-TAKEN" })).status).toBe(409); // whatever the case
    expect((await read<NamespaceDetail>(await get(anon, "/api/namespaces/ns-owner"))).namespace.kind).toBe("user");
    expect((await read<NamespaceDetail>(await get(anon, "/api/namespaces/ns-taken"))).namespace.kind).toBe("group");
    expect((await get(anon, "/api/repos/ns-owner/keep")).status).toBe(200);
    // Repositories are created in exactly the namespace named, whichever kind it is.
    expect((await read<Repository>(await post(owner, "/api/repos", { namespace: "ns-taken", name: "in-group", visibility: "private" }))).owner.kind).toBe("group");
    expect((await read<Repository>(await post(owner, "/api/repos", { namespace: "ns-owner", name: "in-user", visibility: "private" }))).owner.kind).toBe("user");
  });

  test("the same repository name can live in many namespaces; lookups never mix them up", async () => {
    const one = t.user({ handle: "twin-one" });
    const two = t.user({ handle: "twin-two" });
    const a = await t.repo({ owner: one, name: "Twin", visibility: "public", description: "from one" });
    const b = await t.repo({ owner: two, name: "twin", visibility: "public", description: "from two" });
    expect((await read<Repository>(await get(anon, "/api/repos/twin-one/twin"))).id).toBe(a.id);
    expect((await read<Repository>(await get(anon, "/api/repos/twin-two/TWIN"))).id).toBe(b.id);
    const found = await read<Page<RepoSummary>>(await get(anon, "/api/repos?q=twin&visibility=public"));
    expect(found.items.map((r) => r.fullName).sort()).toEqual(["twin-one/Twin", "twin-two/twin"]);
  });
});
