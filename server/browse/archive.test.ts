import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { RepoRow } from "../repos-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { LIMITS } from "./limits";
import { commitFiles, errorOf, get, gitText, processesMentioning, readTarGz, readZip } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, eve: TestUser;
let repo: RepoRow, pub: RepoRow;
let head: string, featureHead: string;

const BASE = "/api/repos/alice/demo";
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const BIG = new Uint8Array(3 * 1024 * 1024 + 5).map((_, i) => (i * 7 + (i >> 9)) & 0xff);

const archive = (params = "", user: TestUser | null = alice, base = BASE, init: RequestInit = {}) => get(t, user, `${base}/archive${params}`, init);
const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  bob = t.user({ name: "Bob", handle: "bob" });
  eve = t.user({ name: "Eve", handle: "eve" });
  repo = await t.repo({ owner: alice, name: "demo", visibility: "private", init: true });
  t.collaborator(repo, bob, "read");
  pub = await t.repo({ owner: alice, name: "pubdemo", visibility: "public", init: true });
  head = await commitFiles(t, repo, {
    branch: "main",
    message: "Content",
    files: {
      "src/app.ts": "export const app = 1;\n",
      "src/lib/util.ts": "export const util = 2;\n",
      "run.sh": { content: "#!/bin/sh\necho hi\n", mode: "100755" },
      link: { content: "src/app.ts", mode: "120000" },
      "sp ace/ünï cödé.txt": "unicode\n",
      "big.bin": BIG,
      "empty.txt": "",
    },
  });
  featureHead = await commitFiles(t, repo, { branch: "feature/x", from: "main", message: "Feature", files: { "feature.txt": "feature\n" } });
  await gitText(t, repo.id, ["tag", "v1.0", head]);
  await commitFiles(t, pub, { branch: "main", message: "Public", files: { "hello.txt": "hello\n" } });
});

afterAll(() => t.cleanup());

describe("archive formats", () => {
  test("zip: every file under <repo>-<ref>/, with contents, the executable bit and directories", async () => {
    const res = await archive("?format=zip");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="demo-main.zip"; filename*=UTF-8''demo-main.zip`);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    const files = readZip(await bytesOf(res));
    expect([...files.keys()].sort()).toEqual([
      "demo-main/",
      "demo-main/README.md",
      "demo-main/big.bin",
      "demo-main/empty.txt",
      "demo-main/link",
      "demo-main/run.sh",
      "demo-main/sp ace/",
      "demo-main/sp ace/ünï cödé.txt",
      "demo-main/src/",
      "demo-main/src/app.ts",
      "demo-main/src/lib/",
      "demo-main/src/lib/util.ts",
    ]);
    expect(text(files.get("demo-main/src/app.ts")!.data)).toBe("export const app = 1;\n");
    expect(text(files.get("demo-main/sp ace/ünï cödé.txt")!.data)).toBe("unicode\n");
    expect(files.get("demo-main/big.bin")!.data).toEqual(BIG);
    expect(files.get("demo-main/empty.txt")!.data.length).toBe(0);
    expect(files.get("demo-main/run.sh")!.mode & 0o111).not.toBe(0);
    expect(files.get("demo-main/src/app.ts")!.mode & 0o111).toBe(0);
  });

  test("tar.gz: the same tree, with modes and symbolic links; tgz is an alias; zip is the default", async () => {
    const res = await archive("?format=tar.gz");
    expect(res.headers.get("Content-Type")).toBe("application/gzip");
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="demo-main.tar.gz"; filename*=UTF-8''demo-main.tar.gz`);
    const files = readTarGz(await bytesOf(res));
    expect([...files.keys()].filter((name) => !name.endsWith("/")).sort()).toEqual([
      "demo-main/README.md",
      "demo-main/big.bin",
      "demo-main/empty.txt",
      "demo-main/link",
      "demo-main/run.sh",
      "demo-main/sp ace/ünï cödé.txt",
      "demo-main/src/app.ts",
      "demo-main/src/lib/util.ts",
    ]);
    expect(text(files.get("demo-main/src/lib/util.ts")!.data)).toBe("export const util = 2;\n");
    expect(files.get("demo-main/big.bin")!.data).toEqual(BIG);
    // git applies tar.umask (002 by default) to the modes it writes: executables are 0775, other files 0664.
    expect(files.get("demo-main/run.sh")!.mode & 0o111).not.toBe(0);
    expect(files.get("demo-main/src/app.ts")!.mode & 0o111).toBe(0);
    expect(files.get("demo-main/link")).toMatchObject({ type: "2", link: "src/app.ts" });

    const tgz = await archive("?format=tgz");
    expect(tgz.headers.get("Content-Disposition")).toContain("demo-main.tar.gz");
    expect([...readTarGz(await bytesOf(tgz)).keys()]).toContain("demo-main/src/app.ts");

    const byDefault = await archive("");
    expect(byDefault.headers.get("Content-Type")).toBe("application/zip");
    expect(readZip(await bytesOf(byDefault)).has("demo-main/README.md")).toBe(true);
  });

  test("refs: branches with slashes, tags and SHAs name the file and its top directory", async () => {
    const feature = await archive("?ref=feature/x&format=zip");
    expect(feature.headers.get("Content-Disposition")).toContain(`filename="demo-feature-x.zip"`);
    const files = readZip(await bytesOf(feature));
    expect(files.has("demo-feature-x/feature.txt")).toBe(true);
    expect(files.has("demo-feature-x/src/app.ts")).toBe(true);

    const tag = await archive("?ref=v1.0&format=tar.gz");
    expect(tag.headers.get("Content-Disposition")).toContain(`filename="demo-v1.0.tar.gz"`);
    const tagged = readTarGz(await bytesOf(tag));
    expect(tagged.has("demo-v1.0/src/app.ts")).toBe(true);
    expect(tagged.has("demo-v1.0/feature.txt")).toBe(false);

    const bySha = await archive(`?ref=${featureHead.slice(0, 8)}&format=zip`);
    expect(bySha.headers.get("Content-Disposition")).toContain(`filename="demo-${featureHead.slice(0, 12)}.zip"`);
    expect(readZip(await bytesOf(bySha)).has(`demo-${featureHead.slice(0, 12)}/feature.txt`)).toBe(true);
  });

  test("errors: unknown refs and formats; access", async () => {
    expect((await errorOf(await archive("?ref=nope"))).status).toBe(404);
    expect((await errorOf(await archive("?ref=--output=x"))).status).toBe(404);
    expect((await errorOf(await archive("?format=rar"))).status).toBe(400);
    expect((await errorOf(await archive("", eve))).status).toBe(404);
    expect((await errorOf(await archive("", null))).status).toBe(404);
    const byBob = await archive("", bob);
    expect(byBob.status).toBe(200);
    expect(readZip(await bytesOf(byBob)).has("demo-main/README.md")).toBe(true);
    const anonymous = await archive("?format=zip", null, "/api/repos/alice/pubdemo");
    expect(anonymous.status).toBe(200);
    expect(readZip(await bytesOf(anonymous)).has("pubdemo-main/hello.txt")).toBe(true);
  });

  test("HEAD answers with the headers and starts no git process", async () => {
    const res = await archive("?format=zip", alice, BASE, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(await res.text()).toBe("");
    expect(await processesMentioning(`${t.ctx.repos.path(repo.id)} archive`)).toEqual([]);
  });
});

