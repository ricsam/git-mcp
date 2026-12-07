import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CodeSearchResult } from "../../shared/types";
import type { RepoRow } from "../repos-core";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { LIMITS } from "./limits";
import { previewOf } from "./search";
import { commitFiles, errorOf, get, getJson, gitText } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, eve: TestUser, root: TestUser;
let code: RepoRow, pub: RepoRow, internal: RepoRow, secret: RepoRow, blank: RepoRow;
let otherHead: string;

const BASE = "/api/repos/alice/code";
const q = (params: Record<string, string>) => new URLSearchParams(params).toString();
const search = (params: Record<string, string>, user: TestUser | null = alice, base = BASE) => get(t, user, `${base}/search?${q(params)}`);
const searchJson = async (params: Record<string, string>, user: TestUser | null = alice, base = BASE) => {
  const res = await search(params, user, base);
  if (!res.ok) throw new Error(`search ${JSON.stringify(params)} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as CodeSearchResult;
};
const everywhere = async (params: Record<string, string>, user: TestUser | null = alice) => {
  const res = await get(t, user, `/api/search/code?${q(params)}`);
  if (!res.ok) throw new Error(`search/code ${JSON.stringify(params)} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as CodeSearchResult;
};
const paths = (result: CodeSearchResult) => [...new Set(result.hits.map((hit) => hit.path))];
const repos = (result: CodeSearchResult) => [...new Set(result.hits.map((hit) => hit.repo.fullName))];

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  bob = t.user({ name: "Bob", handle: "bob" });
  carol = t.user({ name: "Carol", handle: "carol" });
  eve = t.user({ name: "Eve", handle: "eve" });
  root = t.user({ name: "Root", handle: "rooty", role: "admin" });
  code = await t.repo({ owner: alice, name: "code", visibility: "private" });
  t.collaborator(code, bob, "read");
  await commitFiles(t, code, {
    branch: "main",
    message: "Code",
    files: {
      "src/app.ts": "const needle = 1;\nfunction Needle() {}\n// nothing to see\n",
      "src/lib/util.ts": "export const NEEDLE_VALUE = 2;\n",
      "docs/guide.md": "How to find the needle in a haystack\n",
      "regex.txt": "a.b*c literal\nabc\naXbbbc\n",
      "binary.bin": new Uint8Array([0, ...new TextEncoder().encode("needle"), 0]),
      "long.txt": `${"x".repeat(3000)} needle ${"y".repeat(3000)}\n`,
      "many.txt": "needle\n".repeat(60),
      "sp ace/ünï cödé.txt": "ünï needle ✓\n",
      "crlf.txt": "needle with CR\r\n",
    },
  });
  otherHead = await commitFiles(t, code, { branch: "other", from: "main", message: "Other", files: { "other.txt": "needle on other branch\n" } });
  await gitText(t, code.id, ["tag", "tagged", otherHead]);
  pub = await t.repo({ owner: alice, name: "pubcode", visibility: "public" });
  await commitFiles(t, pub, { branch: "main", message: "Pub", files: { "pub.txt": "needle public\n" } });
  internal = await t.repo({ owner: bob, name: "internal", visibility: "internal" });
  await commitFiles(t, internal, { branch: "main", message: "Internal", files: { "internal.txt": "needle internal\n" } });
  secret = await t.repo({ owner: carol, name: "secret", visibility: "private" });
  await commitFiles(t, secret, { branch: "main", message: "Secret", files: { "secret.txt": "needle secret\n" } });
  blank = await t.repo({ owner: alice, name: "blank", visibility: "public" });
  // The order of "most recently pushed".
  const pushed = t.ctx.db.query("UPDATE repositories SET pushed_at = ? WHERE id = ?");
  pushed.run("2025-03-01T00:00:00.000Z", code.id);
  pushed.run("2025-03-02T00:00:00.000Z", internal.id);
  pushed.run("2025-03-03T00:00:00.000Z", pub.id);
  pushed.run("2025-03-04T00:00:00.000Z", secret.id);
});

afterAll(() => t.cleanup());

