import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { branchRef } from "../../shared/refs";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp } from "../test-utils";
import {
  aheadBehind,
  cleanPath,
  commitsBetween,
  compareCommits,
  diff,
  entryAt,
  getCommit,
  isAncestor,
  isBinary,
  listBranchRefs,
  listTree,
  log,
  mergeBase,
  parseLfsPointer,
  parseRawNumstat,
  readBlob,
  repoGit,
  resolveRef,
  unquotePath,
} from "./read";
import { writeTree } from "./write";

let t: TestApp;
let repo: RepoRow;
let first: string, second: string, feature: string;

beforeAll(async () => {
  t = await testApp();
  const alice = t.user({ name: "Alice", handle: "alice" });
  repo = await t.repo({ owner: alice, name: "demo", init: true });
  first = await t.commit(repo, {
    branch: "main",
    files: { "one.txt": "a\nb\nc\n", "sp ace.txt": "x\n", "bin.dat": "\u0000\u0001", "dir/inner.md": "hi\n", "dir/deep/x.ts": "export const x = 1;\n" },
    message: "First\n\nWith a body.",
  });
  second = await t.commit(repo, {
    branch: "main",
    files: { "one.txt": null, "renamed.txt": "a\nB\nc\nd\n", "sp ace.txt": null, "ta\tb.txt": "tab\n", "bin.dat": "\u0000\u0002" },
    message: "Second",
  });
  feature = await t.commit(repo, { branch: "feature/x", from: "main", files: { "feature.txt": "f\n" }, message: "Feature" });
});

afterAll(() => t.cleanup());

const r = () => repoGit(t.ctx.repos, repo.id);

describe("refs", () => {
  test("resolveRef: branches, slashes, SHAs, refs and rejects", async () => {
    expect(await resolveRef(r(), "main")).toMatchObject({ kind: "branch", name: "main", sha: second });
    expect(await resolveRef(r(), "feature/x")).toMatchObject({ kind: "branch", sha: feature });
    expect(await resolveRef(r(), first.slice(0, 8))).toMatchObject({ kind: "commit", sha: first });
    expect(await resolveRef(r(), first)).toMatchObject({ kind: "commit", sha: first });
    expect(await resolveRef(r(), branchRef("main"))).toMatchObject({ kind: "branch", name: "main" });
    for (const bad of ["--help", "nope", "", "a b", "../x", "main^{tree}", "-x"]) expect(await resolveRef(r(), bad)).toBeNull();
  });

  test("listBranchRefs", async () => {
    const branches = await listBranchRefs(r());
    expect(branches.map((b) => [b.name, b.commitSha])).toEqual([
      ["feature/x", feature],
      ["main", second],
    ]);
  });
});

describe("commits", () => {
  test("getCommit parses subject, body, parents and dates", async () => {
    const commit = (await getCommit(r(), first))!;
    expect(commit.subject).toBe("First");
    expect(commit.body).toBe("With a body.");
    expect(commit.parents.length).toBe(1);
    expect(commit.author.email).toBe("author@example.com");
    expect(commit.author.date).toMatch(/Z$/);
  });

  test("log with paths and paging", async () => {
    const all = await log(r(), { from: second, limit: 10 });
    expect(all.commits.map((c) => c.sha)).toEqual([second, first, all.commits[2]!.sha]);
    expect(all.hasMore).toBe(false);
    const page = await log(r(), { from: second, limit: 1 });
    expect(page.hasMore).toBe(true);
    const onlyDir = await log(r(), { from: second, limit: 10, path: "dir" });
    expect(onlyDir.commits.map((c) => c.sha)).toEqual([first]);
  });

  test("ranges, merge bases, ancestry", async () => {
    expect((await commitsBetween(r(), second, feature)).commits.map((c) => c.sha)).toEqual([feature]);
    expect(await mergeBase(r(), second, feature)).toBe(second);
    expect(await isAncestor(r(), first, feature)).toBe(true);
    expect(await isAncestor(r(), feature, first)).toBe(false);
    expect(await aheadBehind(r(), first, feature)).toEqual({ ahead: 2, behind: 0 });
  });
});

