import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ZERO_SHA } from "../../shared/refs";
import type { CommitFilesRequest, CommitFilesResponse } from "../../shared/types";
import { now } from "../db";
import type { PushEvent } from "../events";
import { getRepo, type RepoRow } from "../repos-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { isDotGit } from "./commit-api";
import { LIMITS } from "./limits";
import { commitFiles, errorOf, get, getJson, gitText, recordPushes, send } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, eve: TestUser;
let repo: RepoRow, pub: RepoRow;
let pushes: PushEvent[];

const BASE = "/api/repos/alice/work";
const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64");

/** A request body; actions are loosely typed so that tests can send invalid ones. */
type Body = Omit<Partial<CommitFilesRequest>, "actions"> & { actions: unknown[] };

/** POST /commits; returns the response. */
const post = (user: TestUser | null, body: Body, base = BASE) => send(t, user, `${base}/commits`, "POST", { branch: "main", message: "Change", ...body });
/** A commit that must succeed. */
async function commit(user: TestUser | null, body: Body, base = BASE): Promise<CommitFilesResponse> {
  const res = await post(user, body, base);
  const text = await res.text();
  if (res.status !== 201) throw new Error(`POST commits -> ${res.status}: ${text}`);
  return JSON.parse(text) as CommitFilesResponse;
}
const create = (path: string, content: string, extra: Record<string, unknown> = {}) => ({ action: "create", path, content, ...extra });
const update = (path: string, content: string, extra: Record<string, unknown> = {}) => ({ action: "update", path, content, ...extra });
const upsert = (path: string, content: string, extra: Record<string, unknown> = {}) => ({ action: "upsert", path, content, ...extra });

const head = (branch: string, r = repo) => t.head(r, branch);
/** path -> { mode, sha } of every file at a ref. */
async function files(ref: string, r = repo): Promise<Record<string, { mode: string; sha: string }>> {
  const out = await gitText(t, r.id, ["ls-tree", "-r", "-z", ref]);
  const result: Record<string, { mode: string; sha: string }> = {};
  for (const record of out.split("\0")) {
    const match = /^(\d+) \w+ ([0-9a-f]{40})\t([\s\S]*)$/.exec(record);
    if (match) result[match[3]!] = { mode: match[1]!, sha: match[2]! };
  }
  return result;
}
async function blob(ref: string, path: string, r = repo): Promise<Uint8Array> {
  return (await t.ctx.repos.git.run(["cat-file", "blob", `${ref}:${path}`], { gitDir: t.ctx.repos.path(r.id) })).stdout;
}
const text = async (ref: string, path: string) => new TextDecoder().decode(await blob(ref, path));

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  bob = t.user({ name: "Bob", handle: "bob", email: "bob@example.com" });
  carol = t.user({ name: "Carol", handle: "carol", email: "carol@example.com" });
  dave = t.user({ name: "Dave", handle: "dave", email: "dave@example.com" });
  eve = t.user({ name: "Eve", handle: "eve" });
  repo = await t.repo({ owner: alice, name: "work", visibility: "private", init: true });
  t.collaborator(repo, bob, "read");
  t.collaborator(repo, carol, "write");
  t.collaborator(repo, dave, "maintain");
  pub = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
  await commitFiles(t, repo, {
    branch: "main",
    message: "Fixtures",
    files: {
      "docs/guide.md": "guide\n",
      "src/app.ts": "export const app = 1;\n",
      "bin/run.sh": { content: "#!/bin/sh\necho run\n", mode: "100755" },
      link: { content: "src/app.ts", mode: "120000" },
      "crlf.txt": "a\r\nb\r\n",
    },
  });
  pushes = recordPushes(t);
});

afterAll(() => t.cleanup());

