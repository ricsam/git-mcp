import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { deleteRepository } from "../repos-core";
import { type World, world } from "./testing";

describe("pull requests from forks", () => {
  let w: World;
  let daveFork: Awaited<ReturnType<World["fork"]>>;

  beforeAll(async () => {
    w = await world();
    daveFork = await w.fork(w.dave);
  });
  afterAll(() => w.cleanup());

  test("anyone who can read a public repository opens one from their fork", async () => {
    const head = await w.branch("fix", { "fix.txt": "fixed\n" }, { repo: daveFork, message: "Fix it" });
    const reply = await w.changes(w.dave, "POST", "", { title: "Fix it", body: "Please merge", sourceRepo: "dave/demo", sourceBranch: "fix" });
    expect(reply.status).toBe(201);
    expect(reply.body).toMatchObject({
      number: 1,
      kind: "pull_request",
      title: "Fix it",
      state: "open",
      headSha: head,
      baseSha: w.base,
      headRef: "refs/pull/1/head",
      sourceBranch: "fix",
      targetBranch: "main",
      sourceRepo: { fullName: "dave/demo", id: daveFork.id },
      author: { handle: "dave" },
      commitCount: 1,
      changedFiles: 1,
      sourceBranchExists: true,
    });
    expect(reply.body.mergeability).toMatchObject({ status: "mergeable", blockers: [expect.stringContaining("requires the write role")] });
    expect(reply.body.permissions).toEqual({ merge: false, edit: true, close: true, comment: true, review: true, pushToSource: true });
    // The commits were fetched into the target repository under the pull request's head ref.
    expect(await w.git(["rev-parse", "refs/pull/1/head"])).toBe(head);
    // The maintainers see the same change with their own permissions.
    const owner = (await w.changes(w.alice, "GET", "/1")).body;
    expect(owner.permissions).toEqual({ merge: true, edit: true, close: true, comment: true, review: true, pushToSource: false });
    expect(owner.mergeability.blockers).toEqual([]);
    expect((await w.changes(null, "GET", "/1")).body.sourceRepo.fullName).toBe("dave/demo");
  });

  test("they share one number sequence with merge requests, and filter by kind", async () => {
    await w.branch("mr-branch", { "mr.txt": "1\n" });
    const mr = await w.openMr("mr-branch");
    expect(mr.number).toBe(2);
    const prs = (await w.changes(null, "GET", "?kind=pull_request")).body.items;
    expect(prs.map((i: any) => [i.number, i.kind])).toEqual([[1, "pull_request"]]);
    const mrs = (await w.changes(null, "GET", "?kind=merge_request")).body.items;
    expect(mrs.map((i: any) => [i.number, i.kind])).toEqual([[2, "merge_request"]]);
    expect((await w.changes(null, "GET", "")).body.items.map((i: any) => i.number)).toEqual([2, 1]);
  });

  test("a stranger cannot open a merge request; opening a pull request needs a readable source in the same network", async () => {
    await w.branch("stranger", { "s.txt": "1\n" });
    const mr = await w.changes(w.dave, "POST", "", { title: "x", sourceBranch: "stranger" });
    expect(mr.status).toBe(403);
    expect(mr.body.error.message).toContain("pull request");
    expect((await w.changes(null, "POST", "", { title: "x", sourceBranch: "stranger" })).status).toBe(401);

    // A fork that is private to its owner is a 404 to everybody else, however it is addressed.
    const bobFork = await w.fork(w.bob, "private");
    await w.branch("bob-branch", { "bob.txt": "1\n" }, { repo: bobFork });
    const hidden = await w.changes(w.dave, "POST", "", { title: "x", sourceRepo: "bob/demo", sourceBranch: "bob-branch" });
    expect(hidden.status).toBe(404);
    const missing = await w.changes(w.dave, "POST", "", { title: "x", sourceRepo: "bob/does-not-exist", sourceBranch: "bob-branch" });
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe(hidden.body.error.message);

    // A repository outside the fork network is refused, even though it can be read.
    const other = await w.t.repo({ owner: w.erin, name: "unrelated", visibility: "public", init: true });
    await w.branch("u", { "u.txt": "1\n" }, { repo: other, from: "main" });
    const unrelated = await w.changes(w.erin, "POST", "", { title: "x", sourceRepo: "erin/unrelated", sourceBranch: "u" });
    expect(unrelated.status).toBe(400);
    expect(unrelated.body.error.message).toContain("fork");

    expect((await w.changes(w.dave, "POST", "", { title: "x", sourceRepo: "dave", sourceBranch: "fix" })).status).toBe(400);
    expect((await w.changes(w.dave, "POST", "", { title: "x", sourceRepo: "dave/demo", sourceBranch: "nope" })).status).toBe(400);
  });

  test("a pull request can come from a sibling fork, and from the upstream into a fork", async () => {
    const carolFork = await w.fork(w.carol);
    await w.branch("sibling", { "sib.txt": "1\n" }, { repo: carolFork });
    const pr = await w.openPr(carolFork, w.carol, "sibling");
    expect(pr.kind).toBe("pull_request");
    expect(pr.sourceRepo.fullName).toBe("carol/demo");

    // The other direction: a pull request against dave's fork from the upstream repository.
    await w.branch("upstream-only", { "up.txt": "1\n" });
    const reverse = await w.call(w.dave, "POST", "/api/repos/dave/demo/changes", { title: "Sync", sourceRepo: "alice/demo", sourceBranch: "upstream-only", targetBranch: "main" });
    expect(reverse.status).toBe(201);
    expect(reverse.body).toMatchObject({ kind: "pull_request", number: 1, headRef: "refs/pull/1/head", sourceRepo: { fullName: "alice/demo" } });
    // …and it is listed on the fork, not on the upstream.
    const forkList = (await w.call(null, "GET", "/api/repos/dave/demo/changes")).body.items;
    expect(forkList.map((i: any) => i.title)).toEqual(["Sync"]);
    expect((await w.changes(null, "GET", "")).body.items.map((i: any) => i.title)).not.toContain("Sync");
  });

  test("pushes to the fork's branch update the pull request", async () => {
    const before = (await w.changes(null, "GET", "/1")).body;
    const newHead = await w.branch("fix", { "fix2.txt": "more\n" }, { repo: daveFork, message: "More fixes" });
    const after = (await w.changes(null, "GET", "/1")).body;
    expect(after.headSha).toBe(newHead);
    expect(after.commitCount).toBe(2);
    expect(await w.git(["rev-parse", "refs/pull/1/head"])).toBe(newHead);
    const pushed = (await w.changes(null, "GET", "/1/timeline")).body.find((i: any) => i.type === "event" && i.event.kind === "pushed");
    expect(pushed.event.data).toEqual({ before: before.headSha, after: newHead, commits: 1, forced: false });
    expect((await w.changes(null, "GET", "/1/commits")).body.map((c: any) => c.subject)).toEqual(["Fix it", "More fixes"]);
  });

  test("people with read access can comment and review; the author cannot approve their own", async () => {
    expect((await w.changes(w.carol, "POST", "/1/comments", { body: "Looks good" })).status).toBe(201);
    expect((await w.changes(w.carol, "POST", "/1/reviews", { state: "commented", body: "Some thoughts" })).status).toBe(201);
    expect((await w.changes(w.dave, "POST", "/1/reviews", { state: "approved" })).status).toBe(403); // the author
  });

  test("merging a pull request: the maintainer merges, the message names the fork", async () => {
    const forkHead = (await w.changes(null, "GET", "/1")).body.headSha;
    expect((await w.changes(w.dave, "POST", "/1/merge", {})).status).toBe(403);
    const reply = await w.changes(w.alice, "POST", "/1/merge", { method: "merge", deleteSourceBranch: true });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ state: "merged", mergedBy: { handle: "alice" }, kind: "pull_request" });
    const message = await w.git(["log", "-1", "--format=%B", reply.body.mergeCommitSha]);
    expect(message).toBe("Merge pull request #1 from dave/demo:fix\n\nFix it");
    expect(await w.git(["show", "main:fix.txt"])).toBe("fixed");
    // deleteSourceBranch applies to merge requests only: the fork keeps its branch.
    expect(await w.t.head(daveFork, "fix")).toBe(forkHead);
    // Later pushes to the fork do not touch the merged pull request.
    await w.branch("fix", { "fix3.txt": "x\n" }, { repo: daveFork });
    expect((await w.changes(null, "GET", "/1")).body.headSha).toBe(forkHead);
  });

  test("the fork's branch deleted: the pull request stays open and says so; restoring it brings the head back", async () => {
    await w.branch("temp", { "temp.txt": "1\n" }, { repo: daveFork });
    const pr = await w.openPr(daveFork, w.dave, "temp");
    const head = pr.headSha;
    await w.git(["update-ref", "-d", "refs/heads/temp"], daveFork);
    await w.t.ctx.events.emit("push", { repoId: daveFork.id, actorId: w.dave.user.id, updates: [{ ref: "refs/heads/temp", oldSha: head, newSha: "0".repeat(40) }], source: "push" });
    const gone = (await w.changes(null, "GET", `/${pr.number}`)).body;
    expect(gone).toMatchObject({ state: "open", sourceBranchExists: false, headSha: head });
    expect(gone.mergeability.status).toBe("source_missing");
    const events = (await w.changes(null, "GET", `/${pr.number}/timeline`)).body.filter((i: any) => i.type === "event").map((i: any) => [i.event.kind, i.event.data]);
    expect(events).toEqual([["source_deleted", { branch: "temp" }]]);
    // The head ref still holds the commits.
    expect(await w.git(["rev-parse", `refs/pull/${pr.number}/head`])).toBe(head);
    expect((await w.changes(w.alice, "POST", `/${pr.number}/merge`, {})).status).toBe(412);

    // Pushing the branch again (here with a new commit) brings the pull request back to life.
    const restored = await w.t.commit(daveFork, { branch: "temp", from: head, files: { "temp2.txt": "2\n" } });
    const back = (await w.changes(null, "GET", `/${pr.number}`)).body;
    expect(back).toMatchObject({ headSha: restored, sourceBranchExists: true, state: "open" });
    expect(back.mergeability.status).toBe("mergeable");
    const kinds = (await w.changes(null, "GET", `/${pr.number}/timeline`)).body.filter((i: any) => i.type === "event").map((i: any) => i.event.kind);
    expect(kinds).toEqual(["source_deleted", "pushed"]);
  });

  test("a deleted fork leaves its pull requests with their last head", async () => {
    const eve = w.t.user({ name: "Eve", handle: "eve" });
    const eveFork = await w.fork(eve);
    const head = await w.branch("eve-fix", { "eve.txt": "1\n" }, { repo: eveFork });
    const pr = await w.openPr(eveFork, eve, "eve-fix");
    await deleteRepository(w.t.ctx, eveFork, eve.user.id);
    await w.settle();
    const detail = (await w.changes(w.alice, "GET", `/${pr.number}`)).body;
    expect(detail).toMatchObject({ state: "open", sourceRepo: null, sourceBranch: "eve-fix", sourceBranchExists: false, headSha: head, commitCount: 1 });
    expect(detail.mergeability.status).toBe("source_missing");
    expect(detail.permissions.pushToSource).toBe(false);
    expect((await w.changes(w.alice, "GET", `/${pr.number}/diff`)).body.files.map((f: any) => f.path)).toEqual(["eve.txt"]);
    expect((await w.changes(w.alice, "GET", `/${pr.number}/commits`)).body.length).toBe(1);
    const kinds = (await w.changes(null, "GET", `/${pr.number}/timeline`)).body.filter((i: any) => i.type === "event").map((i: any) => i.event.kind);
    expect(kinds).toEqual(["source_deleted"]);
    expect(await w.git(["rev-parse", `refs/pull/${pr.number}/head`])).toBe(head);
    // It can still be read in lists, and closed.
    expect((await w.changes(null, "GET", "")).body.items.find((i: any) => i.number === pr.number).sourceRepo).toBeNull();
    expect((await w.changes(w.alice, "PATCH", `/${pr.number}`, { state: "closed" })).body.state).toBe("closed");
  });
});

