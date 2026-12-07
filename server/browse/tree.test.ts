import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { RepoRow } from "../repos-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { LIMITS } from "./limits";
import { commitFiles, errorOf, get, getJson, gitText, minutesAfter } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, eve: TestUser;
let repo: RepoRow, pub: RepoRow, empty: RepoRow;
let c1: string, c2: string, c3: string, c4: string;

const BASE = "/api/repos/alice/files";
const bytes = (...values: number[]) => new Uint8Array(values);
const alicePerson = (minutes: number) => ({ name: "Alice", email: "alice@example.com", date: minutesAfter(minutes) });
const q = (params: Record<string, string>) => new URLSearchParams(params).toString();

const CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
const LFS = `version https://git-lfs.github.com/spec/v1\noid sha256:${"ab".repeat(32)}\nsize 123456\n`;
const BIG = "line of text\n".repeat(100_000); // 1.3 MB: over the 1 MiB text limit

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  bob = t.user({ name: "Bob", handle: "bob" });
  eve = t.user({ name: "Eve", handle: "eve" });
  repo = await t.repo({ owner: alice, name: "files", visibility: "private", init: true });
  t.collaborator(repo, bob, "read");
  pub = await t.repo({ owner: alice, name: "pubfiles", visibility: "public", init: true });
  empty = await t.repo({ owner: alice, name: "empty", visibility: "public" });
  c1 = (await getJson(t, alice, `${BASE}/commits`)).items[0].sha;
  c2 = await commitFiles(t, repo, {
    branch: "main",
    message: "Add sources",
    author: alicePerson(0),
    files: {
      "src/app.ts": "export const app = 1;\n",
      "src/lib/util.ts": "export const util = 2;\n",
      "docs/README.md": "# Docs\n",
      "docs/README.txt": "docs text\n",
      "docs/guide.md": "guide\n",
      "LICENSE": "MIT\n",
      "run.sh": { content: "#!/bin/sh\necho hi\n", mode: "100755" },
      link: { content: "src/app.ts", mode: "120000" },
      "page.html": "<h1>hi</h1><script>alert(1)</script>\n",
      "logo.svg": `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
      "data.xml": "<a/>",
      "script.js": "alert(1)\n",
      "style.css": "body{}\n",
      "pic.png": bytes(137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82),
      "doc.pdf": "%PDF-1.4\n% hello\n",
      "clip.mp4": bytes(0, 0, 0, 24, 102, 116, 121, 112),
      "song.mp3": bytes(73, 68, 51, 3, 0, 0),
      "blob.bin": bytes(0, 1, 2, 3, 255),
      "unknown.xyz": "plain words\n",
      "crlf.txt": "a\r\nb\r\n",
      "sp ace/ünï cödé.txt": "unicode\n",
      "lfs.bin": LFS,
      "latin1.txt": bytes(0xe9, 0x74, 0xe9),
      "big.txt": BIG,
      "empty.txt": "",
      "Makefile": "all:\n\techo\n",
    },
  });
  c3 = await commitFiles(t, repo, { branch: "main", message: "Change app", author: alicePerson(10), files: { "src/app.ts": "export const app = 2;\n" } });
  c4 = await commitFiles(t, repo, { branch: "main", message: "Change guide, add top", author: alicePerson(20), files: { "docs/guide.md": "guide v2\n", "top.txt": "top\n" } });
  await commitFiles(t, pub, { branch: "main", message: "Public files", files: { "hello.txt": "hello public\n", "page.html": "<b>x</b>" } });
  await gitText(t, repo.id, ["tag", "v1", c2]);
});

afterAll(() => t.cleanup());

describe("tree", () => {
  test("lists a directory: directories first, then files by name, with modes, sizes and SHAs", async () => {
    const body = await getJson(t, alice, `${BASE}/tree`);
    expect(body.ref).toEqual({ spec: "main", kind: "branch", name: "main", sha: c4 });
    expect(body.path).toBe("");
    const names = body.entries.map((e: any) => e.name);
    const dirs = body.entries.filter((e: any) => e.type === "tree").map((e: any) => e.name);
    expect(dirs).toEqual(["docs", "sp ace", "src"]);
    expect(names.slice(0, 3)).toEqual(dirs);
    const files = names.slice(3);
    expect(files).toEqual([...files].sort());
    const entry = (name: string) => body.entries.find((e: any) => e.name === name);
    expect(entry("LICENSE")).toMatchObject({ path: "LICENSE", type: "blob", mode: "100644", size: 4, sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(entry("run.sh")).toMatchObject({ type: "blob", mode: "100755", size: 18 });
    expect(entry("link")).toMatchObject({ type: "symlink", mode: "120000", size: 10 });
    expect(entry("docs")).toMatchObject({ path: "docs", type: "tree", mode: "040000", size: null });
    expect(entry("empty.txt")).toMatchObject({ type: "blob", size: 0 });
    expect(body.readme).toEqual({ path: "README.md", name: "README.md" });
    expect(body.truncated).toBeUndefined();
  });

  test("subdirectories, paths with spaces and unicode, slashes around the path", async () => {
    const src = await getJson(t, alice, `${BASE}/tree?path=src`);
    expect(src.entries.map((e: any) => [e.path, e.type])).toEqual([["src/lib", "tree"], ["src/app.ts", "blob"]]);
    expect(src.readme).toBeNull();
    expect((await getJson(t, alice, `${BASE}/tree?path=${encodeURIComponent("/src/lib/")}`)).entries.map((e: any) => e.path)).toEqual(["src/lib/util.ts"]);
    expect((await getJson(t, alice, `${BASE}/tree?path=${encodeURIComponent("sp ace")}`)).entries.map((e: any) => e.path)).toEqual(["sp ace/ünï cödé.txt"]);
  });

  test("README lookup: the preferred name wins, any letter case, subdirectories have their own", async () => {
    expect((await getJson(t, alice, `${BASE}/tree?path=docs`)).readme).toEqual({ path: "docs/README.md", name: "README.md" });
    const other = await commitFiles(t, repo, { branch: "readmes", from: c1, message: "readmes", files: { "readme.TXT": "t\n", "Readme": "r\n", "README.rst": "rst\n" } });
    expect((await getJson(t, alice, `${BASE}/tree?ref=readmes`)).readme).toMatchObject({ name: "README.md" });
    await commitFiles(t, repo, { branch: "readmes", message: "no md", files: { "README.md": null } });
    expect((await getJson(t, alice, `${BASE}/tree?ref=readmes`)).readme).toMatchObject({ name: "README.rst" });
    await commitFiles(t, repo, { branch: "readmes", message: "no rst", files: { "README.rst": null } });
    expect((await getJson(t, alice, `${BASE}/tree?ref=readmes`)).readme).toMatchObject({ name: "readme.TXT" });
    await commitFiles(t, repo, { branch: "readmes", message: "no txt", files: { "readme.TXT": null } });
    expect((await getJson(t, alice, `${BASE}/tree?ref=readmes`)).readme).toMatchObject({ name: "Readme" });
    expect(other).toMatch(/^[0-9a-f]{40}$/);
  });

  test("refs: branch, tag, full ref, SHA and abbreviated SHA; the default is the default branch", async () => {
    expect((await getJson(t, alice, `${BASE}/tree?ref=v1`)).ref).toEqual({ spec: "v1", kind: "tag", name: "v1", sha: c2 });
    expect((await getJson(t, alice, `${BASE}/tree?ref=${c2.slice(0, 9)}&path=src`)).ref).toMatchObject({ kind: "commit", sha: c2 });
    expect((await getJson(t, alice, `${BASE}/tree?ref=refs/heads/main`)).ref).toMatchObject({ kind: "branch", name: "main", sha: c4 });
    expect((await getJson(t, alice, `${BASE}/tree?ref=HEAD`)).ref).toEqual({ spec: "HEAD", kind: "branch", name: "main", sha: c4 });
    expect((await getJson(t, alice, `${BASE}/tree?ref=`)).ref).toEqual({ spec: "main", kind: "branch", name: "main", sha: c4 });
    // At the older commit the old files are there, the newer ones are not.
    const old = await getJson(t, alice, `${BASE}/tree?ref=v1`);
    expect(old.entries.map((e: any) => e.name)).not.toContain("top.txt");
  });

  test("errors: unknown refs, paths that are not directories, missing paths, invalid paths and refs", async () => {
    expect(await errorOf(await get(t, alice, `${BASE}/tree?ref=nope`))).toMatchObject({ status: 404, message: "Ref not found" });
    expect(await errorOf(await get(t, alice, `${BASE}/tree?path=LICENSE`))).toMatchObject({ status: 404, message: expect.stringContaining("not a directory") });
    expect(await errorOf(await get(t, alice, `${BASE}/tree?path=nodir`))).toMatchObject({ status: 404, message: expect.stringContaining("does not exist") });
    for (const path of ["a/../b", "./a", "a//b", "a\u0000b"]) expect([path, (await errorOf(await get(t, alice, `${BASE}/tree?${q({ path })}`))).status]).toEqual([path, 400]);
    for (const ref of ["--help", "-x", "a b", "main^{tree}", "../x", "refs/heads/../x"]) {
      const error = await errorOf(await get(t, alice, `${BASE}/tree?${q({ ref })}`));
      expect([ref, error.status]).toEqual([ref, 404]);
    }
  });

  test("empty repositories: 404 with details.empty so the web app can show push instructions", async () => {
    for (const path of ["tree", "tree-commits", "readme", "blob?path=a.txt", "raw?path=a.txt", "commits", "blame?path=a", "archive"]) {
      const error = await errorOf(await get(t, alice, `/api/repos/alice/empty/${path}`));
      expect([path, error.status, error.details]).toEqual([path, 404, { empty: true }]);
    }
    expect((await errorOf(await get(t, alice, "/api/repos/alice/empty/tree?ref=main"))).details).toEqual({ empty: true });
    expect(empty.is_empty).toBe(1);
  });

  test("access: read collaborators and anonymous callers on public repositories read; others get 404", async () => {
    expect((await get(t, bob, `${BASE}/tree`)).status).toBe(200);
    expect((await errorOf(await get(t, eve, `${BASE}/tree`))).message).toBe("Repository not found");
    expect((await errorOf(await get(t, null, `${BASE}/tree`))).status).toBe(404);
    expect((await get(t, null, "/api/repos/alice/pubfiles/tree")).status).toBe(200);
    expect((await get(t, eve, "/api/repos/alice/pubfiles/tree")).status).toBe(200);
  });

  test("very large directories are cut at the limit", async () => {
    const before = LIMITS.treeEntries;
    LIMITS.treeEntries = 3;
    try {
      const body = await getJson(t, alice, `${BASE}/tree`);
      expect(body.entries.length).toBe(3);
      expect(body.truncated).toBe(true);
    } finally {
      LIMITS.treeEntries = before;
    }
  });
});

describe("tree-commits", () => {
  test("the latest commit per entry, with authors linked to accounts", async () => {
    const body = await getJson(t, alice, `${BASE}/tree-commits`);
    const bySha = (path: string) => body.entries.find((e: any) => e.path === path)?.commit;
    expect(bySha("src").sha).toBe(c3);
    expect(bySha("docs").sha).toBe(c4);
    expect(bySha("top.txt").sha).toBe(c4);
    expect(bySha("LICENSE").sha).toBe(c2);
    expect(bySha("README.md").sha).toBe(c1);
    expect(bySha("src")).toMatchObject({ subject: "Change app", author: { name: "Alice", user: { handle: "alice" } } });
    expect(body.entries.length).toBe((await getJson(t, alice, `${BASE}/tree`)).entries.length);
  });

  test("a subdirectory, an older ref", async () => {
    const src = await getJson(t, alice, `${BASE}/tree-commits?path=src`);
    expect(Object.fromEntries(src.entries.map((e: any) => [e.path, e.commit.sha]))).toEqual({ "src/app.ts": c3, "src/lib": c2 });
    const old = await getJson(t, alice, `${BASE}/tree-commits?ref=v1&path=src`);
    expect(Object.fromEntries(old.entries.map((e: any) => [e.path, e.commit.sha]))).toEqual({ "src/app.ts": c2, "src/lib": c2 });
  });

  test("entries whose last change is out of reach are left out; the budget bounds the walk", async () => {
    const before = LIMITS.treeCommitsScan;
    LIMITS.treeCommitsScan = 1;
    try {
      const body = await getJson(t, alice, `${BASE}/tree-commits`);
      expect(body.entries.map((e: any) => e.path).sort()).toEqual(["docs", "top.txt"]);
    } finally {
      LIMITS.treeCommitsScan = before;
    }
  });

  test("the commit that merged a branch is not blamed for the branch's changes", async () => {
    const side = await commitFiles(t, repo, { branch: "side", from: c4, message: "Side change", author: alicePerson(30), files: { "LICENSE": "BSD\n" } });
    const main = await commitFiles(t, repo, { branch: "mainline", from: c4, message: "Mainline change", author: alicePerson(31), files: { "top.txt": "top 2\n" } });
    const tree = (await gitText(t, repo.id, ["merge-tree", "--write-tree", main, side])).trim().split("\n")[0]!;
    const merge = (await gitText(t, repo.id, ["commit-tree", tree, "-p", main, "-p", side, "-m", "Merge side"])).trim();
    await gitText(t, repo.id, ["update-ref", "refs/heads/merged", merge]);
    const body = await getJson(t, alice, `${BASE}/tree-commits?ref=merged`);
    const sha = (path: string) => body.entries.find((e: any) => e.path === path)?.commit.sha;
    expect(sha("LICENSE")).toBe(side);
    expect(sha("top.txt")).toBe(main);
    expect(sha("src")).toBe(c3);
  });

  test("errors: not a directory, unknown ref", async () => {
    expect((await errorOf(await get(t, alice, `${BASE}/tree-commits?path=LICENSE`))).status).toBe(404);
    expect((await errorOf(await get(t, alice, `${BASE}/tree-commits?ref=nope`))).status).toBe(404);
    expect((await errorOf(await get(t, eve, `${BASE}/tree-commits`))).status).toBe(404);
  });
});

describe("blob", () => {
  const blob = (path: string, extra = "") => getJson(t, alice, `${BASE}/blob?${q({ path })}${extra}`);

  test("text files: content, size, SHA and mode", async () => {
    const body = await blob("src/app.ts");
    expect(body).toMatchObject({ path: "src/app.ts", mode: "100644", size: 22, binary: false, content: "export const app = 2;\n", truncated: false, lfs: null, symlinkTarget: null });
    expect(body.sha).toBe((await gitText(t, repo.id, ["rev-parse", `${c4}:src/app.ts`])).trim());
    expect(body.ref).toMatchObject({ kind: "branch", name: "main", sha: c4 });
    expect(await blob("run.sh")).toMatchObject({ mode: "100755", content: "#!/bin/sh\necho hi\n" });
    expect(await blob("empty.txt")).toMatchObject({ size: 0, binary: false, content: "", truncated: false });
    expect(await blob("crlf.txt")).toMatchObject({ content: "a\r\nb\r\n" });
    expect(await blob("sp ace/ünï cödé.txt")).toMatchObject({ content: "unicode\n" });
  });

  test("at another ref", async () => {
    expect((await blob("src/app.ts", "&ref=v1")).content).toBe("export const app = 1;\n");
    expect((await blob("src/app.ts", `&ref=${c2.slice(0, 7)}`)).content).toBe("export const app = 1;\n");
  });

  test("binary files and files that are not valid UTF-8 have no content", async () => {
    expect(await blob("blob.bin")).toMatchObject({ binary: true, content: null, size: 5, truncated: false });
    expect(await blob("pic.png")).toMatchObject({ binary: true, content: null });
    expect(await blob("latin1.txt")).toMatchObject({ binary: true, content: null, size: 3 });
  });

  test("files over the size limit are reported as truncated without content", async () => {
    const body = await blob("big.txt");
    expect(body).toMatchObject({ size: BIG.length, binary: false, content: null, truncated: true });
    expect(LIMITS.blobTextBytes).toBe(1024 * 1024);
    // A binary file over the limit is still recognized as binary.
    const big = await commitFiles(t, repo, { branch: "bigbin", from: c1, message: "big binary", files: { "big.dat": new Uint8Array(1_100_000) } });
    expect(await getJson(t, alice, `${BASE}/blob?path=big.dat&ref=${big}`)).toMatchObject({ binary: true, content: null, truncated: true, size: 1_100_000 });
  });

  test("Git LFS pointers", async () => {
    expect(await blob("lfs.bin")).toMatchObject({ binary: false, content: LFS, lfs: { oid: "ab".repeat(32), size: 123456 } });
  });

  test("symlinks give their target", async () => {
    expect(await blob("link")).toMatchObject({ mode: "120000", symlinkTarget: "src/app.ts", content: "src/app.ts", size: 10 });
  });

  test("directories, submodules, missing files and invalid paths", async () => {
    expect(await errorOf(await get(t, alice, `${BASE}/blob?path=src`))).toMatchObject({ status: 404, message: expect.stringContaining("directory") });
    expect((await errorOf(await get(t, alice, `${BASE}/blob?path=nope.txt`))).status).toBe(404);
    expect((await errorOf(await get(t, alice, `${BASE}/blob`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/blob?path=../x`))).status).toBe(400);
    expect((await errorOf(await get(t, alice, `${BASE}/blob?path=LICENSE&ref=zzz`))).status).toBe(404);
    // A submodule entry (gitlink) is neither a file nor a directory.
    const tree = (await gitText(t, repo.id, ["mktree", "--missing"], `160000 commit ${c1}\tsub\n`)).trim();
    const commit = (await gitText(t, repo.id, ["commit-tree", tree, "-m", "submodule"])).trim();
    await gitText(t, repo.id, ["update-ref", "refs/heads/submodule", commit]);
    expect(await errorOf(await get(t, alice, `${BASE}/blob?path=sub&ref=submodule`))).toMatchObject({ status: 404, message: expect.stringContaining("submodule") });
    expect((await getJson(t, alice, `${BASE}/tree?ref=submodule`)).entries[0]).toMatchObject({ name: "sub", type: "submodule", mode: "160000" });
  });

  test("readme: of the root or of a directory; 404 without one", async () => {
    expect(await getJson(t, alice, `${BASE}/readme`)).toMatchObject({ path: "README.md", content: expect.stringContaining("# files") });
    expect(await getJson(t, alice, `${BASE}/readme?path=docs`)).toMatchObject({ path: "docs/README.md", content: "# Docs\n" });
    expect(await errorOf(await get(t, alice, `${BASE}/readme?path=src`))).toMatchObject({ status: 404 });
    expect((await errorOf(await get(t, alice, `${BASE}/readme?path=LICENSE`))).status).toBe(404);
    expect((await getJson(t, alice, `${BASE}/readme?ref=v1`)).ref.name).toBe("v1");
  });

  test("access", async () => {
    expect((await get(t, bob, `${BASE}/blob?path=LICENSE`)).status).toBe(200);
    expect((await errorOf(await get(t, eve, `${BASE}/blob?path=LICENSE`))).status).toBe(404);
    expect((await errorOf(await get(t, null, `${BASE}/blob?path=LICENSE`))).status).toBe(404);
    expect(await (await get(t, null, "/api/repos/alice/pubfiles/blob?path=hello.txt")).json()).toMatchObject({ content: "hello public\n" });
  });
});