describe("search in one repository", () => {
  test("case-insensitive matches with file, line and preview; binary files are skipped; each file is capped", async () => {
    const result = await searchJson({ q: "needle", limit: "200" });
    expect(result.truncated).toBe(false);
    expect(paths(result)).toEqual(["crlf.txt", "docs/guide.md", "long.txt", "many.txt", "sp ace/ünï cödé.txt", "src/app.ts", "src/lib/util.ts"]);
    expect(result.hits.filter((hit) => hit.path === "many.txt")).toHaveLength(50);
    const app = result.hits.filter((hit) => hit.path === "src/app.ts");
    expect(app).toEqual([
      { repo: { id: code.id, fullName: "alice/code" }, ref: "main", path: "src/app.ts", line: 1, preview: "const needle = 1;" },
      { repo: { id: code.id, fullName: "alice/code" }, ref: "main", path: "src/app.ts", line: 2, preview: "function Needle() {}" },
    ]);
    expect(result.hits.find((hit) => hit.path === "crlf.txt")!.preview).toBe("needle with CR");
    expect(result.hits.find((hit) => hit.path === "sp ace/ünï cödé.txt")).toMatchObject({ line: 1, preview: "ünï needle ✓" });
    expect(result.hits.some((hit) => hit.path === "binary.bin")).toBe(false);
  });

  test("the text is a fixed string, not a pattern; options and odd characters are harmless", async () => {
    expect((await searchJson({ q: "a.b*c" })).hits.map((hit) => [hit.path, hit.line])).toEqual([["regex.txt", 1]]);
    expect((await searchJson({ q: ".*" })).hits).toEqual([]);
    for (const text of ["--help", "-e", "-n", "--no-index", "\\", '"', "'", "$(id)", "a|b"]) {
      const result = await searchJson({ q: text });
      expect([text, result.hits.length]).toEqual([text, 0]);
    }
    expect((await searchJson({ q: "ÜNÏ" })).hits.map((hit) => hit.path)).toEqual(["sp ace/ünï cödé.txt"]);
  });

  test("path restricts to a directory or a file; a path that does not exist finds nothing", async () => {
    expect(paths(await searchJson({ q: "needle", path: "src" }))).toEqual(["src/app.ts", "src/lib/util.ts"]);
    expect(paths(await searchJson({ q: "needle", path: "/src/lib/" }))).toEqual(["src/lib/util.ts"]);
    expect(paths(await searchJson({ q: "needle", path: "docs/guide.md" }))).toEqual(["docs/guide.md"]);
    expect((await searchJson({ q: "needle", path: "nope" })).hits).toEqual([]);
    expect((await errorOf(await search({ q: "needle", path: "../x" }))).status).toBe(400);
  });

  test("refs: a branch, a tag or a SHA; hits name the ref they were found at", async () => {
    const onOther = await searchJson({ q: "needle", ref: "other", path: "other.txt" });
    expect(onOther.hits).toEqual([{ repo: { id: code.id, fullName: "alice/code" }, ref: "other", path: "other.txt", line: 1, preview: "needle on other branch" }]);
    expect((await searchJson({ q: "other branch", ref: "tagged" })).hits[0]).toMatchObject({ ref: "tagged", path: "other.txt" });
    expect((await searchJson({ q: "other branch", ref: otherHead.slice(0, 10) })).hits[0]).toMatchObject({ ref: otherHead, path: "other.txt" });
    expect((await searchJson({ q: "other branch" })).hits).toEqual([]);
    expect((await errorOf(await search({ q: "needle", ref: "nope" }))).status).toBe(404);
    expect((await errorOf(await search({ q: "needle", ref: "--all" }))).status).toBe(404);
  });

  test("hits are bounded: limit (and truncated), output size, time", async () => {
    const few = await searchJson({ q: "needle", limit: "3" });
    expect(few.hits).toHaveLength(3);
    expect(few.truncated).toBe(true);
    // Exactly as many hits as the limit is not truncation.
    const exact = await searchJson({ q: "needle", path: "docs", limit: "1" });
    expect(exact).toMatchObject({ truncated: false });
    expect(exact.hits).toHaveLength(1);
    expect((await searchJson({ q: "needle", limit: "100000" })).hits.length).toBeLessThanOrEqual(LIMITS.searchHits);
    const before = { ...LIMITS };
    const git = t.ctx.repos.git;
    const spawn = git.spawn;
    try {
      LIMITS.searchBytes = 300;
      const cut = await searchJson({ q: "needle", limit: "200" });
      expect(cut.truncated).toBe(true);
      expect(cut.hits.length).toBeLessThan(57);
      Object.assign(LIMITS, before);
      // Time: a git grep that cannot answer within the budget is stopped when it runs out, and the result says so. This
      // git grep starts a second late (its sleep holds no pipes): with a real git and a tiny budget, git's exit could
      // reach the event loop before the timer did, and the complete result would rightly not be marked truncated.
      git.spawn = ((args, opts = {}) =>
        args[0] === "grep"
          ? Bun.spawn(["sh", "-c", 'sleep 1 </dev/null >/dev/null 2>&1; exec "$@"', "sh", ...git.argv(args, opts)], {
              cwd: opts.cwd ?? opts.gitDir ?? git.homeDir,
              env: git.env(opts.env),
              stdin: "pipe",
              stdout: "pipe",
              stderr: "pipe",
            })
          : spawn.call(git, args, opts)) as typeof git.spawn;
      LIMITS.searchMs = 50;
      const started = Date.now();
      expect((await searchJson({ q: "needle", limit: "200" })).truncated).toBe(true);
      expect(Date.now() - started).toBeLessThan(900); // the budget ended it, not git
    } finally {
      git.spawn = spawn;
      Object.assign(LIMITS, before);
    }
  });

  test("long lines are cut to a window around the match", async () => {
    const hit = (await searchJson({ q: "needle", path: "long.txt" })).hits[0]!;
    expect(hit.preview.length).toBeLessThanOrEqual(LIMITS.searchPreview + 2);
    expect(hit.preview).toContain("needle");
    expect(hit.preview.startsWith("…")).toBe(true);
    expect(hit.preview.endsWith("…")).toBe(true);
    expect(previewOf("  short line  \r", "x")).toBe("short line");
    expect(previewOf(`needle${"z".repeat(1000)}`, "needle")).toBe(`needle${"z".repeat(LIMITS.searchPreview - 6)}…`);
  });

  test("the search text is validated; an empty repository has nothing to find", async () => {
    const invalid: Record<string, string>[] = [{}, { q: "" }, { q: "   " }, { q: "a\nb" }, { q: "a\rb" }, { q: "a\u0000b" }, { q: "x".repeat(LIMITS.searchQuery + 1) }];
    for (const params of invalid) {
      expect([JSON.stringify(params), (await errorOf(await search(params))).status]).toEqual([JSON.stringify(params), 400]);
    }
    expect(await searchJson({ q: "needle" }, alice, "/api/repos/alice/blank")).toEqual({ hits: [], truncated: false });
    expect((await errorOf(await search({ q: "needle", ref: "main" }, alice, "/api/repos/alice/blank"))).details).toEqual({ empty: true });
    expect(blank.is_empty).toBe(1);
  });

  test("access: members read; strangers and anonymous callers get 404 on private repositories, public ones are open", async () => {
    expect((await searchJson({ q: "needle" }, bob)).hits.length).toBeGreaterThan(0);
    expect((await errorOf(await search({ q: "needle" }, eve))).status).toBe(404);
    expect((await errorOf(await search({ q: "needle" }, null))).status).toBe(404);
    expect(await searchJson({ q: "needle" }, null, "/api/repos/alice/pubcode")).toMatchObject({ hits: [{ path: "pub.txt" }] });
  });
});

