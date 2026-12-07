import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { RepoRow } from "../repos-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { browseModule } from "./index";
import { LIMITS } from "./limits";
import { commitFiles, errorOf, get, getJson, gitText, minutesAfter } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, eve: TestUser;
let repo: RepoRow;
let r1: string, r2: string, r3: string, t1: string, t2: string, r4: string, merge: string, r5: string;

const BASE = "/api/repos/alice/hist";
const person = (name: string, email: string, minutes: number) => ({ name, email, date: minutesAfter(minutes) });
const A = (minutes: number) => person("Alice", "alice@example.com", minutes);
const B = (minutes: number) => person("Bob Builder", "bob@example.com", minutes);
const M = (minutes: number) => person("Mallory", "mallory@evil.test", minutes);
const q = (params: Record<string, string>) => new URLSearchParams(params).toString();
const shas = (items: { sha: string }[]) => items.map((c) => c.sha);

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  bob = t.user({ name: "Bob", handle: "bob", email: "bob@example.com" });
  carol = t.user({ name: "Carol", handle: "carol" });
  eve = t.user({ name: "Eve", handle: "eve" });
  repo = await t.repo({ owner: alice, name: "hist", visibility: "private" });
  t.collaborator(repo, bob, "read");
  t.collaborator(repo, carol, "read");
  r1 = await commitFiles(t, repo, { branch: "main", message: "Initial commit", author: A(0), files: { "a.txt": "one\n", "src/x.ts": "x1\n" } });
  r2 = await commitFiles(t, repo, { branch: "main", message: "Second\n\nBody paragraph of the second commit.", author: B(60), files: { "a.txt": "one\ntwo\n" } });
  r3 = await commitFiles(t, repo, { branch: "main", message: "Third", author: M(120), files: { "src/x.ts": "x2\n", "b.txt": "b\n" } });
  t1 = await commitFiles(t, repo, { branch: "topic", from: r3, message: "Topic one", author: A(130), files: { "topic.txt": "t1\n" } });
  t2 = await commitFiles(t, repo, { branch: "topic", message: "Topic two", author: A(140), files: { "topic.txt": "t1\nt2\n", "docs/topic.md": "# topic\n" } });
  r4 = await commitFiles(t, repo, { branch: "main", message: "Rename a", author: A(180), files: { "a.txt": null, "renamed.txt": "one\ntwo\nthree\n" } });
  const tree = (await gitText(t, repo.id, ["merge-tree", "--write-tree", r4, t2])).trim().split("\n")[0]!;
  merge = (await gitText(t, repo.id, ["commit-tree", tree, "-p", r4, "-p", t2, "-m", "Merge topic"], undefined, A(200))).trim();
  await gitText(t, repo.id, ["update-ref", "refs/heads/main", merge, r4]);
  r5 = await commitFiles(t, repo, { branch: "main", message: "Whitespace", author: A(240), files: { "src/x.ts": "x2 \n" } });
});

afterAll(() => t.cleanup());