describe("create, update, upsert, delete and move", () => {
  test("a commit by the caller: author and committer, message, parent, tree, push event, repository marked pushed", async () => {
    const before = (await head("main"))!;
    pushes.length = 0;
    t.ctx.db.query("UPDATE repositories SET pushed_at = NULL WHERE id = ?").run(repo.id);
    const response = await commit(carol, { message: "Add notes\n\nSome longer explanation.", actions: [create("notes/one.md", "# One\n")] });
    expect(response).toMatchObject({ branch: "main", created: false });
    const { commit: made } = response;
    expect(made).toMatchObject({ subject: "Add notes", body: "Some longer explanation.", parents: [before], shortSha: made.sha.slice(0, 7) });
    expect(made.author).toMatchObject({ name: "Carol", email: "carol@example.com", user: { id: carol.user.id, handle: "carol" } });
    expect(made.committer).toMatchObject({ name: "Carol", email: "carol@example.com", user: { handle: "carol" } });
    expect(Math.abs(Date.parse(made.author.date) - Date.now())).toBeLessThan(60_000);
    expect(await head("main")).toBe(made.sha);
    expect(await text("main", "notes/one.md")).toBe("# One\n");
    expect(Object.keys(await files("main"))).toContain("docs/guide.md");
    expect(pushes).toEqual([{ repoId: repo.id, actorId: carol.user.id, updates: [{ ref: "refs/heads/main", oldSha: before, newSha: made.sha }], source: "api" }]);
    expect(getRepo(t.ctx.db, repo.id)!.pushed_at).not.toBeNull();
    // The new commit is what the other routes show.
    expect((await getJson(t, alice, `${BASE}/commits?limit=1`)).items[0].sha).toBe(made.sha);
    expect((await getJson(t, alice, `${BASE}/commits/${made.sha}`)).diff.files.map((f: any) => [f.path, f.status])).toEqual([["notes/one.md", "added"]]);
  });

  test("create fails when the path exists; update fails when it is missing; nothing is committed", async () => {
    const before = await head("main");
    const exists = await errorOf(await post(carol, { actions: [create("docs/guide.md", "again\n")] }));
    expect(exists).toMatchObject({ status: 409, code: "conflict", details: { path: "docs/guide.md", reason: "exists" } });
    const missing = await errorOf(await post(carol, { actions: [update("docs/nope.md", "x\n")] }));
    expect(missing).toMatchObject({ status: 409, details: { path: "docs/nope.md", reason: "missing" } });
    // One failing action stops the whole commit.
    expect((await errorOf(await post(carol, { actions: [create("fresh.txt", "x\n"), update("also-missing.txt", "y\n")] }))).status).toBe(409);
    expect(await head("main")).toBe(before);
    expect(Object.keys(await files("main"))).not.toContain("fresh.txt");
  });

  test("update changes content and keeps the executable bit unless told otherwise; executable sets and clears it", async () => {
    await commit(carol, { actions: [update("bin/run.sh", "#!/bin/sh\necho changed\n")] });
    expect((await files("main"))["bin/run.sh"]!.mode).toBe("100755");
    expect(await text("main", "bin/run.sh")).toBe("#!/bin/sh\necho changed\n");
    await commit(carol, { actions: [update("bin/run.sh", "#!/bin/sh\necho plain\n", { executable: false })] });
    expect((await files("main"))["bin/run.sh"]!.mode).toBe("100644");
    await commit(carol, { actions: [update("bin/run.sh", "#!/bin/sh\necho exec\n", { executable: true })] });
    expect((await files("main"))["bin/run.sh"]!.mode).toBe("100755");
    await commit(carol, { actions: [create("tools/make.sh", "#!/bin/sh\n", { executable: true }), create("tools/plain.txt", "p\n")] });
    const mode = (await files("main"));
    expect([mode["tools/make.sh"]!.mode, mode["tools/plain.txt"]!.mode]).toEqual(["100755", "100644"]);
  });

  test("upsert creates or updates; it will not turn a directory into a file", async () => {
    await commit(carol, { actions: [upsert("upserted.txt", "first\n")] });
    expect(await text("main", "upserted.txt")).toBe("first\n");
    await commit(carol, { actions: [upsert("upserted.txt", "second\n")] });
    expect(await text("main", "upserted.txt")).toBe("second\n");
    expect(await errorOf(await post(carol, { actions: [upsert("docs", "now a file\n")] }))).toMatchObject({ status: 409, details: { path: "docs", reason: "directory" } });
    expect(await errorOf(await post(carol, { actions: [create("src", "now a file\n")] }))).toMatchObject({ status: 409, details: { reason: "directory" } });
    expect(await errorOf(await post(carol, { actions: [update("src", "now a file\n")] }))).toMatchObject({ status: 409, details: { reason: "directory" } });
  });

  test("delete removes a file; missing paths and directories are refused; empty directories disappear", async () => {
    await commit(carol, { actions: [create("lonely/only.txt", "x\n")] });
    expect(Object.keys(await files("main"))).toContain("lonely/only.txt");
    await commit(carol, { actions: [{ action: "delete", path: "lonely/only.txt" }] });
    expect(Object.keys(await files("main")).some((path) => path.startsWith("lonely"))).toBe(false);
    expect(await errorOf(await post(carol, { actions: [{ action: "delete", path: "nope.txt" }] }))).toMatchObject({ status: 409, details: { reason: "missing" } });
    expect(await errorOf(await post(carol, { actions: [{ action: "delete", path: "docs" }] }))).toMatchObject({ status: 409, details: { reason: "directory" } });
  });

  test("move keeps the content and the mode (also of symlinks) and shows up as a rename", async () => {
    const before = await files("main");
    const response = await commit(carol, { actions: [{ action: "move", path: "scripts/run.sh", previousPath: "bin/run.sh" }, { action: "move", path: "docs/link", previousPath: "link" }] });
    const after = await files("main");
    expect(after["scripts/run.sh"]).toEqual(before["bin/run.sh"]);
    expect(after["docs/link"]).toEqual({ mode: "120000", sha: before.link!.sha });
    expect(after["bin/run.sh"]).toBeUndefined();
    expect(after.link).toBeUndefined();
    const detail = await getJson(t, alice, `${BASE}/commits/${response.commit.sha}`);
    expect(detail.diff.files.map((f: any) => [f.status, f.oldPath, f.path]).sort()).toEqual([["renamed", "bin/run.sh", "scripts/run.sh"], ["renamed", "link", "docs/link"]]);
    expect(await errorOf(await post(carol, { actions: [{ action: "move", path: "x.txt", previousPath: "nope.txt" }] }))).toMatchObject({ status: 409, details: { path: "nope.txt", reason: "missing" } });
    expect(await errorOf(await post(carol, { actions: [{ action: "move", path: "docs/guide.md", previousPath: "src/app.ts" }] }))).toMatchObject({ status: 409, details: { path: "docs/guide.md", reason: "exists" } });
    expect(await errorOf(await post(carol, { actions: [{ action: "move", path: "moved-docs", previousPath: "docs" }] }))).toMatchObject({ status: 409, details: { reason: "directory" } });
  });

  test("several actions make one commit", async () => {
    const before = await head("main");
    const { commit: made } = await commit(carol, {
      message: "Everything at once",
      actions: [create("multi/a.txt", "a\n"), update("src/app.ts", "export const app = 2;\n"), { action: "delete", path: "crlf.txt" }, { action: "move", path: "multi/guide.md", previousPath: "docs/guide.md" }],
    });
    expect(made.parents).toEqual([before!]);
    const after = await files("main");
    expect(after["multi/a.txt"]).toBeDefined();
    expect(after["crlf.txt"]).toBeUndefined();
    expect(after["docs/guide.md"]).toBeUndefined();
    expect(await text("main", "src/app.ts")).toBe("export const app = 2;\n");
    expect((await getJson(t, alice, `${BASE}/commits/${made.sha}`)).diff.stats.files).toBe(4);
    // Put things back for the tests that follow.
    await commit(carol, { actions: [create("crlf.txt", "a\r\nb\r\n"), { action: "move", path: "docs/guide.md", previousPath: "multi/guide.md" }, { action: "delete", path: "multi/a.txt" }] });
  });

  test("a symlink can be replaced by a file; a submodule cannot be touched", async () => {
    await commitFiles(t, repo, { branch: "links", from: "main", message: "link", files: { "ln": { content: "target", mode: "120000" } } });
    await commit(carol, { branch: "links", actions: [update("ln", "now a real file\n")] });
    expect((await files("links")).ln!.mode).toBe("100644");
    const tree = (await gitText(t, repo.id, ["mktree", "--missing"], `160000 commit ${"a".repeat(40)}\tsub\n100644 blob ${(await files("main"))["docs/guide.md"]!.sha}\tg.txt\n`)).trim();
    const sha = (await gitText(t, repo.id, ["commit-tree", tree, "-m", "submodule"])).trim();
    await gitText(t, repo.id, ["update-ref", "refs/heads/subs", sha]);
    expect(await errorOf(await post(carol, { branch: "subs", actions: [upsert("sub", "x\n")] }))).toMatchObject({ status: 409, details: { reason: "submodule" } });
    expect(await errorOf(await post(carol, { branch: "subs", actions: [{ action: "delete", path: "sub" }] }))).toMatchObject({ status: 409, details: { reason: "submodule" } });
    expect(await errorOf(await post(carol, { branch: "subs", actions: [{ action: "move", path: "moved", previousPath: "sub" }] }))).toMatchObject({ status: 409, details: { reason: "submodule" } });
  });

  test("empty commits are refused", async () => {
    const before = await head("main");
    expect(await errorOf(await post(carol, { actions: [update("docs/guide.md", "guide\n")] }))).toMatchObject({ status: 400, code: "invalid_request", details: { reason: "empty" } });
    expect(await errorOf(await post(carol, { actions: [upsert("docs/guide.md", "guide\n"), upsert("src/app.ts", "export const app = 2;\n")] }))).toMatchObject({ status: 400, details: { reason: "empty" } });
    // A new branch with no change over its start point is empty as well, and is not created.
    expect((await errorOf(await post(carol, { branch: "same", actions: [upsert("docs/guide.md", "guide\n")] }))).status).toBe(400);
    expect(await head("same")).toBeNull();
    expect(await head("main")).toBe(before);
  });
});

