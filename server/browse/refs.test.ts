import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ZERO_SHA } from "../../shared/refs";
import { now } from "../db";
import type { PushEvent } from "../events";
import type { RepoRow } from "../repos-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { errorOf, get, getJson, gitText, minutesAfter, recordPushes, send } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, eve: TestUser;
let repo: RepoRow, pub: RepoRow;
let c1: string, c2: string, f1: string, f2: string, o1: string;
let pushes: PushEvent[];

const as = (name: string, minutes: number) => ({ name, email: `${name.toLowerCase()}@example.com`, date: minutesAfter(minutes) });
const BASE = "/api/repos/alice/demo";

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  dave = t.user({ name: "Dave", handle: "dave" });
  eve = t.user({ name: "Eve", handle: "eve" });
  repo = await t.repo({ owner: alice, name: "demo", visibility: "private", init: true });
  t.collaborator(repo, bob, "read");
  t.collaborator(repo, carol, "write");
  t.collaborator(repo, dave, "maintain");
  c1 = await t.commit(repo, { branch: "main", files: { "a.txt": "a\n" }, message: "Add a", author: as("Alice", 0) });
  c2 = await t.commit(repo, { branch: "main", files: { "b.txt": "b\n" }, message: "Add b", author: as("Alice", 10) });
  f1 = await t.commit(repo, { branch: "feature/a", from: "main", files: { "f.txt": "f\n" }, message: "Feature 1", author: as("Alice", 90) });
  f2 = await t.commit(repo, { branch: "feature/a", files: { "g.txt": "g\n" }, message: "Feature 2", author: as("Alice", 100) });
  o1 = await t.commit(repo, { branch: "old", from: c1, files: { "o.txt": "o\n" }, message: "Old work", author: as("Alice", -1000) });
  const insert = t.ctx.db.query(
    `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'write', 0, ?, 0, 1, ?, ?)`,
  );
  insert.run(crypto.randomUUID(), repo.id, "main", "nobody", 0, now(), now());
  insert.run(crypto.randomUUID(), repo.id, "release/*", "maintain", 1, now(), now());
  pub = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
  pushes = recordPushes(t);
});

afterAll(() => t.cleanup());