describe("commit list", () => {
  test("newest first, with subject, body, parents, tree and linked authors", async () => {
    const page = await getJson(t, alice, `${BASE}/commits`);
    expect(shas(page.items)).toEqual([r5, merge, r4, t2, t1, r3, r2, r1]);
    expect(page.nextCursor).toBeNull();
    const second = page.items[6];
    expect(second).toMatchObject({ sha: r2, shortSha: r2.slice(0, 7), subject: "Second", body: "Body paragraph of the second commit.", parents: [r1], author: { name: "Bob Builder", email: "bob@example.com", user: { handle: "bob" } } });
    expect(second.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(second.author.date).toBe(minutesAfter(60).toISOString());
    expect(page.items[0].author.user).toMatchObject({ id: alice.user.id });
    // An author without an account is not linked.
    expect(page.items[5].author).toMatchObject({ name: "Mallory", user: null });
    expect(page.items[1].parents).toEqual([r4, t2]);
    expect(page.items[7].parents).toEqual([]);
  });

  test("ref, path, author, since and until filters", async () => {
    expect(shas((await getJson(t, alice, `${BASE}/commits?ref=topic`)).items)).toEqual([t2, t1, r3, r2, r1]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?ref=${r3.slice(0, 8)}`)).items)).toEqual([r3, r2, r1]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?path=src/x.ts`)).items)).toEqual([r5, r3, r1]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?${q({ path: "docs" })}`)).items)).toEqual([t2]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?author=BOB`)).items)).toEqual([r2]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?author=builder`)).items)).toEqual([r2]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?author=mallory@evil`)).items)).toEqual([r3]);
    // The author is a plain string, not a pattern.
    expect((await getJson(t, alice, `${BASE}/commits?${q({ author: ".*" })}`)).items).toEqual([]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?${q({ since: minutesAfter(90).toISOString() })}`)).items)).toEqual([r5, merge, r4, t2, t1, r3]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?${q({ until: minutesAfter(90).toISOString() })}`)).items)).toEqual([r2, r1]);
    expect(shas((await getJson(t, alice, `${BASE}/commits?${q({ since: minutesAfter(30).toISOString(), until: minutesAfter(150).toISOString() })}`)).items)).toEqual([t2, t1, r3, r2]);
    expect((await getJson(t, alice, `${BASE}/commits?since=2025-01-02`)).items).toEqual([]);
    expect((await getJson(t, alice, `${BASE}/commits?until=2025-01-02`)).items.length).toBe(8);
    expect((await getJson(t, alice, `${BASE}/commits?since=${Math.floor(minutesAfter(230).getTime() / 1000)}`)).items.length).toBe(1);
    expect(shas((await getJson(t, alice, `${BASE}/commits?${q({ path: "src/x.ts", author: "alice", since: minutesAfter(10).toISOString() })}`)).items)).toEqual([r5]);
  });

  test("paging: limit and cursor, pinned to the starting commit while the branch moves on", async () => {
    await commitFiles(t, repo, { branch: "pager", from: "main", message: "Pager head", author: A(300), files: { "pager.txt": "1\n" } });
    const first = await getJson(t, alice, `${BASE}/commits?ref=pager&limit=3`);
    expect(first.items.length).toBe(3);
    expect(first.nextCursor).toBeTruthy();
    const full = shas((await getJson(t, alice, `${BASE}/commits?ref=${first.items[0].sha}&limit=100`)).items);
    expect(full.length).toBe(9);
    // More commits arrive before the next page is requested; the pages still follow the old history.
    await commitFiles(t, repo, { branch: "pager", message: "Later 1", author: A(310), files: { "pager.txt": "2\n" } });
    await commitFiles(t, repo, { branch: "pager", message: "Later 2", author: A(320), files: { "pager.txt": "3\n" } });
    const second = await getJson(t, alice, `${BASE}/commits?limit=3&cursor=${encodeURIComponent(first.nextCursor)}`);
    expect(shas([...first.items, ...second.items])).toEqual(full.slice(0, 6));
    expect(second.nextCursor).toBeTruthy();
    const third = await getJson(t, alice, `${BASE}/commits?limit=3&cursor=${encodeURIComponent(second.nextCursor)}`);
    expect(shas(third.items)).toEqual(full.slice(6, 9));
    expect(third.nextCursor).toBeNull();
    await gitText(t, repo.id, ["update-ref", "-d", "refs/heads/pager"]);
    // The limit is clamped to 1..100.
    expect((await getJson(t, alice, `${BASE}/commits?limit=1000`)).items.length).toBe(8);
    expect((await getJson(t, alice, `${BASE}/commits?limit=0`)).items.length).toBe(1);
  });

  test("very long commit messages are cut in the answer", async () => {
    const message = `${"S".repeat(5000)}\n\n${"b".repeat(200_000)}\n`;
    await commitFiles(t, repo, { branch: "longmsg", from: r1, message, author: A(900), files: { "long.txt": "x\n" } });
    const [commit] = (await getJson(t, alice, `${BASE}/commits?ref=longmsg&limit=1`)).items;
    expect(commit.subject).toBe("S".repeat(2000));
    expect(commit.body).toBe("b".repeat(64 * 1024));
    await gitText(t, repo.id, ["update-ref", "-d", "refs/heads/longmsg"]);
  });

  test("errors: bad dates, cursors, paths, refs; access", async () => {
    expect((await errorOf(await get(t, alice, `${BASE}/commits?since=garbage`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/commits?until=2025-13-45`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/commits?cursor=xyz`))).status).toBe(400);
    const forged = Buffer.from(JSON.stringify({ s: "0".repeat(40), o: 0 })).toString("base64url");
    expect((await errorOf(await get(t, alice, `${BASE}/commits?cursor=${forged}`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/commits?path=../x`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/commits?ref=nope`))).status).toBe(404);
    expect((await errorOf(await get(t, alice, `${BASE}/commits?ref=--all`))).status).toBe(404);
    expect((await errorOf(await get(t, eve, `${BASE}/commits`))).status).toBe(404);
    expect((await errorOf(await get(t, null, `${BASE}/commits`))).status).toBe(404);
    expect((await get(t, bob, `${BASE}/commits`)).status).toBe(200);
  });
});