describe("trees and blobs", () => {
  test("listTree sorts directories first and fills paths", async () => {
    const root = (await listTree(r(), first, ""))!;
    expect(root.map((e) => [e.name, e.type])).toEqual([
      ["dir", "tree"],
      ["README.md", "blob"],
      ["bin.dat", "blob"],
      ["one.txt", "blob"],
      ["sp ace.txt", "blob"],
    ]);
    const dir = (await listTree(r(), first, "dir"))!;
    expect(dir.map((e) => e.path)).toEqual(["dir/deep", "dir/inner.md"]);
    expect(await listTree(r(), first, "one.txt")).toBeNull();
    expect(await listTree(r(), first, "missing")).toBeNull();
  });

  test("entryAt and readBlob", async () => {
    const entry = (await entryAt(r(), first, "dir/deep/x.ts"))!;
    expect(entry).toMatchObject({ name: "x.ts", path: "dir/deep/x.ts", type: "blob", size: 20 });
    expect((await entryAt(r(), first, ""))!.type).toBe("tree");
    expect(await entryAt(r(), first, "dir/nope")).toBeNull();
    const blob = (await readBlob(r(), entry.sha))!;
    expect(new TextDecoder().decode(blob.data)).toBe("export const x = 1;\n");
    const cut = (await readBlob(r(), entry.sha, 5))!;
    expect(cut).toMatchObject({ size: 20, truncated: true });
    expect(cut.data.length).toBe(5);
    const bin = (await readBlob(r(), (await entryAt(r(), first, "bin.dat"))!.sha))!;
    expect(isBinary(bin.data)).toBe(true);
    expect(isBinary(new TextEncoder().encode("héllo"))).toBe(false);
  });

  test("cleanPath, unquotePath, LFS pointers", () => {
    expect(cleanPath("/a/b/")).toBe("a/b");
    expect(cleanPath("")).toBe("");
    for (const bad of ["a/../b", "./a", "a//b", "a\u0000b"]) expect(cleanPath(bad)).toBeNull();
    expect(unquotePath('"ta\\tb.txt"')).toBe("ta\tb.txt");
    expect(unquotePath('"\\303\\251t\\303\\251.txt"')).toBe("été.txt");
    expect(parseLfsPointer(`version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12345\n`)).toEqual({ oid: "a".repeat(64), size: 12345 });
  });
});

describe("diff", () => {
  test("renames, deletions, additions, binary files and unusual names", async () => {
    const result = await diff(r(), first, second);
    const byPath = Object.fromEntries(result.files.map((f) => [f.path, f]));
    expect(result.files.length).toBe(4);
    expect(byPath["renamed.txt"]).toMatchObject({ status: "renamed", oldPath: "one.txt", additions: 2, deletions: 1, similarity: 50 });
    expect(byPath["renamed.txt"]!.hunks[0]!.lines.map((l) => `${l.type}:${l.oldLine}:${l.newLine}:${l.content}`)).toEqual([
      "context:1:1:a",
      "del:2:null:b",
      "add:null:2:B",
      "context:3:3:c",
      "add:null:4:d",
    ]);
    expect(byPath["sp ace.txt"]).toMatchObject({ status: "deleted", deletions: 1 });
    expect(byPath["sp ace.txt"]!.hunks.length).toBe(1);
    expect(byPath["ta\tb.txt"]).toMatchObject({ status: "added", additions: 1 });
    expect(byPath["ta\tb.txt"]!.hunks[0]!.lines[0]).toMatchObject({ type: "add", newLine: 1, content: "tab" });
    expect(byPath["bin.dat"]).toMatchObject({ binary: true, hunks: [], truncated: false });
    expect(result.stats).toEqual({ files: 4, additions: 3, deletions: 2 });
  });

  test("limits: large files lose their patch, extra files are left out", async () => {
    const small = await diff(r(), first, second, { limits: { maxFileLines: 2 } });
    expect(small.files.find((f) => f.path === "renamed.txt")).toMatchObject({ truncated: true, hunks: [] });
    const few = await diff(r(), first, second, { limits: { maxFiles: 2 } });
    expect(few.files.length).toBe(2);
    expect(few.truncated).toBe(true);
    expect(few.stats.files).toBe(4);
  });

  test("root commits diff against the empty tree; compareCommits", async () => {
    const commits = await log(r(), { from: first, limit: 10 });
    const root = commits.commits[commits.commits.length - 1]!;
    const result = await diff(r(), null, root.sha);
    expect(result.files.map((f) => f.status)).toEqual(["added"]);
    const comparison = await compareCommits(r(), second, feature);
    expect(comparison).toMatchObject({ mergeBase: second, aheadBy: 1, behindBy: 0, commitsTotal: 1 });
    expect(comparison.diff.files.map((f) => f.path)).toEqual(["feature.txt"]);
  });
});