describe("raw", () => {
  const raw = (path: string, extra = "", init: RequestInit = {}, user: TestUser | null = alice) => get(t, user, `${BASE}/raw?${q({ path })}${extra}`, init);

  test("plain text is inline text/plain with the hardening headers, an ETag of the blob SHA and a length", async () => {
    const res = await raw("src/app.ts");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("export const app = 2;\n");
    const sha = (await gitText(t, repo.id, ["rev-parse", `${c4}:src/app.ts`])).trim();
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe(`inline; filename="app.ts"; filename*=UTF-8''app.ts`);
    expect(res.headers.get("Content-Security-Policy")).toBe(CSP);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("ETag")).toBe(`"${sha}"`);
    expect(res.headers.get("Content-Length")).toBe("22");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    for (const [path, body] of [["LICENSE", "MIT\n"], ["Makefile", "all:\n\techo\n"], ["crlf.txt", "a\r\nb\r\n"], ["empty.txt", ""]] as const) {
      const other = await raw(path);
      expect([path, other.status, other.headers.get("Content-Type")]).toEqual([path, 200, "text/plain; charset=utf-8"]);
      expect(await other.text()).toBe(body);
    }
  });

  test("HTML, SVG, XML, scripts and styles are shown as text/plain, never rendered", async () => {
    for (const [path, body] of [["page.html", "<h1>hi</h1><script>alert(1)</script>\n"], ["logo.svg", `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`], ["data.xml", "<a/>"], ["script.js", "alert(1)\n"], ["style.css", "body{}\n"]] as const) {
      const res = await raw(path);
      expect([path, res.headers.get("Content-Type"), res.headers.get("Content-Disposition")?.split(";")[0]]).toEqual([path, "text/plain; charset=utf-8", "inline"]);
      expect(res.headers.get("Content-Security-Policy")).toBe(CSP);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await res.text()).toBe(body);
    }
  });

  test("images (not SVG), audio, video and PDF are inline with their own types; PDFs are not sandboxed", async () => {
    for (const [path, type] of [["pic.png", "image/png"], ["clip.mp4", "video/mp4"], ["song.mp3", "audio/mpeg"], ["doc.pdf", "application/pdf"]] as const) {
      const res = await raw(path);
      expect([path, res.headers.get("Content-Type"), res.headers.get("Content-Disposition")?.split(";")[0]]).toEqual([path, type, "inline"]);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const csp = res.headers.get("Content-Security-Policy")!;
      expect([path, csp.includes("sandbox")]).toEqual([path, path !== "doc.pdf"]);
      expect(csp).toContain("default-src 'none'");
      await res.arrayBuffer();
    }
    const png = await raw("pic.png");
    expect(new Uint8Array(await png.arrayBuffer())).toEqual(bytes(137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82));
  });

  test("everything else is an attachment", async () => {
    for (const path of ["blob.bin", "unknown.xyz", "lfs.bin"]) {
      const res = await raw(path);
      expect([path, res.headers.get("Content-Disposition")?.split(";")[0], res.headers.get("Content-Type")]).toEqual([path, "attachment", "application/octet-stream"]);
      expect(res.headers.get("Content-Security-Policy")).toBe(CSP);
      await res.arrayBuffer();
    }
    expect(new Uint8Array(await (await raw("blob.bin")).arrayBuffer())).toEqual(bytes(0, 1, 2, 3, 255));
  });

  test("download=1 forces an attachment, with a harmless type", async () => {
    for (const [path, type] of [["src/app.ts", "text/plain; charset=utf-8"], ["pic.png", "image/png"], ["page.html", "application/octet-stream"], ["logo.svg", "application/octet-stream"], ["doc.pdf", "application/pdf"]] as const) {
      const res = await raw(path, "&download=1");
      expect([path, res.headers.get("Content-Disposition")?.split(";")[0], res.headers.get("Content-Type")]).toEqual([path, "attachment", type]);
      expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
      await res.arrayBuffer();
    }
    expect((await raw("src/app.ts", "&download=true")).headers.get("Content-Disposition")).toStartWith("attachment");
    expect((await raw("src/app.ts", "&download=0")).headers.get("Content-Disposition")).toStartWith("inline");
  });

  test("file names with spaces and unicode are encoded in Content-Disposition", async () => {
    const res = await raw("sp ace/ünï cödé.txt");
    expect(res.headers.get("Content-Disposition")).toBe(`inline; filename="_n_ c_d_.txt"; filename*=UTF-8''%C3%BCn%C3%AF%20c%C3%B6d%C3%A9.txt`);
    expect(await res.text()).toBe("unicode\n");
  });

  test("ETag and If-None-Match: 304 for matches (also weak, listed, *), 200 for others; access control comes first", async () => {
    const first = await raw("LICENSE");
    const etag = first.headers.get("ETag")!;
    await first.arrayBuffer();
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await raw("LICENSE", "", { headers: { "If-None-Match": header } });
      expect([header, res.status]).toEqual([header, 304]);
      expect(await res.text()).toBe("");
      expect(res.headers.get("ETag")).toBe(etag);
      expect(res.headers.get("Content-Security-Policy")).toBe(CSP);
    }
    expect((await raw("LICENSE", "", { headers: { "If-None-Match": `"nope"` } })).status).toBe(200);
    expect((await errorOf(await raw("LICENSE", "", { headers: { "If-None-Match": etag } }, eve))).status).toBe(404);
    expect((await errorOf(await raw("LICENSE", "", { headers: { "If-None-Match": etag } }, null))).status).toBe(404);
    // Changed content, new ETag.
    const changed = await raw("src/app.ts", `&ref=v1`);
    expect(changed.headers.get("ETag")).not.toBe((await raw("src/app.ts")).headers.get("ETag"));
    await changed.arrayBuffer();
  });

  test("HEAD returns the headers without a body", async () => {
    const res = await raw("src/app.ts", "", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("22");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{40}"$/);
    expect(await res.text()).toBe("");
  });

  test("byte ranges", async () => {
    const range = (value: string, extra: Record<string, string> = {}) => raw("src/app.ts", "", { headers: { Range: value, ...extra } });
    const part = await range("bytes=7-11");
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("const");
    expect(part.headers.get("Content-Range")).toBe("bytes 7-11/22");
    expect(part.headers.get("Content-Length")).toBe("5");
    expect(await (await range("bytes=-6")).text()).toBe(" = 2;\n");
    expect(await (await range("bytes=15-")).text()).toBe("p = 2;\n");
    expect(await (await range("bytes=20-100")).text()).toBe(";\n");
    const unsatisfiable = await range("bytes=22-");
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("Content-Range")).toBe("bytes */22");
    // Not understood or not supported: the whole file.
    for (const value of ["bytes=0-1,4-5", "items=0-1", "bytes=5-2", "garbage"]) {
      const res = await range(value);
      expect([value, res.status]).toEqual([value, 200]);
      expect(await res.text()).toBe("export const app = 2;\n");
    }
    // If-Range with a stale validator ignores the range.
    const etag = (await raw("src/app.ts")).headers.get("ETag")!;
    expect(await (await range("bytes=0-5", { "If-Range": etag })).text()).toBe("export");
    const stale = await range("bytes=0-5", { "If-Range": `"stale"` });
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe("export const app = 2;\n");
  });

  test("a large binary file streams completely, also from the middle of the file", async () => {
    const data = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => (i * 31 + (i >> 8)) & 0xff);
    const sha = await commitFiles(t, repo, { branch: "streams", from: c1, message: "big", files: { "big.bin": data } });
    const full = await raw("big.bin", `&ref=${sha}`);
    expect(full.headers.get("Content-Length")).toBe(String(data.length));
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(data);
    const tail = await raw("big.bin", `&ref=${sha}`, { headers: { Range: `bytes=${2 * 1024 * 1024}-` } });
    expect(tail.status).toBe(206);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(data.subarray(2 * 1024 * 1024));
    const middle = await raw("big.bin", `&ref=${sha}`, { headers: { Range: "bytes=100000-100999" } });
    expect(new Uint8Array(await middle.arrayBuffer())).toEqual(data.subarray(100000, 101000));
  });

  test("symlinks are served as their target text; directories and missing files are 404; ref and path are validated", async () => {
    const link = await raw("link");
    expect(link.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await link.text()).toBe("src/app.ts");
    expect((await errorOf(await raw("src"))).status).toBe(404);
    expect((await errorOf(await raw("nope.txt"))).status).toBe(404);
    expect((await errorOf(await get(t, alice, `${BASE}/raw`))).status).toBe(400);
    expect((await errorOf(await raw("../etc/passwd"))).status).toBe(400);
    expect((await errorOf(await raw("LICENSE", "&ref=--output=x"))).status).toBe(404);
  });

  test("access: anonymous callers read public repositories only", async () => {
    const res = await get(t, null, `/api/repos/alice/pubfiles/raw?path=hello.txt`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello public\n");
    const html = await get(t, null, `/api/repos/alice/pubfiles/raw?path=page.html`);
    expect(html.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    await html.arrayBuffer();
    expect((await errorOf(await raw("LICENSE", "", {}, null))).status).toBe(404);
    expect((await raw("LICENSE", "", {}, bob)).status).toBe(200);
  });
});