describe("commit detail", () => {
  test("a commit with its diff and the branches that contain it (default branch first)", async () => {
    const body = await getJson(t, alice, `${BASE}/commits/${r3}`);
    expect(body.commit).toMatchObject({ sha: r3, subject: "Third", author: { name: "Mallory", user: null } });
    expect(body.diff.stats).toEqual({ files: 2, additions: 2, deletions: 1 });
    expect(body.diff.truncated).toBe(false);
    const byPath = Object.fromEntries(body.diff.files.map((f: any) => [f.path, f]));
    expect(byPath["src/x.ts"]).toMatchObject({ status: "modified", additions: 1, deletions: 1, hunks: [{ lines: [{ type: "del", content: "x1" }, { type: "add", content: "x2" }] }] });
    expect(byPath["b.txt"]).toMatchObject({ status: "added", oldMode: null, newMode: "100644" });
    expect(body.branches).toEqual(["main", "topic"]);
    // topic was merged into main, so both contain its commits; main comes first because it is the default branch.
    expect((await getJson(t, alice, `${BASE}/commits/${t2}`)).branches).toEqual(["main", "topic"]);
    expect((await getJson(t, alice, `${BASE}/commits/${r5}`)).branches).toEqual(["main"]);
    expect((await getJson(t, alice, `${BASE}/commits/${r1}`)).branches).toEqual(["main", "topic"]);
  });

  test("abbreviated SHAs and branch names work; root commits diff against the empty tree; merges against their first parent", async () => {
    expect((await getJson(t, alice, `${BASE}/commits/${r2.slice(0, 7)}`)).commit.sha).toBe(r2);
    expect((await getJson(t, alice, `${BASE}/commits/main`)).commit.sha).toBe(r5);
    const root = await getJson(t, alice, `${BASE}/commits/${r1}`);
    expect(root.diff.files.map((f: any) => [f.path, f.status])).toEqual([["a.txt", "added"], ["src/x.ts", "added"]]);
    expect(root.commit.parents).toEqual([]);
    const merged = await getJson(t, alice, `${BASE}/commits/${merge}`);
    expect(merged.commit.parents).toEqual([r4, t2]);
    expect(merged.diff.files.map((f: any) => f.path).sort()).toEqual(["docs/topic.md", "topic.txt"]);
  });

  test("renames are detected; ?path= follows them from either side", async () => {
    const body = await getJson(t, alice, `${BASE}/commits/${r4}`);
    expect(body.diff.files).toHaveLength(1);
    expect(body.diff.files[0]).toMatchObject({ path: "renamed.txt", oldPath: "a.txt", status: "renamed", similarity: expect.any(Number), additions: 1, deletions: 0 });
    for (const path of ["renamed.txt", "a.txt"]) {
      const single = await getJson(t, alice, `${BASE}/commits/${r4}?${q({ path })}`);
      expect([path, single.diff.files.length, single.diff.files[0]?.status, single.diff.files[0]?.oldPath]).toEqual([path, 1, "renamed", "a.txt"]);
    }
  });

  test("?path= limits the diff to one file; untouched paths give an empty diff", async () => {
    const one = await getJson(t, alice, `${BASE}/commits/${r3}?path=src/x.ts`);
    expect(one.diff.files.map((f: any) => f.path)).toEqual(["src/x.ts"]);
    expect(one.diff.stats).toEqual({ files: 1, additions: 1, deletions: 1 });
    const none = await getJson(t, alice, `${BASE}/commits/${r3}?path=a.txt`);
    expect(none.diff.files).toEqual([]);
    expect(none.diff.stats).toEqual({ files: 0, additions: 0, deletions: 0 });
    expect(none.commit.sha).toBe(r3);
    expect((await errorOf(await get(t, alice, `${BASE}/commits/${r3}?path=../x`))).status).toBe(400);
  });

  test("w=1 ignores whitespace changes", async () => {
    const plain = await getJson(t, alice, `${BASE}/commits/${r5}`);
    expect(plain.diff.stats).toEqual({ files: 1, additions: 1, deletions: 1 });
    const ignoring = await getJson(t, alice, `${BASE}/commits/${r5}?w=1`);
    expect(ignoring.diff.stats).toEqual({ files: 1, additions: 0, deletions: 0 });
    expect(ignoring.diff.files[0].hunks).toEqual([]);
    expect((await getJson(t, alice, `${BASE}/commits/${r5}?w=true&path=src/x.ts`)).diff.stats.additions).toBe(0);
  });

  test("big files lose their patch in the commit diff but come with ?path= (relaxed limits); too many files are cut", async () => {
    const lines = (n: number, suffix: string) => Array.from({ length: n }, (_, i) => `line ${i}${suffix}`).join("\n") + "\n";
    const base = await commitFiles(t, repo, { branch: "limits", from: r1, message: "limits base", author: A(400), files: { "big.txt": lines(40, ""), "s1.txt": "1\n", "s2.txt": "2\n", "s3.txt": "3\n" } });
    const change = await commitFiles(t, repo, { branch: "limits", message: "limits change", author: A(410), files: { "big.txt": lines(40, "!"), "s1.txt": "1b\n", "s2.txt": "2b\n", "s3.txt": "3b\n" } });
    expect(base).not.toBe(change);
    const before = { ...LIMITS };
    LIMITS.diffFileLines = 10;
    LIMITS.diffFiles = 3;
    try {
      const body = await getJson(t, alice, `${BASE}/commits/${change}`);
      expect(body.diff.truncated).toBe(true);
      expect(body.diff.stats.files).toBe(4);
      expect(body.diff.files).toHaveLength(3);
      const big = body.diff.files.find((f: any) => f.path === "big.txt");
      expect(big).toMatchObject({ additions: 40, deletions: 40, truncated: true, hunks: [] });
      const single = await getJson(t, alice, `${BASE}/commits/${change}?path=big.txt`);
      expect(single.diff.files[0]).toMatchObject({ path: "big.txt", truncated: false });
      expect(single.diff.files[0].hunks[0].lines.length).toBe(80);
    } finally {
      Object.assign(LIMITS, before);
    }
  });

  test("errors: unknown commits, objects that are not commits, odd input; access", async () => {
    const blobSha = (await gitText(t, repo.id, ["rev-parse", `${r3}:b.txt`])).trim();
    for (const sha of ["f".repeat(40), "abcd", blobSha, "-x", "--all", "main^{tree}", "zzz"]) {
      const error = await errorOf(await get(t, alice, `${BASE}/commits/${encodeURIComponent(sha)}`));
      expect([sha, error.status]).toEqual([sha, 404]);
    }
    expect((await errorOf(await get(t, alice, `${BASE}/commits/${r3}`.replace("alice", "nobody")))).status).toBe(404);
    expect((await errorOf(await get(t, eve, `${BASE}/commits/${r3}`))).status).toBe(404);
    expect((await get(t, carol, `${BASE}/commits/${r3}`)).status).toBe(200);
  });
});

