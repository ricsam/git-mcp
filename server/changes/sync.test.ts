import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ZERO_SHA } from "../../shared/refs";
import { repoGit } from "../git/read";
import { createCommit } from "../git/write";
import { deleteRepository } from "../repos-core";
import { TEST_AUTHOR } from "../test-utils";
import { type World, world } from "./testing";

describe("push synchronization", () => {
  let w: World;

  /** The kinds of the events on a change, oldest first. */
  const events = async (number: number) => (await w.changes(null, "GET", `/${number}/timeline`)).body.filter((i: any) => i.type === "event").map((i: any) => i.event);
  const kinds = async (number: number) => (await events(number)).map((e: any) => e.kind);

  beforeAll(async () => {
    w = await world();
  });
  afterAll(() => w.cleanup());

  test("new commits on the source branch move the head, the head ref and the merge base", async () => {
    const first = await w.branch("sync1", { "s1.txt": "1\n" });
    const mr = await w.openMr("sync1");
    expect(mr.headSha).toBe(first);
    const second = await w.branch("sync1", { "s2.txt": "2\n" });
    const third = await w.branch("sync1", { "s3.txt": "3\n" });
    const detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail).toMatchObject({ headSha: third, commitCount: 3, changedFiles: 3 });
    expect(await w.git(["rev-parse", `refs/merge-requests/${mr.number}/head`])).toBe(third);
    expect(await events(mr.number)).toMatchObject([
      { kind: "pushed", data: { before: first, after: second, commits: 1, forced: false } },
      { kind: "pushed", data: { before: second, after: third, commits: 1, forced: false } },
    ]);
    expect(detail.updatedAt > mr.updatedAt).toBe(true);

    // Part of the change lands on the target (here by hand): the merge base follows, and only the rest is left.
    await w.git(["update-ref", "refs/heads/main", second, w.base]);
    await w.t.ctx.events.emit("push", { repoId: w.repo.id, actorId: null, updates: [{ ref: "refs/heads/main", oldSha: w.base, newSha: second }], source: "push" });
    const partly = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(partly).toMatchObject({ state: "open", baseSha: second, commitCount: 1, changedFiles: 1 });
  });

  test("a force push is recorded as forced", async () => {
    const original = await w.branch("sync-force", { "f.txt": "1\n" });
    const mr = await w.openMr("sync-force");
    // Rewrite the branch: a new commit on the old base, not descending from the old head.
    const base = (await w.t.head(w.repo, "main"))!;
    const rewritten = await w.t.commit(w.repo, { branch: "sync-force", from: base, files: { "f.txt": "rewritten\n" }, message: "Rewritten" });
    expect(rewritten).not.toBe(original);
    const detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail.headSha).toBe(rewritten);
    expect((await events(mr.number))[0]).toMatchObject({ kind: "pushed", data: { before: original, after: rewritten, commits: 1, forced: true } });
  });

  test("handling the same push twice changes nothing the second time", async () => {
    const head = await w.branch("sync-twice", { "t.txt": "1\n" });
    const mr = await w.openMr("sync-twice");
    const more = await w.branch("sync-twice", { "t2.txt": "2\n" });
    const event = { repoId: w.repo.id, actorId: null, updates: [{ ref: "refs/heads/sync-twice", oldSha: head, newSha: more }], source: "push" as const };
    await w.t.ctx.events.emit("push", event);
    await w.t.ctx.events.emit("push", event);
    expect(await kinds(mr.number)).toEqual(["pushed"]);
  });

  test("pushes to other branches leave changes alone; a closed change is only caught up on reopening", async () => {
    await w.branch("sync-closed", { "c.txt": "1\n" });
    const mr = await w.openMr("sync-closed");
    await w.branch("unrelated-branch", { "u.txt": "1\n" });
    expect(await kinds(mr.number)).toEqual([]);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "closed" })).status).toBe(200);
    const newer = await w.branch("sync-closed", { "c2.txt": "2\n" });
    expect((await w.changes(null, "GET", `/${mr.number}`)).body.headSha).not.toBe(newer);
    const reopened = (await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "open" })).body;
    expect(reopened.headSha).toBe(newer);
    expect(await kinds(mr.number)).toEqual(["closed", "reopened", "pushed"]);
  });

  test("a deleted source branch is recorded once; the change stays open with its head", async () => {
    const head = await w.branch("sync-del", { "d.txt": "1\n" });
    const mr = await w.openMr("sync-del");
    await w.git(["update-ref", "-d", "refs/heads/sync-del"]);
    const gone = { repoId: w.repo.id, actorId: w.bob.user.id, updates: [{ ref: "refs/heads/sync-del", oldSha: head, newSha: ZERO_SHA }], source: "push" as const };
    await w.t.ctx.events.emit("push", gone);
    await w.t.ctx.events.emit("push", gone);
    const detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail).toMatchObject({ state: "open", headSha: head, sourceBranchExists: false });
    expect(detail.mergeability.status).toBe("source_missing");
    expect(await events(mr.number)).toMatchObject([{ kind: "source_deleted", actor: { handle: "bob" }, data: { branch: "sync-del" } }]);
    expect(await w.git(["rev-parse", `refs/merge-requests/${mr.number}/head`])).toBe(head);
  });

  test("landing the head on the target by other means marks the change as merged by the pusher", async () => {
    const head = await w.branch("sync-manual", { "m.txt": "1\n" });
    const mr = await w.openMr("sync-manual");
    const main = (await w.t.head(w.repo, "main"))!;
    // Someone merges by hand and pushes the merge commit.
    const r = repoGit(w.t.ctx.repos, w.repo.id);
    const tree = (await w.git(["merge-tree", "--write-tree", main, head])).split("\n")[0]!;
    const merge = await createCommit(r, { tree, parents: [main, head], message: "Merge by hand\n", author: TEST_AUTHOR });
    await w.git(["update-ref", "refs/heads/main", merge, main]);
    await w.t.ctx.events.emit("push", { repoId: w.repo.id, actorId: w.erin.user.id, updates: [{ ref: "refs/heads/main", oldSha: main, newSha: merge }], source: "push" });
    const detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail).toMatchObject({ state: "merged", mergeCommitSha: merge, mergeMethod: null, mergedBy: { handle: "erin" } });
    expect(detail.mergedAt).toBeString();
    expect(await events(mr.number)).toMatchObject([{ kind: "merged", actor: { handle: "erin" }, data: { method: null, mergeCommitSha: merge } }]);
  });

  test("fast-forwarding the target to a head marks it merged, also through the API", async () => {
    // Two stacked changes: the second contains the first. Merging the second lands the first as well.
    const a = await w.branch("stack-a", { "a.txt": "a\n" });
    await w.branch("stack-b", { "b.txt": "b\n" }, { from: "stack-a" });
    const first = await w.openMr("stack-a");
    const second = await w.openMr("stack-b");
    expect(second.commitCount).toBe(2);
    const reply = await w.changes(w.alice, "POST", `/${second.number}/merge`, { method: "fast_forward" });
    expect(reply.status).toBe(200);
    const swallowed = (await w.changes(null, "GET", `/${first.number}`)).body;
    expect(swallowed).toMatchObject({ state: "merged", mergedBy: { handle: "alice" }, mergeCommitSha: reply.body.mergeCommitSha, headSha: a });
    expect(await kinds(first.number)).toEqual(["merged"]);
  });

  test("a head the server never heard about is picked up when the change is read or merged", async () => {
    const head = await w.branch("lost", { "l.txt": "1\n" });
    const mr = await w.openMr("lost");
    const next = await w.branch("lost", { "l2.txt": "2\n" }); // events are on, so make the next one silent:
    await w.t.commit(w.repo, { branch: "lost", files: { "l3.txt": "3\n" }, emit: false });
    const silent = (await w.t.head(w.repo, "lost"))!;
    expect(silent).not.toBe(next);
    expect(next).not.toBe(head);
    const detail = (await w.changes(w.bob, "GET", `/${mr.number}`)).body;
    expect(detail.headSha).toBe(silent);
    expect(await kinds(mr.number)).toEqual(["pushed", "pushed"]);

    // Merging also catches up first: a head the caller has not seen is refused, not merged.
    await w.t.commit(w.repo, { branch: "lost", files: { "l4.txt": "4\n" }, emit: false });
    const stale = await w.changes(w.bob, "POST", `/${mr.number}/merge`, { expectedHeadSha: silent });
    expect(stale.status).toBe(409);
  });

  test("deleting a repository removes its merge requests", async () => {
    const doomed = await w.t.repo({ owner: w.alice, name: "doomed", visibility: "public", init: true });
    await w.t.commit(doomed, { branch: "feature", from: "main", files: { "x.txt": "1\n" } });
    const opened = await w.call(w.alice, "POST", "/api/repos/alice/doomed/changes", { title: "Soon gone", sourceBranch: "feature" });
    expect(opened.status).toBe(201);
    expect((await w.call(w.alice, "GET", "/api/repos/alice/doomed/changes/1")).status).toBe(200);
    expect(w.t.ctx.db.query("SELECT count(*) AS n FROM change_mergeability WHERE repo_id = ?").get(doomed.id)).toEqual({ n: 1 });
    await deleteRepository(w.t.ctx, doomed, w.alice.user.id);
    expect(w.t.ctx.db.query("SELECT count(*) AS n FROM change_requests WHERE repo_id = ?").get(doomed.id)).toEqual({ n: 0 });
    expect(w.t.ctx.db.query("SELECT count(*) AS n FROM change_mergeability WHERE repo_id = ?").get(doomed.id)).toEqual({ n: 0 });
    expect((await w.call(w.alice, "GET", "/api/repos/alice/doomed/changes")).status).toBe(404);
  });
});
