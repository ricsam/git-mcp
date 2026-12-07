import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TreeEntry } from "../../shared/types";
import { Git } from "../git/exec";
import { refLabel } from "./archive";
import { callerIdentity, cursorOffset, decodeCursor, encodeCursor, pageOf, Semaphore } from "./common";
import { parseBlame } from "./history";
import { contentDisposition, guessMime, servingPlan } from "./mime";
import { streamGit } from "./stream";
import { gitIdentPart } from "./tag-object";
import { findReadme, parseRange } from "./tree";

const entry = (name: string, type: TreeEntry["type"] = "blob"): TreeEntry => ({ name, path: name, type, mode: "100644", sha: "a".repeat(40), size: 1 });

describe("Semaphore", () => {
  test("holders beyond the limit wait for a slot; releasing hands it over in order", async () => {
    const semaphore = new Semaphore(2);
    const order: string[] = [];
    const releaseA = await semaphore.acquire();
    const releaseB = await semaphore.acquire();
    const waiting = ["C", "D"].map((name) => semaphore.acquire().then((release) => (order.push(name), release)));
    await Bun.sleep(10);
    expect(order).toEqual([]);
    releaseA();
    releaseA(); // releasing twice frees only one slot
    await Bun.sleep(10);
    expect(order).toEqual(["C"]);
    releaseB();
    await Bun.sleep(10);
    expect(order).toEqual(["C", "D"]);
    for (const release of await Promise.all(waiting)) release();
    // Everything is free again.
    const again = await Promise.all([semaphore.acquire(), semaphore.acquire()]);
    again.forEach((release) => release());
  });

  test("at most maxWaiting callers wait, the others are refused with 429", async () => {
    const semaphore = new Semaphore(1, 1);
    const release = await semaphore.acquire();
    const waiter = semaphore.acquire();
    await expect(semaphore.acquire()).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    release();
    (await waiter)();
  });

  test("no waiting at all with maxWaiting 0", async () => {
    const semaphore = new Semaphore(1, 0);
    const release = await semaphore.acquire();
    await expect(semaphore.acquire()).rejects.toMatchObject({ status: 429 });
    release();
    (await semaphore.acquire())();
  });
});

describe("cursors and pages", () => {
  test("cursors round-trip; anything else is a 400", () => {
    expect(decodeCursor(encodeCursor({ o: 30, s: "abc" }))).toEqual({ o: 30, s: "abc" });
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor("")).toBeNull();
    for (const bad of ["!!!", Buffer.from("[1,2]").toString("base64url"), Buffer.from("5").toString("base64url"), Buffer.from("null").toString("base64url"), Buffer.from("{").toString("base64url")]) {
      expect(() => decodeCursor(bad)).toThrow(expect.objectContaining({ status: 400 }));
    }
    expect(cursorOffset(null)).toBe(0);
    expect(cursorOffset({ o: 12 })).toBe(12);
    for (const o of [-1, 1.5, "3", 1e12, null]) expect(() => cursorOffset({ o })).toThrow(expect.objectContaining({ status: 400 }));
  });

  test("pageOf cuts a list and says where the next page starts", () => {
    const items = [1, 2, 3, 4, 5];
    expect(pageOf(items, 0, 2)).toEqual({ items: [1, 2], nextCursor: encodeCursor({ o: 2 }) });
    expect(pageOf(items, 4, 2)).toEqual({ items: [5], nextCursor: null });
    expect(pageOf(items, 3, 2)).toEqual({ items: [4, 5], nextCursor: null });
    expect(pageOf(items, 10, 2)).toEqual({ items: [], nextCursor: null });
  });
});

describe("identities", () => {
  test("git's own cleaning of names and emails", () => {
    expect(gitIdentPart("Alice")).toBe("Alice");
    expect(gitIdentPart("  Dr. Strangelove.  ")).toBe("Dr. Strangelove");
    expect(gitIdentPart("<Alice> <b>")).toBe("Alice b");
    expect(gitIdentPart("a\nb\r\nc")).toBe("abc");
    expect(gitIdentPart("a\u0000b")).toBe("ab");
    expect(gitIdentPart("<>")).toBe("");
    expect(gitIdentPart('"quoted"')).toBe("quoted");
  });

  test("callerIdentity: the account's name and email, or a noreply address", () => {
    const config = { baseUrl: "https://git.example.com" } as never;
    expect(callerIdentity(config, { name: "Alice A.", handle: "alice", email: "alice@example.com" })).toEqual({ name: "Alice A", email: "alice@example.com" });
    expect(callerIdentity(config, { name: "Bob", handle: "bob", email: null })).toEqual({ name: "Bob", email: "bob@users.noreply.git.example.com" });
    expect(callerIdentity(config, { name: "<>", handle: "carol", email: null })).toEqual({ name: "carol", email: "carol@users.noreply.git.example.com" });
    expect(callerIdentity({ baseUrl: "http://[::1]:3000" } as never, { name: "D", handle: "dave", email: "" })).toEqual({ name: "D", email: "dave@users.noreply.--1" });
    expect(callerIdentity({ baseUrl: "http://localhost:3000" } as never, { name: "E", handle: "eve", email: "e v e@x.io" })).toEqual({ name: "E", email: "eve@x.io" });
  });
});