describe("compare", () => {
  const compare = (params: Record<string, string>, user: TestUser | null = alice) => get(t, user, `${BASE}/compare?${q(params)}`);

  test("what head brings on top of the merge base; commits oldest first", async () => {
    const result = (await (await compare({ base: r4, head: "topic" })).json()) as any;
    expect(result.base).toMatchObject({ kind: "commit", sha: r4 });
    expect(result.head).toMatchObject({ kind: "branch", name: "topic", sha: t2 });
    expect(result).toMatchObject({ mergeBase: r3, aheadBy: 2, behindBy: 1, commitsTruncated: false });
    expect(shas(result.commits)).toEqual([t1, t2]);
    expect(result.commits[0].author.user.handle).toBe("alice");
    // Like `git diff base...head`: only the head's side of the history.
    expect(result.diff.files.map((f: any) => f.path).sort()).toEqual(["docs/topic.md", "topic.txt"]);
    expect(result.diff.stats).toEqual({ files: 2, additions: 3, deletions: 0 });
  });

  test("branches, tags and SHAs; identical sides; defaults to the default branch", async () => {
    const same = (await (await compare({ base: "main", head: "main" })).json()) as any;
    expect(same).toMatchObject({ mergeBase: r5, aheadBy: 0, behindBy: 0, commits: [], diff: { files: [], stats: { files: 0, additions: 0, deletions: 0 } } });
    const none = (await (await get(t, alice, `${BASE}/compare`)).json()) as any;
    expect(none.base.name).toBe("main");
    expect(none.head.name).toBe("main");
    await gitText(t, repo.id, ["tag", "release-1", r2]);
    const tagged = (await (await compare({ base: "release-1", head: r3.slice(0, 10) })).json()) as any;
    expect(tagged.base).toMatchObject({ kind: "tag", sha: r2 });
    expect(tagged.head).toMatchObject({ kind: "commit", sha: r3 });
    expect(tagged).toMatchObject({ mergeBase: r2, aheadBy: 1, behindBy: 0 });
    // Reversed: nothing ahead, one behind.
    expect(await (await compare({ base: r3, head: r2 })).json()).toMatchObject({ aheadBy: 0, behindBy: 1, commits: [], mergeBase: r2 });
  });

  test("w=1 ignores whitespace; the commit list is bounded", async () => {
    const plain = (await (await compare({ base: r4, head: "main" })).json()) as any;
    expect(plain.diff.stats.files).toBeGreaterThan(0);
    const before = LIMITS.compareCommits;
    LIMITS.compareCommits = 2;
    try {
      const result = (await (await compare({ base: r1, head: "main" })).json()) as any;
      expect(result.commits).toHaveLength(2);
      expect(result.commitsTruncated).toBe(true);
      expect(result.aheadBy).toBe(7);
      // The newest ones are kept.
      expect(shas(result.commits)).toEqual([merge, r5]);
    } finally {
      LIMITS.compareCommits = before;
    }
    // git leaves whitespace-only changes out of the numstat but not out of the file list: the other files keep their numbers.
    const ws = (await (await compare({ base: r4, head: "main", w: "1" })).json()) as any;
    const byPath = Object.fromEntries(ws.diff.files.map((f: any) => [f.path, f]));
    expect(byPath["src/x.ts"]).toMatchObject({ status: "modified", additions: 0, deletions: 0, hunks: [], truncated: false });
    expect(byPath["topic.txt"]).toMatchObject({ status: "added", additions: 2, deletions: 0 });
    expect(byPath["docs/topic.md"]).toMatchObject({ status: "added", additions: 1, deletions: 0 });
    expect(ws.diff.stats).toEqual({ files: 3, additions: 3, deletions: 0 });
    expect(plain.diff.stats).toEqual({ files: 3, additions: 4, deletions: 1 });
  });

  test("?path= gives the diff of one file with relaxed limits, follows renames, and honors w=1", async () => {
    const lines = (n: number, suffix: string) => Array.from({ length: n }, (_, i) => `line ${i}${suffix}`).join("\n") + "\n";
    const base = await commitFiles(t, repo, { branch: "cmp", from: r1, message: "cmp base", author: A(800), files: { "big.txt": lines(40, ""), "other.txt": "x\n" } });
    const head = await commitFiles(t, repo, { branch: "cmp", message: "cmp change", author: A(810), files: { "big.txt": lines(40, "!"), "other.txt": "y\n" } });
    const before = { ...LIMITS };
    LIMITS.diffFileLines = 10;
    try {
      const whole = (await (await compare({ base, head })).json()) as any;
      expect(whole.diff.files.find((f: any) => f.path === "big.txt")).toMatchObject({ additions: 40, deletions: 40, truncated: true, hunks: [] });
      const single = (await (await compare({ base, head, path: "big.txt" })).json()) as any;
      expect(single.diff.files.map((f: any) => f.path)).toEqual(["big.txt"]);
      expect(single.diff.files[0]).toMatchObject({ truncated: false });
      expect(single.diff.files[0].hunks[0].lines.length).toBe(80);
      expect(single.diff.stats).toEqual({ files: 1, additions: 40, deletions: 40 });
      // The rest of the answer is the same as without ?path=.
      expect(single).toMatchObject({ mergeBase: base, aheadBy: 1, behindBy: 0 });
      expect(shas(single.commits)).toEqual([head]);
      expect(single.commits[0].author.user.handle).toBe("alice");
    } finally {
      Object.assign(LIMITS, before);
    }
    // Renames: either path finds the pair, so the file is not reported as an addition.
    for (const path of ["renamed.txt", "a.txt"]) {
      const renamed = (await (await compare({ base: r3, head: r4, path })).json()) as any;
      expect([path, renamed.diff.files.length, renamed.diff.files[0]?.status, renamed.diff.files[0]?.oldPath]).toEqual([path, 1, "renamed", "a.txt"]);
    }
    // A path the comparison does not touch gives an empty diff; bad paths are refused.
    expect(((await (await compare({ base: r3, head: r4, path: "src/x.ts" })).json()) as any).diff).toEqual({ files: [], stats: { files: 0, additions: 0, deletions: 0 }, truncated: false });
    expect((await errorOf(await compare({ base: r3, head: r4, path: "../x" }))).status).toBe(400);
    // w=1 and ?path= together.
    const ws = (await (await compare({ base: r4, head: "main", path: "src/x.ts", w: "1" })).json()) as any;
    expect(ws.diff.files).toHaveLength(1);
    expect(ws.diff.files[0]).toMatchObject({ path: "src/x.ts", additions: 0, deletions: 0 });
    const plain = (await (await compare({ base: r4, head: "main", path: "src/x.ts" })).json()) as any;
    expect(plain.diff.files[0]).toMatchObject({ additions: 1, deletions: 1 });
  });

  test("unrelated histories have no merge base and are compared directly", async () => {
    const orphan = await commitFiles(t, repo, { branch: "orphan", message: "Orphan root", author: A(500), files: { "orphan.txt": "o\n" } });
    const result = (await (await compare({ base: "main", head: orphan })).json()) as any;
    expect(result.mergeBase).toBeNull();
    expect(result.aheadBy).toBe(1);
    expect(result.behindBy).toBe(8);
    expect(result.diff.files.some((f: any) => f.path === "orphan.txt" && f.status === "added")).toBe(true);
    expect(result.diff.files.some((f: any) => f.path === "topic.txt" && f.status === "deleted")).toBe(true);
  });

  test("errors and access", async () => {
    expect((await errorOf(await compare({ base: "nope", head: "main" }))).status).toBe(404);
    expect((await errorOf(await compare({ base: "main", head: "nope" }))).status).toBe(404);
    expect((await errorOf(await compare({ base: "--all", head: "main" }))).status).toBe(404);
    expect((await errorOf(await compare({ base: "main", head: "main" }, eve))).status).toBe(404);
    expect((await errorOf(await compare({ base: "main", head: "main" }, null))).status).toBe(404);
    expect((await compare({ base: "main", head: "topic" }, bob)).status).toBe(200);
  });
});