describe("content", () => {
  test("utf8 is the default; base64 carries binary data exactly; line endings and empty files are kept", async () => {
    const binary = new Uint8Array(70_000).map((_, i) => (i * 13 + 7) & 0xff);
    const { commit: made } = await commit(carol, {
      actions: [
        create("content/text.txt", "héllo wörld ✓ 日本語\n"),
        create("content/binary.bin", b64(binary), { encoding: "base64" }),
        create("content/crlf.txt", "one\r\ntwo\r\n"),
        create("content/empty.txt", ""),
        create("content/spaces.txt", b64("with\nwhitespace").replace(/(.{8})/g, "$1\n  "), { encoding: "base64" }),
        create("content/no-newline.txt", "no newline at the end"),
        create("content/pointer.bin", "version https://git-lfs.github.com/spec/v1\noid sha256:" + "ab".repeat(32) + "\nsize 5\n"),
      ],
    });
    expect(await text(made.sha, "content/text.txt")).toBe("héllo wörld ✓ 日本語\n");
    expect(await blob(made.sha, "content/binary.bin")).toEqual(binary);
    expect(await text(made.sha, "content/crlf.txt")).toBe("one\r\ntwo\r\n");
    expect((await blob(made.sha, "content/empty.txt")).length).toBe(0);
    expect(await text(made.sha, "content/spaces.txt")).toBe("with\nwhitespace");
    expect(await text(made.sha, "content/no-newline.txt")).toBe("no newline at the end");
    // Content is stored as sent: no line-ending conversion, no filters from .gitattributes.
    await commit(carol, { actions: [create(".gitattributes", "* text eol=lf\n*.bin filter=lfs\n")] });
    const attr = await commit(carol, { actions: [create("content/crlf2.txt", "x\r\ny\r\n"), create("content/data2.bin", "plain\n")] });
    expect(await text(attr.commit.sha, "content/crlf2.txt")).toBe("x\r\ny\r\n");
    expect(await text(attr.commit.sha, "content/data2.bin")).toBe("plain\n");
    // The same content through the raw route.
    const raw = await get(t, alice, `${BASE}/raw?path=content/binary.bin&ref=${made.sha}`);
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(binary);
  });

  test("invalid base64 and bad encodings are refused", async () => {
    for (const content of ["not base64!", "abc", "ab=c", "====", "YQ=", "YQ===", "Y Q"]) {
      const error = await errorOf(await post(carol, { actions: [create("bad64.txt", content, { encoding: "base64" })] }));
      expect([content, error.status]).toEqual([content, 400]);
    }
    expect((await errorOf(await post(carol, { actions: [create("x.txt", "x", { encoding: "latin1" })] }))).status).toBe(400);
  });

  test("a message is required; line endings are normalized and a trailing newline added", async () => {
    for (const message of ["", "   ", "\n\n"]) expect([message, (await errorOf(await post(carol, { message, actions: [create("m.txt", "m\n")] }))).status]).toEqual([message, 400]);
    const { commit: made } = await commit(carol, { message: "Subject line\r\n\r\nBody line 1\r\nBody line 2", actions: [create("m.txt", "m\n")] });
    expect(made).toMatchObject({ subject: "Subject line", body: "Body line 1\nBody line 2" });
    expect((await gitText(t, repo.id, ["cat-file", "commit", made.sha])).endsWith("Body line 2\n")).toBe(true);
  });
});