describe("files", () => {
  test("README detection: preferred names first, any letter case, only regular files", () => {
    expect(findReadme([entry("a.txt")])).toBeNull();
    expect(findReadme([entry("README", "tree"), entry("README.md", "symlink")])).toBeNull();
    expect(findReadme([entry("README"), entry("README.txt"), entry("README.md")])?.name).toBe("README.md");
    expect(findReadme([entry("readme.md"), entry("README.md")])?.name).toBe("README.md");
    expect(findReadme([entry("Readme.MD")])?.name).toBe("Readme.MD");
    expect(findReadme([entry("README.rst"), entry("README.markdown")])?.name).toBe("README.markdown");
    expect(findReadme([entry("README.html"), entry("readme.txt")])?.name).toBe("readme.txt");
  });

  test("byte ranges", () => {
    expect(parseRange("bytes=0-0", 5)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=1-", 5)).toEqual({ start: 1, end: 4 });
    expect(parseRange("bytes=-2", 5)).toEqual({ start: 3, end: 4 });
    expect(parseRange("bytes=-99", 5)).toEqual({ start: 0, end: 4 });
    expect(parseRange("bytes=2-99", 5)).toEqual({ start: 2, end: 4 });
    expect(parseRange("bytes=5-", 5)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 5)).toBe("unsatisfiable");
    for (const ignored of [undefined, "", "bytes=-", "bytes=3-1", "bytes=0-1,3-4", "items=0-1", "garbage", "bytes=a-b"]) expect(parseRange(ignored, 5)).toBeNull();
    expect(parseRange("bytes=0-1", 0)).toBeNull();
  });

  test("how files are served: inline only for safe types, everything active as text, the rest as downloads", () => {
    const plan = (name: string, download = false) => servingPlan(name, download);
    expect(plan("pic.png")).toEqual({ contentType: "image/png", disposition: "inline", sandbox: true });
    expect(plan("PIC.JPG")).toMatchObject({ contentType: "image/jpeg", disposition: "inline" });
    expect(plan("clip.mp4")).toMatchObject({ disposition: "inline" });
    expect(plan("song.mp3")).toMatchObject({ disposition: "inline" });
    expect(plan("doc.pdf")).toEqual({ contentType: "application/pdf", disposition: "inline", sandbox: false });
    for (const name of ["notes.txt", "README.md", "data.json", "main.rs", "Makefile", "LICENSE", ".gitignore", "x.yaml", "a.csv"]) expect([name, plan(name)]).toEqual([name, { contentType: "text/plain; charset=utf-8", disposition: "inline", sandbox: true }]);
    for (const name of ["page.html", "page.HTM", "logo.svg", "feed.xml", "app.js", "style.css", "x.xhtml"]) expect([name, plan(name)]).toEqual([name, { contentType: "text/plain; charset=utf-8", disposition: "inline", sandbox: true }]);
    for (const name of ["a.bin", "unknown.xyz", "archive.zip", "module.wasm", "font.woff2", "noextension", "a.exe"]) expect([name, plan(name)]).toEqual([name, { contentType: "application/octet-stream", disposition: "attachment", sandbox: true }]);
    // download=1: always an attachment; active types become opaque bytes.
    expect(plan("page.html", true)).toEqual({ contentType: "application/octet-stream", disposition: "attachment", sandbox: true });
    expect(plan("logo.svg", true).contentType).toBe("application/octet-stream");
    expect(plan("pic.png", true)).toEqual({ contentType: "image/png", disposition: "attachment", sandbox: true });
    expect(plan("notes.txt", true).contentType).toBe("text/plain; charset=utf-8");
    expect(plan("archive.zip", true)).toMatchObject({ contentType: "application/zip", disposition: "attachment" });
    expect(plan("a.bin", true).contentType).toBe("application/octet-stream");
    expect(guessMime("dir/sub/file.TS")).toBe("text/typescript");
    expect(guessMime("noext")).toBeNull();
  });

  test("Content-Disposition and archive names", () => {
    expect(contentDisposition("attachment", "Résumé 2024.pdf")).toBe(`attachment; filename="R_sum_ 2024.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%202024.pdf`);
    expect(contentDisposition("inline", `we"ird\\name;100%.txt`)).toBe(`inline; filename="we_ird_name_100_.txt"; filename*=UTF-8''we%22ird%5Cname%3B100%25.txt`);
    expect(contentDisposition("inline", "it's (a) *file*.txt")).toContain("filename*=UTF-8''it%27s%20%28a%29%20%2Afile%2A.txt");
    expect(refLabel("feature/x")).toBe("feature-x");
    expect(refLabel("v1.0.0")).toBe("v1.0.0");
    expect(refLabel("a b/c..d")).toBe("a-b-c..d");
    expect(refLabel("///")).toBe("archive");
    expect(refLabel("--x--")).toBe("x");
  });
});

