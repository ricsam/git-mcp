/**
 * End to end with a real git client over HTTP: pushes make the git module emit push events, which keep merge and pull
 * requests in step; the head refs can be fetched; merges show up in clones.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type GitClient, gitClient, type GitServer, serveApp } from "../git/testing";
import { type World, world } from "./testing";

describe("with a real git client", () => {
  let w: World;
  let server: GitServer;
  let git: GitClient;
  let bobDir: string;

  /** Commits a file on a branch of a working copy and pushes it (as Bob unless told otherwise). */
  async function commitAndPush(dir: string, branch: string, file: string, content: string, opts: { as?: any; force?: boolean; message?: string } = {}) {
    await writeFile(join(dir, file), content);
    await git.ok(["add", file], { cwd: dir });
    await git.ok(["commit", "-m", opts.message ?? `Add ${file}`], { cwd: dir });
    const result = await git.ok(["push", ...(opts.force ? ["--force"] : []), "origin", `HEAD:refs/heads/${branch}`], { cwd: dir, as: opts.as ?? w.bob });
    await w.settle();
    return (await git.ok(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim() + (result.stdout ? "" : "");
  }

  beforeAll(async () => {
    w = await world();
    server = serveApp(w.t);
    git = await gitClient();
    bobDir = await git.workdir("bob");
    await git.ok(["clone", server.url("alice/demo"), "."], { cwd: bobDir, as: w.bob });
  });
  afterAll(async () => {
    await server.stop();
    await git.cleanup();
    await w.cleanup();
  });

  test("pushing to the source branch updates the merge request; its head ref can be fetched", async () => {
    await git.ok(["checkout", "-b", "topic"], { cwd: bobDir });
    const first = await commitAndPush(bobDir, "topic", "one.txt", "1\n");
    const mr = await w.openMr("topic", { title: "A topic" });
    expect(mr.headSha).toBe(first);
    const second = await commitAndPush(bobDir, "topic", "two.txt", "2\n");
    const detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail).toMatchObject({ headSha: second, commitCount: 2 });
    const pushed = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body.filter((i: any) => i.type === "event");
    expect(pushed).toMatchObject([{ event: { kind: "pushed", actor: { handle: "bob" }, data: { before: first, after: second, commits: 1, forced: false } } }]);

    // Anyone who can read the repository can fetch the head of the change.
    const reader = await git.workdir("reader");
    await git.ok(["init", "-q", "."], { cwd: reader });
    await git.ok(["fetch", server.url("alice/demo"), `refs/merge-requests/${mr.number}/head`], { cwd: reader });
    expect((await git.ok(["rev-parse", "FETCH_HEAD"], { cwd: reader })).stdout.trim()).toBe(second);
    // …but nobody can push to it (a commit that differs from the head, or the push would be a no-op).
    await writeFile(join(bobDir, "sneaky.txt"), "x\n");
    await git.ok(["add", "sneaky.txt"], { cwd: bobDir });
    await git.ok(["commit", "-m", "Not for the head ref"], { cwd: bobDir });
    const refused = await git.git(["push", "origin", `HEAD:refs/merge-requests/${mr.number}/head`, "--force"], { cwd: bobDir, as: w.bob });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("cannot be pushed");
    expect(await w.git(["rev-parse", `refs/merge-requests/${mr.number}/head`])).toBe(second);
    await git.ok(["reset", "--hard", "HEAD~1"], { cwd: bobDir });
  });

  test("a force push is a forced update", async () => {
    const before = (await w.changes(null, "GET", "/1")).body.headSha;
    await git.ok(["reset", "--hard", "HEAD~1"], { cwd: bobDir });
    const rewritten = await commitAndPush(bobDir, "topic", "rewritten.txt", "r\n", { force: true });
    const after = (await w.changes(null, "GET", "/1")).body;
    expect(after.headSha).toBe(rewritten);
    const event = (await w.changes(null, "GET", "/1/timeline")).body.filter((i: any) => i.type === "event").pop().event;
    expect(event).toMatchObject({ kind: "pushed", data: { before, after: rewritten, forced: true } });
  });

  test("merging through the API shows up in a clone; a fast-forward through git marks the next change as merged", async () => {
    const merged = await w.changes(w.alice, "POST", "/1/merge", { method: "merge", deleteSourceBranch: true });
    expect(merged.status).toBe(200);
    await git.ok(["checkout", "main"], { cwd: bobDir });
    await git.ok(["pull", "--ff-only"], { cwd: bobDir, as: w.bob });
    expect((await git.ok(["log", "-1", "--format=%s", "main"], { cwd: bobDir })).stdout.trim()).toBe("Merge branch 'topic' into 'main'");
    expect((await git.ok(["rev-parse", "HEAD"], { cwd: bobDir })).stdout.trim()).toBe(merged.body.mergeCommitSha);
    expect((await git.git(["ls-remote", "--heads", "origin", "topic"], { cwd: bobDir, as: w.bob })).stdout.trim()).toBe("");

    // A second change, landed by pushing the branch to main from a clone.
    await git.ok(["checkout", "-b", "second"], { cwd: bobDir });
    const head = await commitAndPush(bobDir, "second", "second.txt", "s\n");
    const mr = await w.openMr("second");
    expect(mr.headSha).toBe(head);
    // main allows pushes by writers: fast-forward it to the branch.
    await git.ok(["push", "origin", "HEAD:refs/heads/main"], { cwd: bobDir, as: w.bob });
    await w.settle();
    const landed = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(landed).toMatchObject({ state: "merged", mergedBy: { handle: "bob" }, mergeCommitSha: head, mergeMethod: null });
  });

  test("a pull request from a fork: push to the fork, open it, push again, merge", async () => {
    const fork = await w.call(w.dave, "POST", "/api/repos/alice/demo/forks", {});
    expect(fork.status).toBe(201);
    const daveDir = await git.workdir("dave");
    await git.ok(["clone", server.url("dave/demo"), "."], { cwd: daveDir, as: w.dave });
    await git.ok(["checkout", "-b", "patch"], { cwd: daveDir });
    const first = await commitAndPush(daveDir, "patch", "patch.txt", "p1\n", { as: w.dave });
    const pr = await w.call(w.dave, "POST", "/api/repos/alice/demo/changes", { title: "A patch", sourceRepo: "dave/demo", sourceBranch: "patch" });
    expect(pr.status).toBe(201);
    expect(pr.body).toMatchObject({ kind: "pull_request", headSha: first, headRef: `refs/pull/${pr.body.number}/head` });
    const second = await commitAndPush(daveDir, "patch", "patch2.txt", "p2\n", { as: w.dave });
    const detail = (await w.changes(null, "GET", `/${pr.body.number}`)).body;
    expect(detail).toMatchObject({ headSha: second, commitCount: 2 });

    const reader = await git.workdir("pr-reader");
    await git.ok(["init", "-q", "."], { cwd: reader });
    await git.ok(["fetch", server.url("alice/demo"), `refs/pull/${pr.body.number}/head`], { cwd: reader });
    expect((await git.ok(["rev-parse", "FETCH_HEAD"], { cwd: reader })).stdout.trim()).toBe(second);

    const merged = await w.changes(w.alice, "POST", `/${pr.body.number}/merge`, { method: "squash", commitTitle: "Apply the patch" });
    expect(merged.status).toBe(200);
    await git.ok(["checkout", "main"], { cwd: bobDir });
    await git.ok(["pull", "--ff-only"], { cwd: bobDir, as: w.bob });
    expect((await git.ok(["log", "-1", "--format=%s", "main"], { cwd: bobDir })).stdout.trim()).toBe("Apply the patch");
    expect((await git.ok(["show", "main:patch2.txt"], { cwd: bobDir })).stdout).toBe("p2\n");
  });
});