describe("paths", () => {
  test("isDotGit knows the spellings that name git's directory on other file systems", () => {
    for (const name of [".git", ".GIT", ".Git", ".git ", ".git.", ".git...", ".git::$INDEX_ALLOCATION", "git~1", "GIT~1", ".g\u200cit", ".gi\u200et", "\ufeff.git", ".git \u200d"]) expect([name, isDotGit(name)]).toEqual([name, true]);
    for (const name of [".gitignore", ".github", ".gitattributes", ".gitmodules", "git", "gitt", ".gitt", "a.git", ".git-hooks", "git~2", "digit", ".gi t"]) expect([name, isDotGit(name)]).toEqual([name, false]);
  });

  test("paths are validated: no .git segment in any spelling, no traversal, no odd characters", async () => {
    const before = await head("main");
    const bad = [".git/config", ".GIT/hooks/pre-commit", "a/.Git/b", "a/.git", ".git", "x/git~1/y", ".git /config", ".git::$INDEX_ALLOCATION/x", ".g\u200cit/config", "a\\b.txt", "..", "a/../b", "./a", "a//b", "", "/", "a/\u0000b", "trailing/", "tab\tname", "new\nline", "x".repeat(256), `${"d/".repeat(3000)}f`];
    for (const path of bad) {
      const error = await errorOf(await post(carol, { actions: [create(path, "x\n")] }));
      expect([JSON.stringify(path.slice(0, 40)), error.status, error.code]).toEqual([JSON.stringify(path.slice(0, 40)), 400, "invalid_request"]);
    }
    expect((await errorOf(await post(carol, { actions: [{ action: "move", path: "ok.txt", previousPath: ".git/config" }] }))).status).toBe(400);
    expect((await errorOf(await post(carol, { actions: [{ action: "move", path: ".git/config", previousPath: "docs/guide.md" }] }))).status).toBe(400);
    expect((await errorOf(await post(carol, { actions: [{ action: "delete", path: ".git/HEAD" }] }))).status).toBe(400);
    expect(await head("main")).toBe(before);
  });

  test("ordinary dot files and unusual but legitimate names are fine; leading slashes are normalized", async () => {
    const { commit: made } = await commit(carol, {
      actions: [create(".gitignore", "node_modules\n"), create(".github/workflows/ci.yml", "name: ci\n"), create("/leading/slash.txt", "l\n"), create("sp ace/ünï cödé #1 %20.txt", "u\n"), create("a.git/x", "y\n"), create("git/x", "z\n"), create(".gitmodules", "")],
    });
    const all = await files(made.sha);
    for (const path of [".gitignore", ".github/workflows/ci.yml", "leading/slash.txt", "sp ace/ünï cödé #1 %20.txt", "a.git/x", "git/x", ".gitmodules"]) expect([path, path in all]).toEqual([path, true]);
  });

  test("the same path twice, or a file and a directory of the same name, in one commit are refused", async () => {
    for (const actions of [
      [create("dup.txt", "1\n"), update("dup.txt", "2\n")],
      [create("dup.txt", "1\n"), { action: "delete", path: "dup.txt" }],
      [{ action: "move", path: "dup2.txt", previousPath: "docs/guide.md" }, create("dup2.txt", "x\n")],
      [{ action: "move", path: "docs/guide.md", previousPath: "docs/guide.md" }],
      [create("both", "file\n"), create("both/inner.txt", "inner\n")],
    ]) {
      const error = await errorOf(await post(carol, { actions }));
      expect([JSON.stringify(actions).slice(0, 60), error.status]).toEqual([JSON.stringify(actions).slice(0, 60), 400]);
    }
  });

  test("a file in the way of a new directory is not silently replaced", async () => {
    const error = await errorOf(await post(carol, { actions: [create("src/app.ts/inner.txt", "x\n")] }));
    expect(error).toMatchObject({ status: 409, details: { path: "src/app.ts", reason: "blocked" } });
    // (a symbolic link is a file too; it was moved to docs/link above)
    expect(await errorOf(await post(carol, { actions: [create("docs/link/x.txt", "x\n")] }))).toMatchObject({ status: 409, details: { path: "docs/link", reason: "blocked" } });
    expect(await errorOf(await post(carol, { actions: [{ action: "move", path: "src/app.ts/moved.txt", previousPath: "docs/guide.md" }] }))).toMatchObject({ status: 409, details: { reason: "blocked" } });
    expect((await files("main"))["src/app.ts"]!.mode).toBe("100644");
  });
});