describe("private repositories do not leak through pull requests", () => {
  let w: World;
  let secret: Awaited<ReturnType<World["t"]["repo"]>>;

  beforeAll(async () => {
    w = await world();
    secret = await w.t.repo({ owner: w.alice, name: "secret", visibility: "private", init: true });
    w.t.collaborator(secret, w.bob, "read");
  });
  afterAll(() => w.cleanup());

  const secretApi = "/api/repos/alice/secret";

  test("a private target is invisible to people without access, in every route", async () => {
    const bobFork = await w.t.repo({ owner: w.bob, name: "secret", visibility: "private", forkOf: secret });
    await w.t.commit(bobFork, { branch: "idea", from: "main", files: { "idea.txt": "1\n" } });
    const opened = await w.call(w.bob, "POST", `${secretApi}/changes`, { title: "Idea", sourceRepo: "bob/secret", sourceBranch: "idea" });
    expect(opened.status).toBe(201);
    const number = opened.body.number;

    for (const [method, suffix] of [["GET", ""], ["GET", `/${number}`], ["GET", `/${number}/commits`], ["GET", `/${number}/diff`], ["GET", `/${number}/timeline`], ["GET", `/${number}/comments`]] as const) {
      for (const who of [null, w.dave, w.carol]) {
        const reply = await w.call(who, method, `${secretApi}/changes${suffix}`);
        expect([method, suffix, who?.user.handle ?? "anonymous", reply.status]).toEqual([method, suffix, who?.user.handle ?? "anonymous", 404]);
        expect(reply.body.error.message).toBe("Repository not found");
      }
    }
    const create = await w.call(w.dave, "POST", `${secretApi}/changes`, { title: "x", sourceRepo: "dave/secret", sourceBranch: "x" });
    expect(create.status).toBe(404);
    const writes: [string, string, object][] = [
      ["POST", `/${number}/comments`, { body: "hi" }],
      ["POST", `/${number}/reviews`, { state: "approved" }],
      ["POST", `/${number}/merge`, {}],
      ["PATCH", `/${number}`, { title: "x" }],
    ];
    for (const [method, suffix, body] of writes) expect((await w.call(w.dave, method, `${secretApi}/changes${suffix}`, body)).status).toBe(404);

    // Bob (read on the target) sees his pull request, and so does the owner.
    expect((await w.call(w.bob, "GET", `${secretApi}/changes`)).body.items.length).toBe(1);
    expect((await w.call(w.alice, "GET", `${secretApi}/changes`)).body.items.length).toBe(1);
  });

  test("a pull request from a private fork does not show the fork's name to people who cannot read it", async () => {
    // alice/demo is public; erin's fork of it is made private afterwards.
    const erinFork = await w.fork(w.erin);
    await w.branch("hush", { "hush.txt": "1\n" }, { repo: erinFork });
    const pr = await w.openPr(erinFork, w.erin, "hush");
    expect(pr.sourceRepo.fullName).toBe("erin/demo");
    w.t.ctx.db.query("UPDATE repositories SET visibility = 'private' WHERE id = ?").run(erinFork.id);
    for (const who of [null, w.dave, w.bob]) {
      const listed = (await w.changes(who, "GET", "")).body.items.find((i: any) => i.number === pr.number);
      expect(listed.sourceRepo).toBeNull();
      expect(listed.sourceBranch).toBe("hush"); // the branch name is part of the public change
      const detail = (await w.changes(who, "GET", `/${pr.number}`)).body;
      expect(detail.sourceRepo).toBeNull();
      expect(JSON.stringify(detail)).not.toContain("erin/demo");
    }
    const own = (await w.changes(w.erin, "GET", `/${pr.number}`)).body;
    expect(own.sourceRepo.fullName).toBe("erin/demo");
    // Their read access to the target is all they need to keep working with it; the change itself is still public.
    expect((await w.changes(null, "GET", `/${pr.number}/diff`)).status).toBe(200);
  });

  test("a fork's own list shows only what targets the fork", async () => {
    const forkOfSecret = await w.t.repo({ owner: w.carol, name: "mine", visibility: "private", forkOf: secret });
    w.t.collaborator(secret, w.carol, "read");
    expect((await w.call(w.carol, "GET", `/api/repos/carol/mine/changes?state=all`)).body.items).toEqual([]);
    expect(forkOfSecret.id).toBeString();
    expect((await w.call(w.dave, "GET", `/api/repos/carol/mine/changes`)).status).toBe(404);
  });
});
