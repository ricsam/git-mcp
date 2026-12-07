import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ZERO_SHA } from "../../shared/refs";
import type { PushEvent } from "../events";
import { now } from "../db";
import { repoGit } from "../git/read";
import { createCommit } from "../git/write";
import { TEST_AUTHOR } from "../test-utils";
import { type World, world } from "./testing";

const merge = (w: World, user: Parameters<World["changes"]>[0], number: number, body: object = {}) => w.changes(user, "POST", `/${number}/merge`, body);

/** The fields of a commit: parents, author and committer ("Name <email>"), and the full message. */
async function show(w: World, rev: string) {
  const [parents, author, committer, message] = (await w.git(["log", "-1", "--format=%P%x00%an <%ae>%x00%cn <%ce>%x00%B", rev])).split("\0");
  return { parents: parents!.split(" ").filter(Boolean), author: author!, committer: committer!, message: message! + "\n" };
}

describe("merge methods", () => {
  let w: World;
  let pushes: PushEvent[];

  beforeAll(async () => {
    w = await world();
    pushes = [];
    w.t.ctx.events.on("push", (event) => {
      pushes.push(event);
    });
  });
  afterAll(() => w.cleanup());

  test("merge commit: two parents, the merger as author, a default message, a push event", async () => {
    await w.branch("main", { "m1.txt": "main moves\n" });
    const featureHead = await w.branch("f-merge", { "f1.txt": "feature\n" });
    const mr = await w.openMr("f-merge", { title: "Add f1", body: "The description" });
    const targetBefore = (await w.t.head(w.repo, "main"))!;
    pushes.length = 0;

    const reply = await merge(w, w.bob, mr.number, { method: "merge" });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ state: "merged", mergeMethod: "merge", mergedBy: { handle: "bob" }, headSha: featureHead });
    expect(reply.body.mergedAt).toBeString();
    const mergeSha = reply.body.mergeCommitSha;
    expect(await w.git(["rev-parse", "refs/heads/main"])).toBe(mergeSha);
    const commit = await show(w, mergeSha);
    expect(commit.parents).toEqual([targetBefore, featureHead]);
    expect(commit.author).toBe("Bob <bob@example.com>");
    expect(commit.committer).toBe("Bob <bob@example.com>");
    expect(commit.message).toBe(`Merge branch 'f-merge' into 'main'\n\nAdd f1\n\nMerge request !${mr.number}\n`);
    expect(await w.git(["show", "main:f1.txt"])).toBe("feature");
    expect(await w.git(["show", "main:m1.txt"])).toBe("main moves");

    expect(pushes).toEqual([{ repoId: w.repo.id, actorId: w.bob.user.id, updates: [{ ref: "refs/heads/main", oldSha: targetBefore, newSha: mergeSha }], source: "merge" }]);

    // The detail of a merged change, its timeline and its diff as merged.
    const detail = await w.changes(null, "GET", `/${mr.number}`);
    expect(detail.body.state).toBe("merged");
    expect(detail.body.mergeability).toMatchObject({ status: "up_to_date", methods: [] });
    expect(detail.body.mergeability.blockers.join(" ")).toContain("already merged");
    expect(detail.body.permissions).toMatchObject({ merge: false, close: false });
    expect(detail.body).toMatchObject({ commitCount: 1, changedFiles: 1 });
    const merged = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body.filter((i: any) => i.type === "event" && i.event.kind === "merged");
    expect(merged.length).toBe(1);
    expect(merged[0].event).toMatchObject({ actor: { handle: "bob" }, data: { method: "merge", mergeCommitSha: mergeSha } });
    expect((await w.changes(null, "GET", `/${mr.number}/diff`)).body.files.map((f: any) => f.path)).toEqual(["f1.txt"]);

    // Merged changes stay merged.
    expect((await merge(w, w.bob, mr.number)).status).toBe(409);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "closed" })).status).toBe(409);
  });

  test("squash: one commit on top of the target, message from title and description, or the one given", async () => {
    await w.branch("s1", { "s1.txt": "1\n" }, { message: "first" });
    await w.branch("s1", { "s2.txt": "2\n" }, { message: "second" });
    const mr = await w.openMr("s1", { title: "Squash me", body: "Why this matters" });
    const before = (await w.t.head(w.repo, "main"))!;
    const reply = await merge(w, w.bob, mr.number, { method: "squash" });
    expect(reply.status).toBe(200);
    const commit = await show(w, reply.body.mergeCommitSha);
    expect(commit.parents).toEqual([before]);
    expect(commit.author).toBe("Bob <bob@example.com>");
    expect(commit.message).toBe(`Squash me\n\nWhy this matters\n\nMerge request !${mr.number}\n`);
    expect(await w.git(["show", "main:s1.txt"])).toBe("1");
    expect(await w.git(["show", "main:s2.txt"])).toBe("2");
    expect(reply.body.mergeMethod).toBe("squash");

    await w.branch("s2", { "t.txt": "t\n" });
    const second = await w.openMr("s2", { title: "Other" });
    const custom = await merge(w, w.bob, second.number, { method: "squash", commitTitle: "feat: custom\nsecond line", commitMessage: "Body of the commit" });
    expect((await show(w, custom.body.mergeCommitSha)).message).toBe("feat: custom second line\n\nBody of the commit\n");
  });

  test("fast-forward: the target moves to the head, no new commit; impossible when the target moved on", async () => {
    const head = await w.branch("ff1", { "ff1.txt": "ff\n" });
    const mr = await w.openMr("ff1");
    expect(mr.mergeability.methods).toContain("fast_forward");
    const reply = await merge(w, w.bob, mr.number, { method: "fast_forward" });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ state: "merged", mergeMethod: "fast_forward", mergeCommitSha: head });
    expect(await w.git(["rev-parse", "refs/heads/main"])).toBe(head);

    await w.branch("ff2", { "ff2.txt": "ff2\n" });
    await w.branch("main", { "later.txt": "later\n" });
    const stale = await w.openMr("ff2");
    expect(stale.mergeability.methods).not.toContain("fast_forward");
    expect(stale.mergeability.methods).toContain("merge");
    const refused = await merge(w, w.bob, stale.number, { method: "fast_forward" });
    expect(refused.status).toBe(412);
    expect(refused.body.error.code).toBe("precondition_failed");
    expect(refused.body.error.details.blockers.join(" ")).toContain("Fast-forward is not possible");
    expect(refused.body.error.details.methods).toContain("merge");
    expect(await w.git(["log", "-1", "--format=%s", "main"])).toBe("Update later.txt");
  });

  test("rebase: commits are replayed on the target, authors kept, the merger commits", async () => {
    const zed = { name: "Zed Author", email: "zed@example.com" };
    await w.branch("rb", { "rb1.txt": "1\n" }, { message: "rb first", author: zed });
    const lastRb = await w.branch("rb", { "rb2.txt": "2\n" }, { message: "rb second\n\nwith a body", author: { name: "Yan Author", email: "yan@example.com" } });
    await w.branch("main", { "after-rb.txt": "x\n" }); // main moves: a rebase has to rewrite
    const mr = await w.openMr("rb");
    expect(mr.mergeability.methods).toContain("rebase");
    const target = (await w.t.head(w.repo, "main"))!;
    const reply = await merge(w, w.bob, mr.number, { method: "rebase" });
    expect(reply.status).toBe(200);
    expect(reply.body.mergeMethod).toBe("rebase");
    const tip = reply.body.mergeCommitSha;
    expect(tip).not.toBe(lastRb);
    expect(await w.git(["rev-parse", "refs/heads/main"])).toBe(tip);
    const log = (await w.git(["log", "--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%B%x01", `${target}..main`])).split("\x01").map((s) => s.trim()).filter(Boolean);
    expect(log.length).toBe(2);
    const [second, first] = log.map((entry) => entry.split("\0"));
    expect(second![1]).toBe("Yan Author <yan@example.com>");
    expect(first![1]).toBe("Zed Author <zed@example.com>");
    expect(second![2]).toBe("Bob <bob@example.com>");
    expect(second![3]).toBe("rb second\n\nwith a body");
    expect(await w.git(["rev-list", "--parents", "-n1", tip])).toContain(first![0]!); // linear history
    expect(await w.git(["show", "main:rb1.txt"])).toBe("1");
    expect(await w.git(["show", "main:after-rb.txt"])).toBe("x");
    expect((await w.git(["rev-list", "--min-parents=2", `${target}..main`])).trim()).toBe(""); // no merge commits
  });

  test("rebase flattens a branch that contains a merge commit", async () => {
    // feature: A, then main merged into it (M), then B; meanwhile main moves on once more.
    await w.branch("flat", { "flat-a.txt": "a\n" }, { message: "flat A", author: { name: "Ann Author", email: "ann@example.com" } });
    await w.branch("main", { "flat-main-1.txt": "m1\n" });
    const r = repoGit(w.t.ctx.repos, w.repo.id);
    const feature = (await w.t.head(w.repo, "flat"))!;
    const main = (await w.t.head(w.repo, "main"))!;
    const tree = (await w.git(["merge-tree", "--write-tree", feature, main])).split("\n")[0]!;
    const merged = await createCommit(r, { tree, parents: [feature, main], message: "Merge main into flat\n", author: TEST_AUTHOR });
    await w.git(["update-ref", "refs/heads/flat", merged, feature]);
    await w.branch("flat", { "flat-b.txt": "b\n" }, { message: "flat B", author: { name: "Bea Author", email: "bea@example.com" } });
    await w.branch("main", { "flat-main-2.txt": "m2\n" });
    const target = (await w.t.head(w.repo, "main"))!;

    const mr = await w.openMr("flat");
    expect(mr.commitCount).toBe(3); // A, the merge and B
    expect(mr.mergeability.methods).toContain("rebase");
    const reply = await merge(w, w.bob, mr.number, { method: "rebase" });
    expect(reply.status).toBe(200);
    const subjects = (await w.git(["log", "--format=%s|%an", `${target}..main`])).split("\n");
    expect(subjects).toEqual(["flat B|Bea Author", "flat A|Ann Author"]); // no merge commit, authors kept
    expect(await w.git(["rev-list", "--min-parents=2", `${target}..main`])).toBe("");
    for (const [file, content] of [["flat-a.txt", "a"], ["flat-b.txt", "b"], ["flat-main-1.txt", "m1"], ["flat-main-2.txt", "m2"]] as const) expect(await w.git(["show", `main:${file}`])).toBe(content);
  });

  test("rebase of commits that already sit on top of the target keeps them as they are", async () => {
    const head = await w.branch("rb-ff", { "rbff.txt": "1\n" });
    const mr = await w.openMr("rb-ff");
    const reply = await merge(w, w.bob, mr.number, { method: "rebase" });
    expect(reply.body.mergeCommitSha).toBe(head);
  });

  test("a change that conflicts reports the paths and cannot be merged or squashed", async () => {
    await w.branch("conf-base", { "conflict.txt": "1\n2\n3\n" });
    await w.branch("main", { "conflict.txt": "1\n2\n3\n" }, {}); // same content on main
    await w.branch("conf", { "conflict.txt": "1\nfeature\n3\n" });
    await w.branch("main", { "conflict.txt": "1\nmain\n3\n" });
    const mr = await w.openMr("conf");
    expect(mr.mergeability.status).toBe("conflict");
    expect(mr.mergeability.conflicts).toEqual(["conflict.txt"]);
    expect(mr.mergeability.methods).toEqual([]);
    expect(mr.mergeability.blockers.join(" ")).toContain("conflict.txt");
    for (const method of ["merge", "squash", "fast_forward", "rebase"]) {
      const reply = await merge(w, w.bob, mr.number, { method });
      expect([method, reply.status]).toEqual([method, 412]);
      expect(reply.body.error.details.blockers.length).toBeGreaterThan(0);
    }
    expect(mr.permissions.merge).toBe(true); // the caller may merge; the conflicts are what stands in the way
  });

  test("rebase can work where a merge conflicts (a commit that matches the target is dropped)", async () => {
    await w.branch("main", { "swap.txt": "1\n2\n3\n" });
    await w.branch("swap", { "swap.txt": "1\nT\n3\n" }, { message: "same as main will have" });
    await w.branch("swap", { "swap.txt": "1\nB\n3\n" }, { message: "then B" });
    await w.branch("main", { "swap.txt": "1\nT\n3\n" });
    const mr = await w.openMr("swap");
    expect(mr.mergeability.status).toBe("conflict");
    expect(mr.mergeability.methods).toEqual(["rebase"]);
    expect(mr.mergeability.blockers).toEqual([]);
    const target = (await w.t.head(w.repo, "main"))!;
    const reply = await merge(w, w.bob, mr.number, { method: "rebase" });
    expect(reply.status).toBe(200);
    expect(await w.git(["show", "main:swap.txt"])).toBe("1\nB\n3");
    expect((await w.git(["rev-list", "--count", `${target}..main`]))).toBe("1"); // the first commit became empty and was dropped
  });

  test("an unknown method is refused; a disabled one is a precondition failure", async () => {
    await w.branch("m-disabled", { "md.txt": "1\n" });
    const mr = await w.openMr("m-disabled");
    expect((await merge(w, w.bob, mr.number, { method: "octopus" })).status).toBe(400);
    w.t.ctx.db.query("UPDATE repositories SET merge_methods = ?, default_merge_method = 'squash' WHERE id = ?").run(JSON.stringify(["squash"]), w.repo.id);
    const detail = await w.changes(w.bob, "GET", `/${mr.number}`);
    expect(detail.body.mergeability.methods).toEqual(["squash"]);
    const refused = await merge(w, w.bob, mr.number, { method: "merge" });
    expect(refused.status).toBe(412);
    expect(refused.body.error.details.blockers.join(" ")).toContain("not enabled");
    const defaulted = await merge(w, w.bob, mr.number); // no body: the repository's default method
    expect(defaulted.status).toBe(200);
    expect(defaulted.body.mergeMethod).toBe("squash");
    w.t.ctx.db.query("UPDATE repositories SET merge_methods = ?, default_merge_method = 'merge' WHERE id = ?").run(JSON.stringify(["merge", "squash", "fast_forward", "rebase"]), w.repo.id);
  });

  test("expectedHeadSha: refused when the head moved on since the caller looked", async () => {
    const head = await w.branch("exp", { "exp.txt": "1\n" });
    const mr = await w.openMr("exp");
    const newHead = await w.branch("exp", { "exp2.txt": "2\n" });
    const stale = await merge(w, w.bob, mr.number, { expectedHeadSha: head });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toEqual({ headSha: newHead });
    const ok = await merge(w, w.bob, mr.number, { expectedHeadSha: newHead, method: "squash" });
    expect(ok.status).toBe(200);
  });

  test("deleting the source branch after merging a merge request", async () => {
    await w.branch("del-me", { "del.txt": "1\n" });
    const mr = await w.openMr("del-me");
    pushes.length = 0;
    const reply = await merge(w, w.bob, mr.number, { method: "squash", deleteSourceBranch: true });
    expect(reply.status).toBe(200);
    expect(await w.t.head(w.repo, "del-me")).toBeNull();
    expect(reply.body.sourceBranchExists).toBe(false);
    expect(pushes.map((p) => p.updates.map((u) => [u.ref, u.newSha === ZERO_SHA]))).toEqual([[["refs/heads/main", false]], [["refs/heads/del-me", true]]]);
    // The head ref survives, so the commits stay reachable.
    expect(await w.git(["rev-parse", `refs/merge-requests/${mr.number}/head`])).toBe(reply.body.headSha);

    const merged = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body.find((i: any) => i.type === "event" && i.event.kind === "merged");
    expect(merged.event.data).toEqual({ method: "squash", mergeCommitSha: reply.body.mergeCommitSha, sourceBranchDeleted: true });
  });

  test("a source branch that must stay is kept, and the merge goes ahead", async () => {
    // Protected branches, the default branch and branches that other open merge requests still need are not deleted.
    w.protect("keep-*");
    await w.branch("keep-me", { "keep.txt": "1\n" });
    const kept = await w.openMr("keep-me");
    const reply = await merge(w, w.bob, kept.number, { deleteSourceBranch: true });
    expect(reply.status).toBe(200);
    expect(reply.body.sourceBranchExists).toBe(true);
    expect(await w.t.head(w.repo, "keep-me")).not.toBeNull();

    await w.branch("shared-src", { "shared.txt": "1\n" });
    await w.branch("other-target", { "ot.txt": "1\n" });
    const first = await w.openMr("shared-src");
    const second = await w.openMr("shared-src", { targetBranch: "other-target" });
    const through = await merge(w, w.bob, first.number, { method: "squash", deleteSourceBranch: true });
    expect(through.status).toBe(200);
    expect(await w.t.head(w.repo, "shared-src")).not.toBeNull(); // the second request still needs it
    const event = (await w.changes(null, "GET", `/${first.number}/timeline`)).body.find((i: any) => i.type === "event" && i.event.kind === "merged");
    expect(event.event.data.sourceBranchDeleted).toBe(false);
    expect((await w.changes(null, "GET", `/${second.number}`)).body.sourceBranchExists).toBe(true);
  });

  test("merge requests stacked on a deleted source branch move to the branch it was merged into", async () => {
    await w.branch("stack-1", { "st1.txt": "1\n" });
    await w.branch("stack-2", { "st2.txt": "2\n" }, { from: "stack-1" });
    const lower = await w.openMr("stack-1");
    const upper = await w.openMr("stack-2", { targetBranch: "stack-1" });
    expect(upper).toMatchObject({ targetBranch: "stack-1", commitCount: 1 });
    expect((await merge(w, w.bob, lower.number, { method: "squash", deleteSourceBranch: true })).status).toBe(200);
    const moved = (await w.changes(null, "GET", `/${upper.number}`)).body;
    expect(moved).toMatchObject({ state: "open", targetBranch: "main" });
    expect(moved.mergeability.status).toBe("mergeable");
    const events = (await w.changes(null, "GET", `/${upper.number}/timeline`)).body.filter((i: any) => i.type === "event");
    expect(events.map((i: any) => [i.event.kind, i.event.actor.handle, i.event.data])).toEqual([["target_changed", "bob", { from: "stack-1", to: "main" }]]);
  });

  test("two merges at the same time are serialized: both land", async () => {
    await w.branch("par1", { "par1.txt": "1\n" });
    await w.branch("par2", { "par2.txt": "2\n" });
    const one = await w.openMr("par1");
    const two = await w.openMr("par2");
    const [a, b] = await Promise.all([merge(w, w.bob, one.number, { method: "merge" }), merge(w, w.erin, two.number, { method: "merge" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await w.git(["show", "main:par1.txt"])).toBe("1");
    expect(await w.git(["show", "main:par2.txt"])).toBe("2");
  });

  test("the target moving between checking and publishing is a conflict, and nothing is merged", async () => {
    await w.branch("race", { "race.txt": "1\n" });
    const mr = await w.openMr("race");
    const git = w.t.ctx.repos.git;
    const original = git.run.bind(git);
    let hooked = false;
    git.run = (async (args: string[], opts: any) => {
      if (!hooked && args[0] === "update-ref" && args.includes("refs/heads/main") && !args.includes("-d")) {
        hooked = true;
        await w.t.commit(w.repo, { branch: "main", files: { "intruder.txt": "x\n" }, emit: false });
      }
      return original(args, opts);
    }) as typeof git.run;
    try {
      const reply = await merge(w, w.bob, mr.number, { method: "merge" });
      expect(reply.status).toBe(409);
      expect(reply.body.error.message).toContain("updated");
    } finally {
      git.run = original as typeof git.run;
    }
    expect((await w.changes(null, "GET", `/${mr.number}`)).body.state).toBe("open");
    expect((await merge(w, w.bob, mr.number, { method: "merge" })).status).toBe(200);
  });
});

describe("who may merge, and what blocks it", () => {
  let w: World;

  beforeAll(async () => {
    w = await world();
  });
  afterAll(() => w.cleanup());

  test("anonymous callers are asked to sign in, readers and strangers are refused", async () => {
    await w.branch("perm", { "perm.txt": "1\n" });
    const mr = await w.openMr("perm");
    expect((await merge(w, null, mr.number)).status).toBe(401);
    expect((await merge(w, w.carol, mr.number)).status).toBe(403);
    expect((await merge(w, w.dave, mr.number)).status).toBe(403);
    const anonymous = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(anonymous.permissions).toEqual({ merge: false, edit: false, close: false, comment: false, review: false, pushToSource: false });
    expect(anonymous.mergeability.blockers).toEqual(["Sign in to merge."]);
    const reader = (await w.changes(w.carol, "GET", `/${mr.number}`)).body;
    expect(reader.permissions).toEqual({ merge: false, edit: false, close: false, comment: true, review: true, pushToSource: false });
    expect(reader.mergeability.blockers.join(" ")).toContain("requires the write role");
    expect((await w.changes(w.dave, "GET", `/${mr.number}`)).body.permissions).toMatchObject({ merge: false, comment: true, review: true });
  });

  test("a token without the write scope cannot merge, comment, review or edit, whatever its owner may do", async () => {
    const readOnly = w.t.user({ name: "Token", handle: "tokenuser", scopes: ["read"] });
    w.t.collaborator(w.repo, readOnly, "admin");
    const reply = await merge(w, readOnly, 1);
    expect(reply.status).toBe(403);
    expect(reply.body.error.message).toContain("write scope");
    expect((await w.changes(readOnly, "POST", "/1/comments", { body: "x" })).status).toBe(403);
    expect((await w.changes(readOnly, "POST", "/1/reviews", { state: "commented", body: "x" })).status).toBe(403);
    expect((await w.changes(readOnly, "PATCH", "/1", { title: "x" })).status).toBe(403);
    expect((await w.changes(readOnly, "POST", "", { title: "x", sourceBranch: "perm" })).status).toBe(403);
    expect((await w.changes(readOnly, "GET", "/1")).status).toBe(200);
  });

  test("a branch rule can require a higher role to merge", async () => {
    w.protect("guarded", { mergeRole: "maintain" });
    await w.branch("guarded", { "g.txt": "1\n" }, { from: "main" });
    await w.branch("to-guarded", { "tg.txt": "1\n" });
    const mr = await w.openMr("to-guarded", { targetBranch: "guarded" });
    expect(mr.protection).toEqual({ pattern: "guarded", requiredApprovals: 0, mergeRole: "maintain", requiredStatusChecks: [] });
    expect(mr.permissions.merge).toBe(false); // bob wrote it, but merging into "guarded" needs maintain
  });

  test("…which a plain writer then lacks", async () => {
    const mr = (await w.changes(null, "GET", "?state=open")).body.items.find((i: any) => i.targetBranch === "guarded");
    const bobView = (await w.changes(w.bob, "GET", `/${mr.number}`)).body;
    expect(bobView.permissions.merge).toBe(false);
    expect(bobView.mergeability.blockers.join(" ")).toContain("requires the maintain role");
    expect((await merge(w, w.bob, mr.number)).status).toBe(403);
    expect((await merge(w, w.alice, mr.number, { method: "squash" })).status).toBe(200);
  });

  test("required approvals: only people with write count, not the author; each blocks until met", async () => {
    w.protect("release", { requiredApprovals: 2 });
    await w.branch("release", { "rel.txt": "1\n" }, { from: "main" });
    await w.branch("needs-review", { "nr.txt": "1\n" });
    const mr = await w.openMr("needs-review", { targetBranch: "release" });
    expect(mr.protection).toEqual({ pattern: "release", requiredApprovals: 2, mergeRole: "write", requiredStatusChecks: [] });
    expect(mr.mergeability.blockers.join(" ")).toContain("requires 2 approvals");
    const refused = await merge(w, w.bob, mr.number);
    expect(refused.status).toBe(412);
    expect(refused.body.error.details.blockers.join(" ")).toContain("requires 2 approvals");

    const review = (user: any, state: string) => w.changes(user, "POST", `/${mr.number}/reviews`, { state });
    expect((await review(w.carol, "approved")).status).toBe(201); // read only: recorded, not counted
    expect((await w.changes(null, "GET", `/${mr.number}`)).body.approvals).toBe(0);
    expect((await review(w.bob, "approved")).status).toBe(403); // the author
    expect((await review(w.erin, "approved")).status).toBe(201);
    let detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail.approvals).toBe(1);
    expect(detail.reviewers.approved.map((u: any) => u.handle)).toEqual(["erin"]);
    expect(detail.mergeability.blockers.join(" ")).toContain("has 1");
    expect((await merge(w, w.bob, mr.number)).status).toBe(412);
    expect((await review(w.alice, "approved")).status).toBe(201);
    detail = (await w.changes(w.bob, "GET", `/${mr.number}`)).body;
    expect(detail.approvals).toBe(2);
    expect(detail.mergeability.blockers).toEqual([]);
    expect((await merge(w, w.bob, mr.number, { method: "squash" })).status).toBe(200);
  });

  test("new commits dismiss approvals when the rule says so, and keep them when it does not", async () => {
    w.protect("strict", { requiredApprovals: 1, dismissStaleApprovals: true });
    w.protect("lenient", { requiredApprovals: 1, dismissStaleApprovals: false });
    await w.branch("strict", { "st.txt": "1\n" }, { from: "main" });
    await w.branch("lenient", { "le.txt": "1\n" }, { from: "main" });
    await w.branch("dismiss-a", { "da.txt": "1\n" });
    await w.branch("dismiss-b", { "db.txt": "1\n" });
    const a = await w.openMr("dismiss-a", { targetBranch: "strict" });
    const b = await w.openMr("dismiss-b", { targetBranch: "lenient" });
    for (const mr of [a, b]) expect((await w.changes(w.erin, "POST", `/${mr.number}/reviews`, { state: "approved" })).status).toBe(201);
    expect((await w.changes(null, "GET", `/${a.number}`)).body.approvals).toBe(1);

    await w.branch("dismiss-a", { "da2.txt": "2\n" });
    await w.branch("dismiss-b", { "db2.txt": "2\n" });
    const strict = (await w.changes(w.bob, "GET", `/${a.number}`)).body;
    const lenient = (await w.changes(w.bob, "GET", `/${b.number}`)).body;
    expect(strict.approvals).toBe(0);
    expect(lenient.approvals).toBe(1);
    expect(strict.mergeability.blockers.join(" ")).toContain("requires 1 approval");
    expect(lenient.mergeability.blockers).toEqual([]);
    const items = (await w.changes(null, "GET", `/${a.number}/timeline`)).body;
    expect(items.find((i: any) => i.type === "review").review.dismissed).toBe(true);
    const kinds = items.filter((i: any) => i.type === "event").map((i: any) => i.event.kind);
    expect(kinds).toEqual(["pushed", "review_dismissed"]);
    expect((await w.changes(null, "GET", `/${b.number}/timeline`)).body.find((i: any) => i.type === "review").review.dismissed).toBe(false);
    // Approving again, on the new head, counts.
    expect((await w.changes(w.erin, "POST", `/${a.number}/reviews`, { state: "approved" })).status).toBe(201);
    expect((await w.changes(null, "GET", `/${a.number}`)).body.approvals).toBe(1);
  });

  test("a reviewer's latest decisive review counts: changes requested replaces an approval", async () => {
    await w.branch("flip", { "flip.txt": "1\n" });
    const mr = await w.openMr("flip");
    const review = (user: any, state: string, body?: string) => w.changes(user, "POST", `/${mr.number}/reviews`, { state, body });
    await review(w.erin, "approved");
    expect((await w.changes(null, "GET", `/${mr.number}`)).body.approvals).toBe(1);
    await review(w.erin, "changes_requested", "Please fix");
    let detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail.approvals).toBe(0);
    expect(detail.reviewers.changesRequested.map((u: any) => u.handle)).toEqual(["erin"]);
    await review(w.erin, "commented", "Just a remark"); // comments do not change the verdict
    detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail.reviewers.changesRequested.map((u: any) => u.handle)).toEqual(["erin"]);
    await review(w.erin, "approved");
    detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail.reviewers).toMatchObject({ approved: [{ handle: "erin" }], changesRequested: [] });
  });

  test("a push role of nobody does not stop merging", async () => {
    w.protect("nopush", { pushRole: "nobody" });
    await w.branch("nopush", { "np.txt": "1\n" }, { from: "main" });
    await w.branch("to-nopush", { "tnp.txt": "1\n" });
    const mr = await w.openMr("to-nopush", { targetBranch: "nopush" });
    const reply = await merge(w, w.bob, mr.number, { method: "merge" });
    expect(reply.status).toBe(200);
    expect(await w.git(["show", "nopush:tnp.txt"])).toBe("1");
  });

  test("drafts, deleted sources, deleted targets and archived repositories cannot be merged", async () => {
    await w.branch("draft-src", { "d.txt": "1\n" });
    const draft = await w.openMr("draft-src", { draft: true });
    const refused = await merge(w, w.bob, draft.number);
    expect(refused.status).toBe(412);
    expect(refused.body.error.details.blockers.join(" ")).toContain("draft");
    expect((await w.changes(w.bob, "PATCH", `/${draft.number}`, { draft: false })).status).toBe(200);

    await w.git(["update-ref", "-d", "refs/heads/draft-src"]);
    const sourceGone = await w.changes(w.bob, "GET", `/${draft.number}`);
    expect(sourceGone.body.mergeability.status).toBe("source_missing");
    expect(sourceGone.body.sourceBranchExists).toBe(false);
    expect(sourceGone.body.mergeability.blockers.join(" ")).toContain("no longer exists");
    expect((await merge(w, w.bob, draft.number)).status).toBe(412);
    // The branch can be restored from the head ref, which makes the change mergeable again.
    await w.git(["update-ref", "refs/heads/draft-src", sourceGone.body.headSha]);
    expect((await w.changes(w.bob, "GET", `/${draft.number}`)).body.mergeability.status).toBe("mergeable");

    await w.branch("tgt", { "t.txt": "1\n" }, { from: "main" });
    await w.branch("to-tgt", { "tt.txt": "1\n" });
    const target = await w.openMr("to-tgt", { targetBranch: "tgt" });
    await w.git(["update-ref", "-d", "refs/heads/tgt"]);
    const targetGone = (await w.changes(w.bob, "GET", `/${target.number}`)).body;
    expect(targetGone.mergeability.status).toBe("target_missing");
    expect(targetGone.mergeability.blockers.join(" ")).toContain("target branch tgt no longer exists");
    expect((await merge(w, w.bob, target.number)).status).toBe(412);

    w.t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), w.repo.id);
    try {
      expect((await merge(w, w.alice, draft.number)).status).toBe(403);
      const archived = (await w.changes(w.alice, "GET", `/${draft.number}`)).body;
      expect(archived.mergeability.blockers.join(" ")).toContain("archived");
      expect(archived.permissions).toMatchObject({ merge: false, edit: false, comment: false });
    } finally {
      w.t.ctx.db.query("UPDATE repositories SET archived_at = NULL WHERE id = ?").run(w.repo.id);
    }
  });

  test("a source that was rewritten into an unrelated history shows it and cannot be merged", async () => {
    await w.branch("rewritten", { "rw.txt": "1\n" });
    const mr = await w.openMr("rewritten");
    await w.orphan("rewritten");
    const detail = (await w.changes(w.bob, "GET", `/${mr.number}`)).body;
    expect(detail.mergeability).toMatchObject({ status: "conflict", methods: [], conflicts: [] });
    expect(detail.mergeability.blockers.join(" ")).toContain("no common history");
    const refused = await merge(w, w.bob, mr.number);
    expect(refused.status).toBe(412);
    expect(refused.body.error.message).toContain("no common history");
  });

  test("approvals only count from people who are still allowed to give them", async () => {
    w.protect("needs-one", { requiredApprovals: 1 });
    await w.branch("needs-one", { "n1.txt": "1\n" }, { from: "main" });
    await w.branch("approved-by-erin", { "abe.txt": "1\n" });
    const mr = await w.openMr("approved-by-erin", { targetBranch: "needs-one" });
    expect((await w.changes(w.erin, "POST", `/${mr.number}/reviews`, { state: "approved" })).status).toBe(201);
    expect((await w.changes(w.bob, "GET", `/${mr.number}`)).body.approvals).toBe(1);
    // Demoted to read: the approval stops counting. Promoted again, it counts again.
    w.t.collaborator(w.repo, w.erin, "read");
    expect((await w.changes(w.bob, "GET", `/${mr.number}`)).body.approvals).toBe(0);
    expect((await merge(w, w.bob, mr.number)).status).toBe(412);
    w.t.collaborator(w.repo, w.erin, "write");
    expect((await w.changes(w.bob, "GET", `/${mr.number}`)).body.approvals).toBe(1);
    // A disabled account's approval does not count either.
    w.t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(w.erin.user.id);
    expect((await w.changes(w.bob, "GET", `/${mr.number}`)).body.approvals).toBe(0);
    w.t.ctx.db.query("UPDATE users SET status = 'active' WHERE id = ?").run(w.erin.user.id);
    expect((await merge(w, w.bob, mr.number, { method: "squash" })).status).toBe(200);
  });

  test("nothing to merge once the target contains the head", async () => {
    const head = await w.branch("contained", { "c.txt": "1\n" });
    const mr = await w.openMr("contained");
    // Land the same commits on main by other means, without telling the server (no push event).
    await w.git(["update-ref", "refs/heads/main", head]);
    const detail = (await w.changes(w.bob, "GET", `/${mr.number}`)).body;
    expect(detail.mergeability.status).toBe("up_to_date");
    expect(detail.mergeability.methods).toEqual([]);
    expect(detail.mergeability.blockers.join(" ")).toContain("nothing to merge");
    expect((await merge(w, w.bob, mr.number)).status).toBe(412);
  });
});