describe("request validation", () => {
  test("shape errors are 400", async () => {
    const cases: unknown[] = [
      {},
      { branch: "main", message: "m" },
      { branch: "main", message: "m", actions: [] },
      { branch: "main", message: "m", actions: [{ action: "explode", path: "a" }] },
      { branch: "main", message: "m", actions: [{ action: "create", path: "a" }] },
      { branch: "main", message: "m", actions: [{ action: "create", content: "x" }] },
      { branch: "main", message: "m", actions: [{ action: "move", path: "a" }] },
      { branch: "main", message: "m", actions: "nope" },
      { branch: "", message: "m", actions: [create("a", "x")] },
      { branch: "main", message: 5, actions: [create("a", "x")] },
      { branch: "main", message: "m", actions: [create("a", "x")], expectedHeadSha: "abc" },
      "[]",
      "not json",
    ];
    for (const body of cases) {
      const res = await send(t, carol, `${BASE}/commits`, "POST", body);
      expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 400]);
    }
  });

  test("too many actions; invalid branch names", async () => {
    const before = LIMITS.commitActions;
    LIMITS.commitActions = 2;
    try {
      expect((await errorOf(await post(carol, { actions: [create("a1", "x"), create("a2", "x"), create("a3", "x")] }))).status).toBe(400);
    } finally {
      LIMITS.commitActions = before;
    }
    for (const branch of ["-x", "a..b", "a b", "x.lock", "refs/heads/x", "HEAD", "a~", "/x", "x/", "@"]) {
      const error = await errorOf(await post(carol, { branch, actions: [create("zz.txt", "x\n")] }));
      expect([branch, error.status]).toEqual([branch, 400]);
    }
  });

  test("the request body is limited by MAX_API_BODY_BYTES", async () => {
    const small = await testApp({ MAX_API_BODY_BYTES: String(1024 * 1024) });
    try {
      const owner = small.user({ handle: "owner" });
      await small.repo({ owner, name: "tiny", init: true });
      const big = "x".repeat(1024 * 1024 + 10);
      const res = await owner.request("/api/repos/owner/tiny/commits", { method: "POST", body: JSON.stringify({ branch: "main", message: "big", actions: [create("big.txt", big)] }) });
      expect(await errorOf(res)).toMatchObject({ status: 413, code: "payload_too_large" });
      const ok = await owner.request("/api/repos/owner/tiny/commits", { method: "POST", body: JSON.stringify({ branch: "main", message: "ok", actions: [create("ok.txt", "x".repeat(1000))] }) });
      expect(ok.status).toBe(201);
    } finally {
      await small.cleanup();
    }
  });
});

