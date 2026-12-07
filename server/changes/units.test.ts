import { describe, expect, test } from "bun:test";
import type { DiffHunk } from "../../shared/types";
import { type ChangeRow, KeyedMutex, stamp, verdicts } from "./core";
import { mergeMessage } from "./merge";
import { excerptLine, hunkExcerpt, mapLine } from "./positions";

const hunk = (oldStart: number, oldLines: number, newStart: number, newLines: number): DiffHunk => ({
  header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
  oldStart,
  oldLines,
  newStart,
  newLines,
  lines: [],
});

describe("mapLine: where a line goes through a diff without context", () => {
  test("lines before a change stay, lines after it shift by what was added or removed", () => {
    const insertion = [hunk(5, 0, 6, 2)]; // two lines inserted after line 5
    expect([1, 5, 6, 7].map((n) => mapLine(insertion, n))).toEqual([1, 5, 8, 9]);
    const deletion = [hunk(5, 2, 4, 0)]; // lines 5 and 6 removed
    expect([4, 5, 6, 7, 10].map((n) => mapLine(deletion, n))).toEqual([4, null, null, 5, 8]);
    const rewrite = [hunk(5, 2, 5, 3)]; // lines 5 and 6 replaced by three lines
    expect([4, 5, 6, 7].map((n) => mapLine(rewrite, n))).toEqual([4, null, null, 8]);
  });

  test("several hunks add up, in order", () => {
    const hunks = [hunk(0, 0, 1, 1), hunk(5, 1, 6, 1), hunk(9, 0, 10, 3)];
    expect([1, 4, 5, 6, 9, 10].map((n) => mapLine(hunks, n))).toEqual([2, 5, null, 7, 10, 14]);
    expect(mapLine([], 7)).toBe(7);
  });
});

describe("excerpts of a diff around a commented line", () => {
  const h: DiffHunk = {
    header: "@@ -3,6 +3,6 @@ function f()",
    oldStart: 3,
    oldLines: 6,
    newStart: 3,
    newLines: 6,
    lines: [
      { type: "context", oldLine: 3, newLine: 3, content: "a" },
      { type: "context", oldLine: 4, newLine: 4, content: "b" },
      { type: "del", oldLine: 5, newLine: null, content: "old" },
      { type: "add", oldLine: null, newLine: 5, content: "new" },
      { type: "context", oldLine: 6, newLine: 6, content: "c" },
      { type: "meta", oldLine: null, newLine: null, content: "\\ No newline at end of file" },
    ],
  };

  test("the header, a few lines before the commented line, and the line itself last", () => {
    expect(hunkExcerpt(h, 3)).toBe("@@ -3,6 +3,6 @@ function f()\n a\n b\n-old\n+new");
    expect(hunkExcerpt(h, 3, 1)).toBe("@@ -3,6 +3,6 @@ function f()\n-old\n+new");
    expect(hunkExcerpt(h, 0)).toBe("@@ -3,6 +3,6 @@ function f()\n a");
    expect(hunkExcerpt(h, 5)).toContain("\\ No newline at end of file");
  });

  test("the commented line's content is recovered from an excerpt", () => {
    expect(excerptLine(hunkExcerpt(h, 3))).toBe("new");
    expect(excerptLine(hunkExcerpt(h, 2))).toBe("old");
    expect(excerptLine(null)).toBeNull();
  });
});