describe("writeTree", () => {
  test("a file can replace a directory and vice versa", async () => {
    const tree = await writeTree(r(), (await getCommit(r(), first))!.tree, [{ path: "dir", content: "now a file\n" }, { path: "one.txt/inner", content: "x" }]);
    const out = await t.ctx.repos.git.text(["ls-tree", "-r", "--name-only", tree], { gitDir: r().gitDir });
    expect(out.trim().split("\n").sort()).toEqual(["README.md", "bin.dat", "dir", "one.txt/inner", "sp ace.txt"]);
  });
});

describe("whitespace-ignoring diffs", () => {
  test("numstat records are matched to raw entries by path: files git leaves out of the numstat do not shift the others", () => {
    const sha = (c: string) => c.repeat(40);
    const raw = (status: string, path: string, old = "100644", mode = "100644") => `:${old} ${mode} ${sha("a")} ${sha("b")} ${status}\0${path}\0`;
    // `git diff -w --raw --numstat -z`: x.ts only changed whitespace, so the numstat has no record for it.
    const out = raw("M", "a.txt") + raw("M", "x.ts") + raw("A", "z.txt", "000000") + "1\t0\ta.txt\0" + "5\t0\tz.txt\0";
    const entries = parseRawNumstat(out);
    expect(entries.map((e) => [e.path, e.additions, e.deletions, e.binary])).toEqual([
      ["a.txt", 1, 0, false],
      ["x.ts", 0, 0, false],
      ["z.txt", 5, 0, false],
    ]);
    // Renames carry both paths in the numstat.
    const renamed = `:100644 100644 ${sha("a")} ${sha("b")} R090\0old.txt\0new.txt\0` + raw("M", "b.txt") + "2\t1\t\0old.txt\0new.txt\0" + "-\t-\tb.txt\0";
    expect(parseRawNumstat(renamed).map((e) => [e.oldPath, e.path, e.additions, e.deletions, e.binary])).toEqual([
      ["old.txt", "new.txt", 2, 1, false],
      ["b.txt", "b.txt", 0, 0, true],
    ]);
  });

  test("diff with ignoreWhitespace keeps the numbers of the files after a whitespace-only change", async () => {
    const owner = t.user({ handle: "wsowner" });
    const ws = await t.repo({ owner, name: "ws" });
    const before = await t.commit(ws, { branch: "main", files: { "a.txt": "a\n", "m.txt": "m\n", "z.txt": "z\n" }, message: "before" });
    const after = await t.commit(ws, { branch: "main", files: { "a.txt": "a2\n", "m.txt": "m \n", "z.txt": "z\nz2\nz3\n" }, message: "after" });
    const result = await diff(repoGit(t.ctx.repos, ws.id), before, after, { ignoreWhitespace: true });
    const byPath = Object.fromEntries(result.files.map((f) => [f.path, [f.additions, f.deletions]]));
    expect(byPath).toEqual({ "a.txt": [1, 1], "m.txt": [0, 0], "z.txt": [2, 0] });
    expect(result.stats).toEqual({ files: 3, additions: 3, deletions: 1 });
  });
});