describe("branches", () => {
  test("a new branch starts from the default branch, a branch, a tag or a (short) SHA; startFrom is ignored for existing branches", async () => {
    const main = (await head("main"))!;
    pushes.length = 0;
    const fromDefault = await commit(carol, { branch: "new/default", actions: [create("nd.txt", "x\n")] });
    expect(fromDefault).toMatchObject({ branch: "new/default", created: true });
    expect(fromDefault.commit.parents).toEqual([main]);
    expect(pushes).toEqual([{ repoId: repo.id, actorId: carol.user.id, updates: [{ ref: "refs/heads/new/default", oldSha: ZERO_SHA, newSha: fromDefault.commit.sha }], source: "api" }]);
    // Start from another branch, a tag and an abbreviated SHA.
    const other = await commitFiles(t, repo, { branch: "other", from: "main", message: "Other", files: { "other.txt": "o\n" } });
    expect((await commit(carol, { branch: "new/branch", startFrom: "other", actions: [create("nb.txt", "x\n")] })).commit.parents).toEqual([other]);
    await gitText(t, repo.id, ["tag", "start-tag", other]);
    expect((await commit(carol, { branch: "new/tag", startFrom: "start-tag", actions: [create("nt.txt", "x\n")] })).commit.parents).toEqual([other]);
    expect((await commit(carol, { branch: "new/sha", startFrom: other.slice(0, 9), actions: [create("ns.txt", "x\n")] })).commit.parents).toEqual([other]);
    expect(Object.keys(await files("new/sha"))).toContain("other.txt");
    // The branch exists: startFrom does not matter and the parent is the branch head.
    const existing = await commit(carol, { branch: "new/default", startFrom: "other", actions: [create("nd2.txt", "x\n")] });
    expect(existing).toMatchObject({ created: false });
    expect(existing.commit.parents).toEqual([fromDefault.commit.sha]);
    expect(Object.keys(await files("new/default"))).not.toContain("other.txt");
  });

  test("unknown start points are 404 and create nothing", async () => {
    expect((await errorOf(await post(carol, { branch: "ghost", startFrom: "no-such-ref", actions: [create("g.txt", "x\n")] }))).status).toBe(404);
    expect((await errorOf(await post(carol, { branch: "ghost", startFrom: "--all", actions: [create("g.txt", "x\n")] }))).status).toBe(404);
    expect(await head("ghost")).toBeNull();
  });

  test("expectedHeadSha: a match commits, a stale value is a 409 with the current head", async () => {
    const current = (await head("main"))!;
    const stale = (await getJson(t, alice, `${BASE}/commits?limit=2`)).items[1].sha;
    const conflict = await errorOf(await post(carol, { expectedHeadSha: stale, actions: [create("eh.txt", "x\n")] }));
    expect(conflict).toMatchObject({ status: 409, code: "conflict", details: { head: current } });
    expect(await head("main")).toBe(current);
    const ok = await commit(carol, { expectedHeadSha: current.toUpperCase(), actions: [create("eh.txt", "x\n")] });
    expect(ok.commit.parents).toEqual([current]);
    // A branch that does not exist cannot be expected to be at a commit.
    expect((await errorOf(await post(carol, { branch: "not-yet", expectedHeadSha: current, actions: [create("eh2.txt", "x\n")] }))).status).toBe(409);
    expect(await head("not-yet")).toBeNull();
  });

  test("concurrent commits to one branch: exactly one wins, the others get 409 and nothing is lost", async () => {
    const before = (await head("main"))!;
    pushes.length = 0;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => post(carol, { message: `Racer ${i}`, expectedHeadSha: before, actions: [create(`race/${i}.txt`, `${i}\n`)] })));
    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409]);
    const winner = ((await results.find((res) => res.status === 201)!.json()) as CommitFilesResponse).commit;
    expect(await head("main")).toBe(winner.sha);
    expect(winner.parents).toEqual([before]);
    expect(Object.keys(await files("main")).filter((path) => path.startsWith("race/"))).toHaveLength(1);
    for (const res of results.filter((r) => r.status === 409)) expect(((await res.json()) as any).error.code).toBe("conflict");
    expect(pushes).toHaveLength(1);
    // Without expectedHeadSha the compare-and-swap still protects the ref: commits never overwrite each other.
    const unconditional = await Promise.all(Array.from({ length: 6 }, (_, i) => post(carol, { message: `Free ${i}`, actions: [create(`free/${i}.txt`, `${i}\n`)] })));
    const ok = unconditional.filter((res) => res.status === 201).length;
    expect(ok).toBeGreaterThanOrEqual(1);
    expect(unconditional.every((res) => res.status === 201 || res.status === 409)).toBe(true);
    expect(Object.keys(await files("main")).filter((path) => path.startsWith("free/"))).toHaveLength(ok);
    const log = (await getJson(t, alice, `${BASE}/commits?limit=100`)).items;
    expect(log.filter((c: any) => c.subject.startsWith("Free"))).toHaveLength(ok);
  });
});