describe("branches", () => {
  test("default branch first, then the most recently committed to; DTO fields", async () => {
    const page = await getJson(t, alice, `${BASE}/branches`);
    expect(page.nextCursor).toBeNull();
    expect(page.items.map((b: any) => b.name)).toEqual(["main", "feature/a", "old"]);
    expect(page.items[0]).toMatchObject({ isDefault: true, protected: true, aheadBehind: null, commit: { sha: c2, subject: "Add b", shortSha: c2.slice(0, 7) } });
    expect(page.items[1]).toMatchObject({ isDefault: false, protected: false, aheadBehind: null, commit: { sha: f2 } });
    // The author is linked to the account with the same email.
    expect(page.items[0].commit.author.user).toMatchObject({ id: alice.user.id, handle: "alice" });
    expect(page.items[0].commit.committer.user).toMatchObject({ handle: "alice" });
  });

  test("aheadBehind=1 compares with the default branch", async () => {
    const page = await getJson(t, alice, `${BASE}/branches?aheadBehind=1`);
    const byName = Object.fromEntries(page.items.map((b: any) => [b.name, b.aheadBehind]));
    expect(byName).toEqual({ main: null, "feature/a": { ahead: 2, behind: 0 }, old: { ahead: 1, behind: 1 } });
  });

  test("q filters by name (case-insensitive); paging with limit and cursor; invalid cursors are 400", async () => {
    expect((await getJson(t, alice, `${BASE}/branches?q=FEAT`)).items.map((b: any) => b.name)).toEqual(["feature/a"]);
    const first = await getJson(t, alice, `${BASE}/branches?limit=2`);
    expect(first.items.map((b: any) => b.name)).toEqual(["main", "feature/a"]);
    expect(first.nextCursor).toBeTruthy();
    const second = await getJson(t, alice, `${BASE}/branches?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`);
    expect(second.items.map((b: any) => b.name)).toEqual(["old"]);
    expect(second.nextCursor).toBeNull();
    expect((await errorOf(await get(t, alice, `${BASE}/branches?cursor=not-a-cursor`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/branches?limit=abc`))).status).toBe(400);
  });

  test("access: read collaborators and members see them; strangers and anonymous callers get 404; public repositories are open", async () => {
    expect((await get(t, bob, `${BASE}/branches`)).status).toBe(200);
    expect((await errorOf(await get(t, eve, `${BASE}/branches`))).status).toBe(404);
    expect((await errorOf(await get(t, null, `${BASE}/branches`))).message).toBe("Repository not found");
    expect((await errorOf(await get(t, alice, "/api/repos/alice/nope/branches"))).status).toBe(404);
    const open = await t.request("/api/repos/alice/open/branches");
    expect(open.status).toBe(200);
    expect(((await open.json()) as any).items.map((b: any) => b.name)).toEqual(["main"]);
  });

  test("an empty repository has no branches (200, not an error)", async () => {
    const empty = await t.repo({ owner: alice, name: "empty" });
    expect(await getJson(t, alice, "/api/repos/alice/empty/branches")).toEqual({ items: [], nextCursor: null });
    expect(await getJson(t, alice, "/api/repos/alice/empty/tags")).toEqual({ items: [], nextCursor: null });
    expect(empty.is_empty).toBe(1);
  });
});

describe("creating and deleting branches", () => {
  test("write access creates a branch from the default branch, a branch, a tag or a (short) SHA; a push event is emitted", async () => {
    pushes.length = 0;
    const res = await send(t, carol, `${BASE}/branches`, "POST", { name: "topic/one" });
    expect(res.status).toBe(201);
    const branch = (await res.json()) as any;
    expect(branch).toMatchObject({ name: "topic/one", isDefault: false, protected: false, commit: { sha: c2 } });
    expect(await t.head(repo, "topic/one")).toBe(c2);
    expect(pushes).toEqual([{ repoId: repo.id, actorId: carol.user.id, updates: [{ ref: "refs/heads/topic/one", oldSha: ZERO_SHA, newSha: c2 }], source: "api" }]);

    expect((await send(t, carol, `${BASE}/branches`, "POST", { name: "from-feature", from: "feature/a" })).status).toBe(201);
    expect(await t.head(repo, "from-feature")).toBe(f2);
    expect((await send(t, carol, `${BASE}/branches`, "POST", { name: "from-sha", from: c1.slice(0, 10) })).status).toBe(201);
    expect(await t.head(repo, "from-sha")).toBe(c1);
    await gitText(t, repo.id, ["tag", "v0.1", c1]);
    expect((await send(t, carol, `${BASE}/branches`, "POST", { name: "from-tag", from: "v0.1" })).status).toBe(201);
    expect(await t.head(repo, "from-tag")).toBe(c1);
  });

  test("validation: bad names, unknown start points, existing branches and conflicting names", async () => {
    for (const name of ["", "-x", "a b", "a..b", "x.lock", "refs/heads/x", "HEAD", "a~b", "/x", "x/"]) {
      const error = await errorOf(await send(t, carol, `${BASE}/branches`, "POST", { name }));
      expect([name, error.status, error.code]).toEqual([name, 400, "invalid_request"]);
    }
    expect((await errorOf(await send(t, carol, `${BASE}/branches`, "POST", { name: "ok", from: "no-such-ref" }))).status).toBe(404);
    expect((await errorOf(await send(t, carol, `${BASE}/branches`, "POST", { name: "feature/a" }))).status).toBe(409);
    // refs/heads/feature/a exists, so neither a branch "feature" (a file where a directory is) nor "feature/a/b" can be made.
    expect((await errorOf(await send(t, carol, `${BASE}/branches`, "POST", { name: "feature" }))).status).toBe(409);
    expect((await errorOf(await send(t, carol, `${BASE}/branches`, "POST", { name: "feature/a/b" }))).status).toBe(409);
    expect((await errorOf(await send(t, carol, `${BASE}/branches`, "POST", "not json"))).status).toBe(400);
    expect((await errorOf(await send(t, null, `${BASE}/branches`, "POST", { name: "anon" }))).status).toBe(404); // anonymous on a private repository
  });

  test("roles: read-only members, strangers, anonymous callers on public repositories, tokens without write, archived repositories", async () => {
    expect((await errorOf(await send(t, bob, `${BASE}/branches`, "POST", { name: "by-bob" }))).status).toBe(403);
    expect((await errorOf(await send(t, eve, `${BASE}/branches`, "POST", { name: "by-eve" }))).status).toBe(404);
    expect((await errorOf(await send(t, null, "/api/repos/alice/open/branches", "POST", { name: "anon" }))).status).toBe(401);
    expect((await errorOf(await send(t, bob, "/api/repos/alice/open/branches", "POST", { name: "by-bob" }))).status).toBe(403);
    const readOnly = t.user({ handle: "readonly", scopes: ["read"] });
    t.collaborator(repo, readOnly, "write");
    expect(await errorOf(await send(t, readOnly, `${BASE}/branches`, "POST", { name: "by-token" }))).toMatchObject({ status: 403, message: expect.stringContaining("write scope") });
    const archived = await t.repo({ owner: alice, name: "frozen", init: true });
    t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), archived.id);
    expect(await errorOf(await send(t, alice, "/api/repos/alice/frozen/branches", "POST", { name: "x" }))).toMatchObject({ status: 403, message: expect.stringContaining("archived") });
    expect((await errorOf(await send(t, alice, "/api/repos/alice/frozen/branches/main", "DELETE"))).status).toBe(403);
  });

  test("branch protection applies through refUpdateProblem: release/* needs maintain", async () => {
    const denied = await errorOf(await send(t, carol, `${BASE}/branches`, "POST", { name: "release/1.0" }));
    expect(denied).toMatchObject({ status: 412, code: "precondition_failed" });
    expect(denied.message).toContain("maintain");
    expect((await send(t, dave, `${BASE}/branches`, "POST", { name: "release/1.0" })).status).toBe(201);
    const listed = await getJson(t, alice, `${BASE}/branches?q=release`);
    expect(listed.items[0]).toMatchObject({ name: "release/1.0", protected: true });
  });

  test("deleting: write access, the default branch and protected branches are refused, push event, unknown branches", async () => {
    pushes.length = 0;
    expect((await send(t, carol, `${BASE}/branches/topic/one`, "DELETE")).status).toBe(204);
    expect(await t.head(repo, "topic/one")).toBeNull();
    expect(pushes).toEqual([{ repoId: repo.id, actorId: carol.user.id, updates: [{ ref: "refs/heads/topic/one", oldSha: c2, newSha: ZERO_SHA }], source: "api" }]);
    // The default branch cannot be deleted, not even by the owner.
    expect(await errorOf(await send(t, alice, `${BASE}/branches/main`, "DELETE"))).toMatchObject({ status: 412, message: expect.stringContaining("default branch") });
    // release/* allows deletion, but only for maintainers.
    expect((await errorOf(await send(t, carol, `${BASE}/branches/release/1.0`, "DELETE"))).status).toBe(412);
    expect((await send(t, dave, `${BASE}/branches/release/1.0`, "DELETE")).status).toBe(204);
    expect((await errorOf(await send(t, carol, `${BASE}/branches/nope`, "DELETE"))).status).toBe(404);
    expect((await errorOf(await send(t, carol, `${BASE}/branches/a..b`, "DELETE"))).status).toBe(404);
    expect((await errorOf(await send(t, bob, `${BASE}/branches/old`, "DELETE"))).status).toBe(403);
    expect(await t.head(repo, "old")).toBe(o1);
    // Deletions are audited, with who did it and what it pointed to; refused ones are not.
    const audited = t.ctx.db.query("SELECT actor_id, target_id, details FROM audit_log WHERE action = 'repo.branch.delete' ORDER BY id").all() as { actor_id: string; target_id: string; details: string }[];
    expect(audited.map((row) => [row.actor_id, row.target_id, JSON.parse(row.details).branch])).toEqual([
      [carol.user.id, repo.id, "topic/one"],
      [dave.user.id, repo.id, "release/1.0"],
    ]);
    expect(JSON.parse(audited[0]!.details)).toMatchObject({ fullName: "alice/demo", sha: c2 });
  });

  test("branch names with special characters are URL-decoded", async () => {
    expect((await send(t, carol, `${BASE}/branches`, "POST", { name: "feat/üñí code" .replace(" ", "-") }))).toHaveProperty("status", 201);
    expect((await send(t, carol, `${BASE}/branches/${encodeURIComponent("feat/üñí-code").replaceAll("%2F", "/")}`, "DELETE")).status).toBe(204);
    expect((await send(t, carol, `${BASE}/branches`, "POST", { name: "with%percent" }))).toHaveProperty("status", 201);
    expect((await send(t, carol, `${BASE}/branches/${encodeURIComponent("with%percent")}`, "DELETE")).status).toBe(204);
  });
});

describe("tags", () => {
  let annotated: string;

  test("lightweight and annotated tags; the tagger is the caller; push events", async () => {
    pushes.length = 0;
    const light = await send(t, carol, `${BASE}/tags`, "POST", { name: "v1.0", from: "main" });
    expect(light.status).toBe(201);
    expect(await light.json()).toMatchObject({ name: "v1.0", annotation: null, commit: { sha: c2 } });
    expect(pushes[0]).toMatchObject({ actorId: carol.user.id, source: "api", updates: [{ ref: "refs/tags/v1.0", oldSha: ZERO_SHA, newSha: c2 }] });

    const res = await send(t, carol, `${BASE}/tags`, "POST", { name: "v2.0", from: c1.slice(0, 12), message: "Second release\n\nWith notes." });
    expect(res.status).toBe(201);
    const tag = (await res.json()) as any;
    expect(tag).toMatchObject({ name: "v2.0", commit: { sha: c1 }, annotation: { message: "Second release\n\nWith notes.", tagger: { name: "Carol", email: carol.user.email, user: { handle: "carol" } } } });
    annotated = pushes[1]!.updates[0]!.newSha;
    expect(annotated).not.toBe(c1);
    expect((await gitText(t, repo.id, ["cat-file", "-t", annotated])).trim()).toBe("tag");
    expect((await gitText(t, repo.id, ["rev-parse", "refs/tags/v2.0^{commit}"])).trim()).toBe(c1);
  });

  test("a user without an email tags as <handle>@users.noreply.<host>", async () => {
    const quiet = t.user({ handle: "quiet", name: "Quiet <One>" });
    t.ctx.db.query("UPDATE users SET email = NULL WHERE id = ?").run(quiet.user.id);
    t.collaborator(repo, quiet, "write");
    const res = await send(t, quiet, `${BASE}/tags`, "POST", { name: "quiet-tag", message: "hello" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as any).annotation.tagger).toMatchObject({ name: "Quiet One", email: "quiet@users.noreply.127.0.0.1" });
  });

  test("listing: newest commit first, annotations, paging", async () => {
    const page = await getJson(t, alice, `${BASE}/tags`);
    const names = page.items.map((x: any) => x.name);
    // v1.0 and quiet-tag point at c2 (the newest), v0.1 and v2.0 at c1.
    expect(names.slice(0, 2).sort()).toEqual(["quiet-tag", "v1.0"]);
    expect(names.slice(2).sort()).toEqual(["v0.1", "v2.0"]);
    const byName = Object.fromEntries(page.items.map((x: any) => [x.name, x]));
    expect(byName["v2.0"].annotation.message).toBe("Second release\n\nWith notes.");
    expect(byName["v0.1"].annotation).toBeNull();
    const first = await getJson(t, alice, `${BASE}/tags?limit=3`);
    expect(first.items.length).toBe(3);
    const rest = await getJson(t, alice, `${BASE}/tags?limit=3&cursor=${encodeURIComponent(first.nextCursor)}`);
    expect(rest.items.length).toBe(1);
    expect(rest.nextCursor).toBeNull();
  });

  test("validation and conflicts", async () => {
    expect((await errorOf(await send(t, carol, `${BASE}/tags`, "POST", { name: "v1.0" }))).status).toBe(409);
    expect((await errorOf(await send(t, carol, `${BASE}/tags`, "POST", { name: "bad name" }))).status).toBe(400);
    expect((await errorOf(await send(t, carol, `${BASE}/tags`, "POST", { name: "x", from: "nope" }))).status).toBe(404);
    expect((await errorOf(await send(t, bob, `${BASE}/tags`, "POST", { name: "by-bob" }))).status).toBe(403);
    expect((await errorOf(await send(t, null, "/api/repos/alice/open/tags", "POST", { name: "anon" }))).status).toBe(401);
    // An empty message makes a lightweight tag.
    const res = await send(t, carol, `${BASE}/tags`, "POST", { name: "plain", message: "  " });
    expect(((await res.json()) as any).annotation).toBeNull();
  });

  test("the message of an annotated tag is read up to a limit", async () => {
    const object = `object ${c1}\ntype commit\ntag huge\ntagger Alice <alice@example.com> 1700000000 +0000\n\n${"m".repeat(600_000)}\n`;
    const huge = (await gitText(t, repo.id, ["mktag"], object)).trim();
    await gitText(t, repo.id, ["update-ref", "refs/tags/huge", huge]);
    try {
      const page = await getJson(t, alice, `${BASE}/tags?limit=100`);
      const message = page.items.find((tag: any) => tag.name === "huge").annotation.message as string;
      expect(message.length).toBeGreaterThan(100_000);
      expect(message.length).toBeLessThanOrEqual(128 * 1024);
    } finally {
      await gitText(t, repo.id, ["update-ref", "-d", "refs/tags/huge"]);
    }
  });

  test("deleting needs maintain; the tag disappears and a push event is emitted", async () => {
    pushes.length = 0;
    expect((await errorOf(await send(t, carol, `${BASE}/tags/v1.0`, "DELETE"))).status).toBe(403);
    expect((await errorOf(await send(t, bob, `${BASE}/tags/v1.0`, "DELETE"))).status).toBe(403);
    expect((await send(t, dave, `${BASE}/tags/v2.0`, "DELETE")).status).toBe(204);
    expect(pushes).toEqual([{ repoId: repo.id, actorId: dave.user.id, updates: [{ ref: "refs/tags/v2.0", oldSha: annotated, newSha: ZERO_SHA }], source: "api" }]);
    expect((await errorOf(await send(t, dave, `${BASE}/tags/v2.0`, "DELETE"))).status).toBe(404);
    const audited = t.ctx.db.query("SELECT actor_id, details FROM audit_log WHERE action = 'repo.tag.delete'").all() as { actor_id: string; details: string }[];
    expect(audited.map((row) => [row.actor_id, JSON.parse(row.details).tag, JSON.parse(row.details).sha])).toEqual([[dave.user.id, "v2.0", annotated]]);
    expect((await send(t, alice, `${BASE}/tags/v1.0`, "DELETE")).status).toBe(204);
    expect((await getJson(t, alice, `${BASE}/tags`)).items.map((x: any) => x.name)).not.toContain("v1.0");
  });
});

describe("resolve", () => {
  const resolve = (spec: string, user: TestUser | null = alice) => get(t, user, `${BASE}/resolve?spec=${encodeURIComponent(spec)}`);

  test("the longest existing branch is the ref, the rest is the path", async () => {
    const result = (await (await resolve("feature/a/g.txt")).json()) as any;
    expect(result).toEqual({ ref: { spec: "feature/a", kind: "branch", name: "feature/a", sha: f2 }, path: "g.txt", type: "blob" });
    const dir = (await (await resolve("main")).json()) as any;
    expect(dir).toEqual({ ref: { spec: "main", kind: "branch", name: "main", sha: c2 }, path: "", type: "tree" });
    const missing = (await (await resolve("main/src/missing.ts")).json()) as any;
    expect(missing).toMatchObject({ ref: { name: "main" }, path: "src/missing.ts", type: null });
  });

  test("branch names with slashes compete with paths: the longer branch wins; a shorter one still works", async () => {
    // "docs" and "docs/v2" cannot both be branches (git stores refs as files), but a tag can share a prefix with a branch.
    await send(t, carol, `${BASE}/branches`, "POST", { name: "dir/sub", from: "main" });
    await send(t, carol, `${BASE}/tags`, "POST", { name: "dir", from: c1 });
    const long = (await (await resolve("dir/sub/a.txt")).json()) as any;
    expect(long).toMatchObject({ ref: { name: "dir/sub", kind: "branch", sha: c2 }, path: "a.txt", type: "blob" });
    const short = (await (await resolve("dir/other/a.txt")).json()) as any;
    expect(short).toMatchObject({ ref: { name: "dir", kind: "tag", sha: c1 }, path: "other/a.txt", type: null });
  });

  test("tags, tags vs branches, full refs, HEAD, and the empty spec", async () => {
    await send(t, carol, `${BASE}/tags`, "POST", { name: "rel/1", from: c1 });
    const tag = (await (await resolve("rel/1/a.txt")).json()) as any;
    expect(tag).toMatchObject({ ref: { kind: "tag", name: "rel/1", sha: c1 }, path: "a.txt", type: "blob" });
    // A branch and a tag with the same name: the branch wins, as in git.
    await gitText(t, repo.id, ["tag", "main-tag-clash", c1]);
    await send(t, carol, `${BASE}/branches`, "POST", { name: "main-tag-clash", from: c2 });
    expect(((await (await resolve("main-tag-clash")).json()) as any).ref).toMatchObject({ kind: "branch", sha: c2 });
    expect(((await (await resolve("refs/tags/main-tag-clash/a.txt")).json()) as any)).toMatchObject({ ref: { spec: "refs/tags/main-tag-clash", kind: "tag", sha: c1 }, path: "a.txt" });
    expect(((await (await resolve("refs/heads/feature/a/f.txt")).json()) as any)).toMatchObject({ ref: { spec: "refs/heads/feature/a", kind: "branch" }, path: "f.txt", type: "blob" });
    expect(((await (await resolve("HEAD/a.txt")).json()) as any)).toMatchObject({ ref: { name: "main", sha: c2 }, path: "a.txt" });
    expect(((await (await resolve("")).json()) as any)).toMatchObject({ ref: { name: "main" }, path: "", type: "tree" });
    expect(((await (await resolve("/main/a.txt/")).json()) as any)).toMatchObject({ ref: { name: "main" }, path: "a.txt" });
  });

  test("a leading SHA (full or abbreviated) when no branch or tag matches", async () => {
    const full = (await (await resolve(`${c1}/a.txt`)).json()) as any;
    expect(full).toEqual({ ref: { spec: c1, kind: "commit", name: c1, sha: c1 }, path: "a.txt", type: "blob" });
    const short = (await (await resolve(`${c1.slice(0, 8)}/README.md`)).json()) as any;
    expect(short).toMatchObject({ ref: { spec: c1.slice(0, 8), kind: "commit", sha: c1 }, path: "README.md", type: "blob" });
    // A branch named like a SHA prefix wins over the SHA.
    await send(t, carol, `${BASE}/branches`, "POST", { name: c2.slice(0, 6), from: c1 });
    expect(((await (await resolve(c2.slice(0, 6))).json()) as any).ref).toMatchObject({ kind: "branch", sha: c1 });
  });

  test("unknown refs, dash-prefixed input and bad paths", async () => {
    for (const spec of ["no-such-branch/x", "-x/y", "--help", "-", "zzzz", "dead", "a..b/c"]) {
      const error = await errorOf(await resolve(spec));
      expect([spec, error.status, error.message]).toEqual([spec, 404, "Ref not found"]);
    }
    expect((await errorOf(await resolve("main/a/../b"))).status).toBe(400);
    expect((await errorOf(await get(t, eve, `${BASE}/resolve?spec=main`))).status).toBe(404);
    expect((await get(t, null, "/api/repos/alice/open/resolve?spec=main")).status).toBe(200);
  });

  test("empty repositories answer 404 with details.empty", async () => {
    const error = await errorOf(await get(t, alice, "/api/repos/alice/empty/resolve?spec=main"));
    expect(error).toMatchObject({ status: 404, details: { empty: true } });
  });
});