describe("search across repositories", () => {
  test("only readable repositories are searched; most recently pushed first", async () => {
    const result = await everywhere({ q: "needle", limit: "200" });
    expect(repos(result)).toEqual(["alice/pubcode", "bob/internal", "alice/code"]);
    expect(result.truncated).toBe(false);
    expect(result.hits[0]).toEqual({ repo: { id: pub.id, fullName: "alice/pubcode" }, ref: "main", path: "pub.txt", line: 1, preview: "needle public" });
    // Another user's private repository never shows up, whatever the query.
    expect(result.hits.some((hit) => hit.repo.fullName === "carol/secret")).toBe(false);
    expect((await everywhere({ q: "secret" })).hits).toEqual([]);
  });

  test("what each person may read decides the results", async () => {
    expect(repos(await everywhere({ q: "needle", limit: "200" }, carol))).toEqual(["carol/secret", "alice/pubcode", "bob/internal"]);
    expect(repos(await everywhere({ q: "needle", limit: "200" }, bob))).toEqual(["alice/pubcode", "bob/internal", "alice/code"]);
    expect(repos(await everywhere({ q: "needle", limit: "200" }, eve))).toEqual(["alice/pubcode", "bob/internal"]);
    expect(repos(await everywhere({ q: "needle", limit: "200" }, root))).toEqual(["carol/secret", "alice/pubcode", "bob/internal", "alice/code"]);
    // Anonymous visitors: public repositories only.
    expect(repos(await everywhere({ q: "needle", limit: "200" }, null))).toEqual(["alice/pubcode"]);
    // Access follows changes at once.
    t.ctx.db.query("DELETE FROM repo_members WHERE repo_id = ? AND user_id = ?").run(code.id, bob.user.id);
    expect(repos(await everywhere({ q: "needle", limit: "200" }, bob))).toEqual(["alice/pubcode", "bob/internal"]);
    t.collaborator(code, bob, "read");
    expect(repos(await everywhere({ q: "needle", limit: "200" }, bob))).toContain("alice/code");
    t.collaborator(secret, eve, "read");
    expect(repos(await everywhere({ q: "needle", limit: "200" }, eve))).toContain("carol/secret");
    t.ctx.db.query("DELETE FROM repo_members WHERE repo_id = ? AND user_id = ?").run(secret.id, eve.user.id);
  });

  test("with public repositories switched off, anonymous visitors find nothing and public acts as internal", async () => {
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, allowPublicRepos: false });
    try {
      expect((await everywhere({ q: "needle" }, null)).hits).toEqual([]);
      expect(repos(await everywhere({ q: "needle", limit: "200" }, eve))).toEqual(["alice/pubcode", "bob/internal"]);
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
  });

  test("bounded: hit limit, repositories searched; truncated says so", async () => {
    const limited = await everywhere({ q: "needle", limit: "2" });
    expect(limited.hits).toHaveLength(2);
    expect(limited.truncated).toBe(true);
    expect(repos(limited)).toEqual(["alice/pubcode", "bob/internal"]);
    const before = LIMITS.searchRepos;
    LIMITS.searchRepos = 2;
    try {
      const some = await everywhere({ q: "needle", limit: "200" });
      expect(repos(some)).toEqual(["alice/pubcode", "bob/internal"]);
      expect(some.truncated).toBe(true);
    } finally {
      LIMITS.searchRepos = before;
    }
    // Exactly the hits that exist: not truncated.
    const exact = await everywhere({ q: "needle public", limit: "1" });
    expect(exact).toMatchObject({ truncated: false, hits: [{ path: "pub.txt" }] });
  });

  test("validation; archived and empty repositories", async () => {
    const invalid: Record<string, string>[] = [{}, { q: "" }, { q: "a\nb" }, { q: "x".repeat(LIMITS.searchQuery + 1) }];
    for (const params of invalid) {
      expect([JSON.stringify(params), (await errorOf(await get(t, alice, `/api/search/code?${q(params)}`))).status]).toEqual([JSON.stringify(params), 400]);
    }
    t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run("2025-04-01T00:00:00.000Z", pub.id);
    expect(repos(await everywhere({ q: "needle", limit: "200" }))).toContain("alice/pubcode");
    expect((await everywhere({ q: "anything" }, alice)).hits).toEqual([]);
    expect((await get(t, null, "/api/search/code?q=needle")).status).toBe(200);
    // A token that is not valid is refused, not treated as anonymous.
    expect((await get(t, null, "/api/search/code?q=needle", { headers: { Authorization: "Bearer gmp_invalid" } })).status).toBe(401);
  });
});