describe("rules: branch protection, roles, archived repositories", () => {
  beforeAll(() => {
    const insert = t.ctx.db.query(
      `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'write', 0, 0, 0, 1, ?, ?)`,
    );
    insert.run(crypto.randomUUID(), repo.id, "locked", "nobody", now(), now());
    insert.run(crypto.randomUUID(), repo.id, "release/*", "maintain", now(), now());
  });

  test("protected branches follow refUpdateProblem, as a push does: 412 and nothing is written", async () => {
    await commitFiles(t, repo, { branch: "locked", from: "main", message: "locked", files: { "l.txt": "l\n" } });
    const lockedHead = await head("locked");
    expect(await errorOf(await post(alice, { branch: "locked", actions: [create("x.txt", "x\n")] }))).toMatchObject({ status: 412, code: "precondition_failed", message: expect.stringContaining("merged through a merge or pull request") });
    expect(await head("locked")).toBe(lockedHead);
    // release/*: pushing needs maintain, for existing and for new branches.
    await commitFiles(t, repo, { branch: "release/1", from: "main", message: "release", files: { "r.txt": "r\n" } });
    const denied = await errorOf(await post(carol, { branch: "release/1", actions: [create("x.txt", "x\n")] }));
    expect(denied).toMatchObject({ status: 412, message: expect.stringContaining("maintain") });
    expect((await errorOf(await post(carol, { branch: "release/2", actions: [create("x.txt", "x\n")] }))).status).toBe(412);
    expect(await head("release/2")).toBeNull();
    expect((await post(dave, { branch: "release/1", actions: [create("x.txt", "x\n")] })).status).toBe(201);
    expect((await post(dave, { branch: "release/2", actions: [create("x.txt", "x\n")] })).status).toBe(201);
  });

  test("roles: read-only members, strangers, anonymous callers, tokens without write", async () => {
    const before = await head("main");
    expect((await errorOf(await post(bob, { actions: [create("by-bob.txt", "x\n")] }))).status).toBe(403);
    expect((await errorOf(await post(eve, { actions: [create("by-eve.txt", "x\n")] }))).status).toBe(404);
    expect((await errorOf(await post(null, { actions: [create("anon.txt", "x\n")] }))).status).toBe(404);
    expect((await errorOf(await post(null, { actions: [create("anon.txt", "x\n")] }, "/api/repos/alice/open"))).status).toBe(401);
    expect((await errorOf(await post(bob, { actions: [create("by-bob.txt", "x\n")] }, "/api/repos/alice/open"))).status).toBe(403);
    const readToken = t.user({ handle: "readtok", scopes: ["read"] });
    t.collaborator(repo, readToken, "write");
    expect(await errorOf(await post(readToken, { actions: [create("tok.txt", "x\n")] }))).toMatchObject({ status: 403, message: expect.stringContaining("write scope") });
    // Public repositories still need write access to commit.
    expect((await errorOf(await post(eve, { actions: [create("x.txt", "x\n")] }, "/api/repos/alice/open"))).status).toBe(403);
    expect(await head("main")).toBe(before);
    // The owner and instance administrators may.
    expect((await post(alice, { actions: [create("by-alice.txt", "x\n")] })).status).toBe(201);
    const root = t.user({ handle: "rootadm", role: "admin" });
    expect((await post(root, { actions: [create("by-root.txt", "x\n")] })).status).toBe(201);
  });

  test("archived repositories are read-only", async () => {
    const frozen = await t.repo({ owner: alice, name: "frozen", init: true });
    t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), frozen.id);
    const before = await head("main", frozen);
    expect(await errorOf(await post(alice, { actions: [create("x.txt", "x\n")] }, "/api/repos/alice/frozen"))).toMatchObject({ status: 403, message: expect.stringContaining("archived") });
    expect(await head("main", frozen)).toBe(before);
  });
});

describe("identity", () => {
  test("accounts without an email commit as <handle>@users.noreply.<host>; names are made safe for git", async () => {
    const quiet = t.user({ handle: "quietone", name: "<Quiet> One." });
    t.ctx.db.query("UPDATE users SET email = NULL WHERE id = ?").run(quiet.user.id);
    t.collaborator(repo, quiet, "write");
    const { commit: made } = await commit(quiet, { actions: [create("quiet.txt", "q\n")] });
    expect(made.author).toMatchObject({ name: "Quiet One", email: "quietone@users.noreply.127.0.0.1" });
    expect(made.committer).toMatchObject({ name: "Quiet One", email: "quietone@users.noreply.127.0.0.1" });
    const odd = t.user({ handle: "oddname", name: "<>", email: "odd@example.com" });
    t.collaborator(repo, odd, "write");
    expect((await commit(odd, { actions: [create("odd.txt", "o\n")] })).commit.author).toMatchObject({ name: "oddname", email: "odd@example.com" });
  });

  test("the author cannot be chosen by the caller", async () => {
    const res = await post(carol, { actions: [create("spoof.txt", "s\n")], author: { name: "Linus", email: "torvalds@example.org" }, committer: { name: "Linus", email: "torvalds@example.org" } } as never);
    expect(res.status).toBe(201);
    const made = ((await res.json()) as CommitFilesResponse).commit;
    expect(made.author.email).toBe("carol@example.com");
    expect(made.committer.email).toBe("carol@example.com");
  });
});