describe("blame parsing", () => {
  const sha = (n: number) => n.toString(16).repeat(40).slice(0, 40);
  const block = (commit: string, orig: number, final: number, count: number | null, content: string, meta = true) =>
    `${commit} ${orig} ${final}${count === null ? "" : ` ${count}`}\n${meta ? `author Someone\nauthor-mail <someone@example.com>\nauthor-time 1700000000\nauthor-tz +0100\ncommitter C\ncommitter-mail <c@example.com>\ncommitter-time 1700000000\ncommitter-tz +0100\nsummary The subject\nfilename f.txt\n` : ""}\t${content}\n`;

  test("lines, runs of one commit, commit data from the first appearance", () => {
    const out = block(sha(1), 1, 1, 2, "first") + block(sha(1), 2, 2, null, "second", false) + block(sha(2), 1, 3, 1, "third") + block(sha(1), 3, 4, 1, "fourth", false);
    const parsed = parseBlame(out);
    expect(parsed.lines).toEqual(["first", "second", "third", "fourth"]);
    expect(parsed.runs).toEqual([
      { sha: sha(1), startLine: 1, lineCount: 2 },
      { sha: sha(2), startLine: 3, lineCount: 1 },
      { sha: sha(1), startLine: 4, lineCount: 1 },
    ]);
    expect(parsed.commits.get(sha(1))).toEqual({ author: "Someone", email: "someone@example.com", time: 1700000000, summary: "The subject" });
    expect(parsed.commits.size).toBe(2);
  });

  test("content that looks like blame output stays content; empty and odd input", () => {
    const tricky = `${sha(3)} 9 9 9`;
    const parsed = parseBlame(block(sha(3), 1, 1, 1, tricky));
    expect(parsed.lines).toEqual([tricky]);
    expect(parseBlame("")).toEqual({ runs: [], lines: [], commits: new Map() });
    expect(parseBlame("garbage\nmore garbage\n").lines).toEqual([]);
    // A header whose content line is missing (cut off output) is dropped, not guessed at.
    expect(parseBlame(`${sha(4)} 1 1 1\nauthor X\n`).lines).toEqual([]);
    // Tabs and carriage returns inside lines are kept.
    expect(parseBlame(block(sha(5), 1, 1, 1, "a\tb\r")).lines).toEqual(["a\tb\r"]);
  });
});

describe("streamGit", () => {
  let dir: string;
  let git: Git;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "git-mcp-streamgit-"));
    git = new Git("git", join(dir, "home"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test("a consumer that throws stops git and the error is reported", async () => {
    await expect(
      streamGit(git, ["--version"], { gitDir: dir, timeoutMs: 10_000 }, () => {
        throw new Error("consumer bug");
      }),
    ).rejects.toThrow("consumer bug");
  });

  test("output is capped at maxBytes, and a consumer can stop early", async () => {
    // `git help -a` prints a few kilobytes without needing a repository.
    let all = 0;
    const full = await streamGit(git, ["help", "-a"], { gitDir: dir, timeoutMs: 10_000 }, (chunk) => void (all += chunk.length));
    expect(full).toMatchObject({ timedOut: false, stoppedEarly: false });
    expect(all).toBeGreaterThan(2000);
    let capped = 0;
    const cut = await streamGit(git, ["help", "-a"], { gitDir: dir, timeoutMs: 10_000, maxBytes: 1000 }, (chunk) => void (capped += chunk.length));
    expect(cut.stoppedEarly).toBe(true);
    expect(capped).toBe(1000);
    let seen = 0;
    const stopped = await streamGit(git, ["help", "-a"], { gitDir: dir, timeoutMs: 10_000 }, (chunk) => ((seen += chunk.length), true));
    expect(stopped.stoppedEarly).toBe(true);
    expect(seen).toBeGreaterThan(0);
  });
});