describe("compare with a fork", () => {
  let bobFork: RepoRow, carolFork: RepoRow, nestedFork: RepoRow, privateFork: RepoRow, unrelated: RepoRow;
  let fix: string;

  const tempRefs = async () => {
    const left = await readdir(join(t.dataDir, "tmp", "compare")).catch(() => []);
    return [(await gitText(t, repo.id, ["for-each-ref", "--format=%(refname)", "refs/git-mcp"])).trim(), ...left].filter(Boolean).join("\n");
  };

  beforeAll(async () => {
    bobFork = await t.repo({ owner: bob, name: "hist", visibility: "public", forkOf: repo });
    nestedFork = await t.repo({ owner: carol, name: "hist-nested", visibility: "public", forkOf: bobFork });
    privateFork = await t.repo({ owner: bob, name: "hist-private", visibility: "private", forkOf: repo });
    unrelated = await t.repo({ owner: bob, name: "elsewhere", visibility: "public", init: true });
    carolFork = await t.repo({ owner: carol, name: "hist", visibility: "public", forkOf: repo });
    fix = await commitFiles(t, bobFork, { branch: "fix", from: "main", message: "Bob fixes things", author: B(600), files: { "fix.txt": "fixed\n", "src/x.ts": "x3\n" } });
    await commitFiles(t, bobFork, { branch: "fix", message: "Bob fixes more", author: B(610), files: { "fix2.txt": "more\n" } });
    await commitFiles(t, nestedFork, { branch: "deep", from: "main", message: "Nested work", author: A(620), files: { "deep.txt": "deep\n" } });
    await commitFiles(t, privateFork, { branch: "secret", from: "main", message: "Secret work", author: B(630), files: { "secret.txt": "shh\n" } });
    await gitText(t, bobFork.id, ["tag", "fork-tag", fix]);
  });

  const forkCompare = (params: Record<string, string>, user: TestUser | null = bob) => get(t, user, `${BASE}/compare?${q(params)}`);

  test("a branch of a fork in the same fork network; the temporary ref is gone afterwards", async () => {
    const res = await forkCompare({ base: "main", head: "fix", headRepo: "bob/hist" });
    expect(res.status).toBe(200);
    const result = (await res.json()) as any;
    expect(result.head).toMatchObject({ kind: "branch", name: "fix" });
    expect(result).toMatchObject({ aheadBy: 2, behindBy: 0, mergeBase: r5, commitsTruncated: false });
    expect(result.commits.map((c: any) => c.subject)).toEqual(["Bob fixes things", "Bob fixes more"]);
    expect(result.commits[0].author.user.handle).toBe("bob");
    expect(result.diff.files.map((f: any) => f.path).sort()).toEqual(["fix.txt", "fix2.txt", "src/x.ts"]);
    expect(await tempRefs()).toBe("");
    const single = (await (await forkCompare({ base: "main", head: "fix", headRepo: "bob/hist", path: "fix2.txt" })).json()) as any;
    expect(single.diff.files.map((f: any) => f.path)).toEqual(["fix2.txt"]);
    expect(single).toMatchObject({ aheadBy: 2, head: { name: "fix" } });
    expect(await tempRefs()).toBe("");
    // The fork's objects never reach the base repository, and no throwaway repository is left behind.
    await expect(gitText(t, repo.id, ["cat-file", "-t", result.head.sha])).rejects.toThrow();
    expect(await readdir(join(t.dataDir, "tmp", "compare"))).toEqual([]);
    expect((await gitText(t, repo.id, ["for-each-ref", "--format=%(refname)", "refs/heads"])).includes("fix")).toBe(false);
  });

  test("the fork's default branch, a tag, a SHA; forks of forks and sibling forks; the repository itself", async () => {
    const defaults = (await (await forkCompare({ base: "main", headRepo: "bob/hist" })).json()) as any;
    expect(defaults.head).toMatchObject({ name: "main", sha: r5 });
    expect(defaults.aheadBy).toBe(0);
    const tagged = (await (await forkCompare({ base: "main", head: "fork-tag", headRepo: "bob/hist" })).json()) as any;
    expect(tagged.head).toMatchObject({ kind: "tag", sha: fix });
    const bySha = (await (await forkCompare({ base: "main", head: fix, headRepo: "bob/hist" })).json()) as any;
    expect(bySha.head).toMatchObject({ kind: "commit", sha: fix });
    expect(bySha.commits.map((c: any) => c.subject)).toEqual(["Bob fixes things"]);
    const nested = (await (await forkCompare({ base: "main", head: "deep", headRepo: "carol/hist-nested" })).json()) as any;
    expect(nested).toMatchObject({ aheadBy: 1, head: { name: "deep" } });
    const sibling = (await (await forkCompare({ base: "main", head: "main", headRepo: "carol/hist" })).json()) as any;
    expect(sibling.aheadBy).toBe(0);
    const itself = (await (await forkCompare({ base: "main", head: "topic", headRepo: "alice/hist" }, alice)).json()) as any;
    expect(itself.head).toMatchObject({ name: "topic", sha: t2 });
    expect(await tempRefs()).toBe("");
  });

  test("a fork compared against a sibling fork's base: the fork network is the fork root, whichever repository is asked", async () => {
    // From the point of view of bob/hist, alice/hist (its parent) and carol/hist (a sibling) are in the same network.
    const res = await get(t, bob, `/api/repos/bob/hist/compare?${q({ base: "main", head: "main", headRepo: "carol/hist" })}`);
    expect(res.status).toBe(200);
    const res2 = await get(t, bob, `/api/repos/bob/hist/compare?${q({ base: "main", head: "main", headRepo: "alice/hist" })}`);
    expect(res2.status).toBe(200);
  });

  test("refused: unreadable forks (404), repositories outside the network (400), malformed names, unknown refs; nothing is left behind", async () => {
    // carol cannot read bob's private fork; the answer does not tell whether it exists.
    expect(await errorOf(await forkCompare({ base: "main", head: "secret", headRepo: "bob/hist-private" }, carol))).toMatchObject({ status: 404, message: "Repository not found" });
    expect((await errorOf(await forkCompare({ base: "main", head: "secret", headRepo: "bob/does-not-exist" }, carol))).message).toBe("Repository not found");
    // bob can read it, and it is in the network.
    expect((await forkCompare({ base: "main", head: "secret", headRepo: "bob/hist-private" }, bob)).status).toBe(200);
    expect(await errorOf(await forkCompare({ base: "main", head: "main", headRepo: "bob/elsewhere" }))).toMatchObject({ status: 400, message: expect.stringContaining("fork network") });
    for (const headRepo of ["bob", "a/b/c", "/hist", "bob/"]) expect([headRepo, (await errorOf(await forkCompare({ base: "main", head: "main", headRepo }))).status]).toEqual([headRepo, 400]);
    expect((await errorOf(await forkCompare({ base: "main", head: "nope", headRepo: "bob/hist" }))).status).toBe(404);
    expect((await errorOf(await forkCompare({ base: "nope", head: "fix", headRepo: "bob/hist" }))).status).toBe(404);
    expect((await errorOf(await forkCompare({ base: "main", head: "fix", headRepo: "bob/hist" }, eve))).status).toBe(404);
    expect(await tempRefs()).toBe("");
    expect(unrelated.id).not.toBe(repo.id);
  });
});