describe("empty repositories", () => {
  test("the first commit makes a root commit; the repository is no longer empty", async () => {
    const empty = await t.repo({ owner: alice, name: "fresh" });
    expect(empty.is_empty).toBe(1);
    pushes.length = 0;
    const response = await commit(alice, { actions: [create("README.md", "# fresh\n"), create("src/index.ts", "export {};\n")] }, "/api/repos/alice/fresh");
    expect(response).toMatchObject({ branch: "main", created: true });
    expect(response.commit.parents).toEqual([]);
    expect(getRepo(t.ctx.db, empty.id)).toMatchObject({ is_empty: 0, default_branch: "main" });
    expect(pushes[0]!.updates).toEqual([{ ref: "refs/heads/main", oldSha: ZERO_SHA, newSha: response.commit.sha }]);
    expect((await getJson(t, alice, "/api/repos/alice/fresh/tree")).entries.map((e: any) => e.name)).toEqual(["src", "README.md"]);
    // The next commit has a parent.
    expect((await commit(alice, { actions: [create("more.txt", "m\n")] }, "/api/repos/alice/fresh")).commit.parents).toEqual([response.commit.sha]);
  });

  test("updates and deletes in an empty repository have nothing to act on; startFrom has nothing to start from", async () => {
    const empty = await t.repo({ owner: alice, name: "fresh2" });
    expect((await errorOf(await post(alice, { actions: [update("a.txt", "x\n")] }, "/api/repos/alice/fresh2"))).status).toBe(409);
    expect((await errorOf(await post(alice, { actions: [{ action: "delete", path: "a.txt" }] }, "/api/repos/alice/fresh2"))).status).toBe(409);
    const error = await errorOf(await post(alice, { startFrom: "main", actions: [create("a.txt", "x\n")] }, "/api/repos/alice/fresh2"));
    expect(error).toMatchObject({ status: 404, message: expect.stringContaining("empty") });
    expect(getRepo(t.ctx.db, empty.id)!.is_empty).toBe(1);
  });

  test("when the first branch is not the default branch it becomes the default branch, as with a first push", async () => {
    const empty = await t.repo({ owner: alice, name: "fresh3" });
    await commit(alice, { branch: "trunk-dev", actions: [create("a.txt", "x\n")] }, "/api/repos/alice/fresh3");
    expect(getRepo(t.ctx.db, empty.id)!.default_branch).toBe("trunk-dev");
    expect((await gitText(t, empty.id, ["symbolic-ref", "HEAD"])).trim()).toBe("refs/heads/trunk-dev");
    expect((await getJson(t, alice, "/api/repos/alice/fresh3/tree")).ref).toMatchObject({ name: "trunk-dev" });
    // With the new default branch in place, a new branch starts from it.
    const first = (await head("trunk-dev", empty))!;
    const next = await commit(alice, { branch: "feature", actions: [create("b.txt", "x\n")] }, "/api/repos/alice/fresh3");
    expect(next).toMatchObject({ created: true });
    expect(next.commit.parents).toEqual([first]);
  });

  test("a repository whose default branch does not exist asks for a start point", async () => {
    const odd = await t.repo({ owner: alice, name: "fresh4" });
    await commitFiles(t, odd, { branch: "dev", message: "dev", files: { "a.txt": "a\n" } });
    expect(getRepo(t.ctx.db, odd.id)!.default_branch).toBe("main");
    const error = await errorOf(await post(alice, { branch: "feature", actions: [create("b.txt", "x\n")] }, "/api/repos/alice/fresh4"));
    expect(error).toMatchObject({ status: 404, message: expect.stringContaining("default branch") });
    expect((await post(alice, { branch: "feature", startFrom: "dev", actions: [create("b.txt", "x\n")] }, "/api/repos/alice/fresh4")).status).toBe(201);
  });

  test("simultaneous first commits to a new branch: one creates it", async () => {
    await t.repo({ owner: alice, name: "fresh5" });
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => post(alice, { message: `First ${i}`, actions: [create(`f${i}.txt`, "x\n")] }, "/api/repos/alice/fresh5")));
    expect(results.map((res) => res.status).sort()).toEqual([201, 409, 409, 409]);
  });
});