describe("merge commit messages", () => {
  const change = (over: Partial<ChangeRow> = {}) =>
    ({ kind: "merge_request", number: 12, title: "Fix the footer", body: "The links were broken.\n", source_branch: "fix-footer", target_branch: "main", ...over }) as ChangeRow;

  test("merge request, merge commit: like git writes it, plus the reference", () => {
    expect(mergeMessage(change(), "merge", null, {})).toBe("Merge branch 'fix-footer' into 'main'\n\nFix the footer\n\nMerge request !12\n");
  });

  test("pull request, merge commit: names the fork", () => {
    expect(mergeMessage(change({ kind: "pull_request", number: 7 }), "merge", "dana/website", {})).toBe("Merge pull request #7 from dana/website:fix-footer\n\nFix the footer\n");
    expect(mergeMessage(change({ kind: "pull_request" }), "merge", null, {})).toContain("from a fork:fix-footer");
  });

  test("squash: the title, the description and a reference", () => {
    expect(mergeMessage(change(), "squash", null, {})).toBe("Fix the footer\n\nThe links were broken.\n\nMerge request !12\n");
    expect(mergeMessage(change({ body: "" }), "squash", null, {})).toBe("Fix the footer\n\nMerge request !12\n");
    expect(mergeMessage(change({ kind: "pull_request", number: 3 }), "squash", null, {})).toBe("Fix the footer\n\nThe links were broken.\n\nPull request #3\n");
  });

  test("a given title and message replace the defaults; newlines in the title and NUL bytes are removed", () => {
    expect(mergeMessage(change(), "squash", null, { commitTitle: "feat: x\nsecond line", commitMessage: "  Body\u0000 text \n" })).toBe("feat: x second line\n\nBody text\n");
    expect(mergeMessage(change(), "merge", null, { commitTitle: "Custom" })).toBe("Custom\n\nFix the footer\n\nMerge request !12\n");
    expect(mergeMessage(change(), "merge", null, { commitMessage: "" })).toBe("Merge branch 'fix-footer' into 'main'\n");
    expect(mergeMessage(change(), "squash", null, { commitTitle: "   " })).toStartWith("Fix the footer\n");
  });
});

describe("the per-repository lock and timestamps", () => {
  test("work on one key runs one at a time, in order; other keys do not wait; a failure frees the key", async () => {
    const lock = new KeyedMutex();
    const log: string[] = [];
    const task = (key: string, name: string, ms: number, fail = false) =>
      lock.run(key, async () => {
        log.push(`start ${name}`);
        await Bun.sleep(ms);
        log.push(`end ${name}`);
        if (fail) throw new Error(name);
      });
    const results = await Promise.allSettled([task("a", "a1", 30), task("a", "a2", 5, true), task("a", "a3", 1), task("b", "b1", 10)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
    expect(log.filter((l) => /a\d$/.test(l))).toEqual(["start a1", "end a1", "start a2", "end a2", "start a3", "end a3"]);
    expect(log.indexOf("end b1")).toBeLessThan(log.indexOf("end a1")); // b did not wait for a
  });

  test("stamp() never repeats and never goes back", () => {
    const stamps = Array.from({ length: 200 }, () => stamp());
    expect(new Set(stamps).size).toBe(200);
    expect([...stamps].sort()).toEqual(stamps);
  });
});

describe("review verdicts", () => {
  const review = (author: string, state: "approved" | "changes_requested" | "commented", dismissed = false) => ({
    id: crypto.randomUUID(),
    change_id: "c",
    author_id: author,
    state,
    body: "",
    commit_sha: "a".repeat(40),
    dismissed_at: dismissed ? "2026-01-01T00:00:00.000Z" : null,
    created_at: "",
  });

  test("the latest decisive review decides; the author and dismissed approvals never count", () => {
    const db = {} as never;
    const repo = {} as never;
    const everyone = new Map<string, boolean>(["x", "y", "z", "author"].map((id) => [id, true]));
    const result = verdicts(
      db,
      repo,
      "author",
      [review("x", "approved"), review("x", "changes_requested"), review("y", "approved"), review("y", "commented"), review("z", "approved", true), review("author", "approved")],
      everyone,
    );
    expect(result).toEqual({ approvedBy: ["y"], changesRequestedBy: ["x"] });
  });

  test("approvals of people who cannot write do not count", () => {
    const result = verdicts({} as never, {} as never, "author", [review("reader", "approved"), review("writer", "approved")], new Map([["reader", false], ["writer", true]]));
    expect(result.approvedBy).toEqual(["writer"]);
  });
});