describe("archive resources", () => {
  const archiveProcesses = () => processesMentioning(`--git-dir=${t.ctx.repos.path(repo.id)} archive`);

  test("only a few archives are generated at a time; finishing or cancelling one frees its slot", async () => {
    const before = LIMITS.archiveConcurrent;
    LIMITS.archiveConcurrent = 1;
    try {
      const first = await archive("?format=zip");
      expect(first.status).toBe(200);
      const busy = await errorOf(await archive("?format=zip"));
      expect(busy).toMatchObject({ status: 429, code: "rate_limited" });
      // Reading the first archive to its end frees the slot.
      await first.arrayBuffer();
      const second = await archive("?format=zip");
      expect(second.status).toBe(200);
      // A client that goes away (cancels the body) frees it too, and git is stopped.
      const reader = second.body!.getReader();
      await reader.read();
      await reader.cancel();
      const third = await archive("?format=zip");
      expect(third.status).toBe(200);
      await third.arrayBuffer();
    } finally {
      LIMITS.archiveConcurrent = before;
    }
    await Bun.sleep(100);
    expect(await archiveProcesses()).toEqual([]);
  });

  test("git is killed when the client stops reading: a stalled download does not hold a slot", async () => {
    const before = { archiveMs: LIMITS.archiveMs, archiveConcurrent: LIMITS.archiveConcurrent };
    LIMITS.archiveMs = 150;
    LIMITS.archiveConcurrent = 1;
    try {
      const stalled = await archive("?format=tar.gz");
      expect(stalled.status).toBe(200);
      await Bun.sleep(400);
      // The slot is free again, and the stalled download fails instead of looking complete.
      const next = await archive("?format=zip");
      expect(next.status).toBe(200);
      await next.arrayBuffer();
      await expect(stalled.arrayBuffer()).rejects.toThrow();
    } finally {
      Object.assign(LIMITS, before);
    }
    expect(await archiveProcesses()).toEqual([]);
  });
});