describe("blame", () => {
  let s1: string, s2: string, s3: string;

  beforeAll(async () => {
    s1 = await commitFiles(t, repo, { branch: "blamed", from: r1, message: "Story starts", author: A(700), files: { "story.txt": "line1\nline2\nline3\n", "bin.dat": new Uint8Array([0, 1, 2]), "empty.txt": "", "crlf.txt": "a\r\nb\r\n" } });
    s2 = await commitFiles(t, repo, { branch: "blamed", message: "Bob edits the story", author: B(710), files: { "story.txt": "line1\nLINE2 by bob\nline3\nline4\nline5\n" } });
    s3 = await commitFiles(t, repo, { branch: "blamed", message: "Mallory appends", author: M(720), files: { "story.txt": "line1\nLINE2 by bob\nline3\nline4\nline5\nünï cödé ✓\n" } });
  });

  test("ranges per commit, with the lines of the file; adjacent lines of one commit form one range", async () => {
    const body = await getJson(t, alice, `${BASE}/blame?${q({ ref: "blamed", path: "story.txt" })}`);
    expect(body.ref).toMatchObject({ name: "blamed", sha: s3 });
    expect(body.path).toBe("story.txt");
    expect(body.lines).toEqual(["line1", "LINE2 by bob", "line3", "line4", "line5", "ünï cödé ✓"]);
    expect(body.ranges.map((r: any) => [r.startLine, r.lineCount, r.commit.sha])).toEqual([
      [1, 1, s1],
      [2, 1, s2],
      [3, 1, s1],
      [4, 2, s2],
      [6, 1, s3],
    ]);
    expect(body.ranges[1].commit).toMatchObject({ shortSha: s2.slice(0, 7), subject: "Bob edits the story", author: { name: "Bob Builder", email: "bob@example.com", date: minutesAfter(710).toISOString(), user: { handle: "bob" } } });
    expect(body.ranges[4].commit.author).toMatchObject({ name: "Mallory", user: null });
    expect(body.ranges.reduce((n: number, r: any) => n + r.lineCount, 0)).toBe(body.lines.length);
  });

  test("at an older ref, with CRLF, empty and renamed files", async () => {
    const old = await getJson(t, alice, `${BASE}/blame?${q({ ref: s1, path: "story.txt" })}`);
    expect(old.lines).toEqual(["line1", "line2", "line3"]);
    expect(old.ranges).toHaveLength(1);
    expect(await getJson(t, alice, `${BASE}/blame?${q({ ref: "blamed", path: "empty.txt" })}`)).toMatchObject({ lines: [], ranges: [] });
    expect((await getJson(t, alice, `${BASE}/blame?${q({ ref: "blamed", path: "crlf.txt" })}`)).lines).toEqual(["a\r", "b\r"]);
    // Blame follows renames: the lines of renamed.txt come from the commits that wrote them as a.txt.
    const renamed = await getJson(t, alice, `${BASE}/blame?${q({ path: "renamed.txt" })}`);
    expect(renamed.lines).toEqual(["one", "two", "three"]);
    expect(renamed.ranges.map((r: any) => [r.startLine, r.commit.sha])).toEqual([[1, r1], [2, r2], [3, r4]]);
  });

  test("a .mailmap in the repository does not rename the authors: blame shows what the commits carry", async () => {
    const mapped = await commitFiles(t, repo, { branch: "mapped", from: s3, message: "Add a mailmap", author: A(730), files: { ".mailmap": "Eve Evil <evil@example.test> <alice@example.com>\nMallory Mapped <mapped@example.test> <mallory@evil.test>\n" } });
    // In a bare repository git reads HEAD:.mailmap by itself: make HEAD the branch that has one.
    await gitText(t, repo.id, ["symbolic-ref", "HEAD", "refs/heads/mapped"]);
    try {
      const plain = await gitText(t, repo.id, ["blame", "--porcelain", s3, "--", "story.txt"]);
      expect(plain).toContain("author Eve Evil"); // what git itself would do
      const body = await getJson(t, alice, `${BASE}/blame?${q({ ref: mapped, path: "story.txt" })}`);
      expect(body.ranges.map((r: any) => [r.commit.author.name, r.commit.author.email])).toEqual([
        ["Alice", "alice@example.com"],
        ["Bob Builder", "bob@example.com"],
        ["Alice", "alice@example.com"],
        ["Bob Builder", "bob@example.com"],
        ["Mallory", "mallory@evil.test"],
      ]);
      expect((await getJson(t, alice, `${BASE}/commits?ref=${mapped}&limit=3`)).items.map((c: any) => c.author.name)).toEqual(["Alice", "Mallory", "Bob Builder"]);
    } finally {
      await gitText(t, repo.id, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    }
  });

  test("binary, large, symlink, directory and missing files are refused", async () => {
    expect(await errorOf(await get(t, alice, `${BASE}/blame?${q({ ref: "blamed", path: "bin.dat" })}`))).toMatchObject({ status: 400, details: { reason: "binary" } });
    const before = LIMITS.blobTextBytes;
    LIMITS.blobTextBytes = 20;
    try {
      expect(await errorOf(await get(t, alice, `${BASE}/blame?${q({ ref: "blamed", path: "story.txt" })}`))).toMatchObject({ status: 400, details: { reason: "too_large" } });
    } finally {
      LIMITS.blobTextBytes = before;
    }
    const link = await commitFiles(t, repo, { branch: "links", from: r1, message: "link", files: { l: { content: "a.txt", mode: "120000" } } });
    expect(await errorOf(await get(t, alice, `${BASE}/blame?${q({ ref: link, path: "l" })}`))).toMatchObject({ status: 400, details: { reason: "not_a_file" } });
    expect((await errorOf(await get(t, alice, `${BASE}/blame?path=src`))).status).toBe(404);
    expect((await errorOf(await get(t, alice, `${BASE}/blame?path=nope.txt`))).status).toBe(404);
    expect((await errorOf(await get(t, alice, `${BASE}/blame`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/blame?path=../x`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/blame?path=a.txt&ref=nope`))).status).toBe(404);
    expect((await errorOf(await get(t, eve, `${BASE}/blame?path=renamed.txt`))).status).toBe(404);
    expect((await get(t, bob, `${BASE}/blame?path=renamed.txt`)).status).toBe(200);
  });
});

describe("module start", () => {
  test("leftovers of comparisons with forks are removed at startup", async () => {
    const leftover = join(t.dataDir, "tmp", "compare", "crashed.git");
    await mkdir(join(leftover, "objects"), { recursive: true });
    const stop = await browseModule.start!(t.ctx);
    expect(await readdir(join(t.dataDir, "tmp")).catch(() => [])).not.toContain("compare");
    await stop();
  });
});
