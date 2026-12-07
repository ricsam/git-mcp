import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type World, world } from "./testing";

describe("merge requests: open, read, list, edit", () => {
  let w: World;
  let feature: string;

  beforeAll(async () => {
    w = await world();
    feature = await w.branch("feature", { "a.txt": "a\n", "dir/b.txt": "b\n" }, { message: "Add a and b" });
  });
  afterAll(() => w.cleanup());

  test("opening one numbers it, records the head and writes the head ref", async () => {
    const reply = await w.changes(w.bob, "POST", "", { title: "Add a", body: "Adds a.txt", sourceBranch: "feature" });
    expect(reply.status).toBe(201);
    expect(reply.body).toMatchObject({
      number: 1,
      kind: "merge_request",
      title: "Add a",
      body: "Adds a.txt",
      state: "open",
      draft: false,
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: feature,
      baseSha: w.base,
      headRef: "refs/merge-requests/1/head",
      commitCount: 1,
      changedFiles: 2,
      approvals: 0,
      commentCount: 0,
      author: { handle: "bob" },
      sourceRepo: { fullName: "alice/demo" },
      sourceBranchExists: true,
      mergeCommitSha: null,
      mergeMethod: null,
      mergedBy: null,
      closedBy: null,
      protection: null,
    });
    expect(reply.body.mergeability).toEqual({
      status: "mergeable",
      conflicts: [],
      methods: ["merge", "squash", "fast_forward", "rebase"],
      blockers: [],
      targetSha: w.base,
      headSha: feature,
    });
    expect(reply.body.permissions).toEqual({ merge: true, edit: true, close: true, comment: true, review: true, pushToSource: true });
    expect(reply.body.reviewers).toEqual({ approved: [], changesRequested: [] });
    expect(await w.git(["rev-parse", "refs/merge-requests/1/head"])).toBe(feature);
  });

  test("the sequence of numbers is per target repository and counts up", async () => {
    await w.branch("second", { "s.txt": "s\n" });
    const second = await w.openMr("second", { as: w.erin });
    expect(second.number).toBe(2);
    const next = (w.t.ctx.db.query("SELECT next_change_number AS n FROM repositories WHERE id = ?").get(w.repo.id) as { n: number }).n;
    expect(next).toBe(3);
  });

  test("a second open merge request for the same branches is a conflict that names the first", async () => {
    const reply = await w.changes(w.bob, "POST", "", { title: "Again", sourceBranch: "feature" });
    expect(reply.status).toBe(409);
    expect(reply.body.error.code).toBe("conflict");
    expect(reply.body.error.details).toMatchObject({ number: 1 });
  });

  test("the list is newest first, paginated, and filterable", async () => {
    const all = await w.changes(null, "GET", "?state=all");
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: any) => i.number)).toEqual([2, 1]);
    expect(all.body.nextCursor).toBeNull();
    expect(all.body.items[0]).toMatchObject({ kind: "merge_request", title: "Merge second", author: { handle: "erin" }, sourceRepo: { fullName: "alice/demo" } });

    const page1 = await w.changes(null, "GET", "?limit=1");
    expect(page1.body.items.map((i: any) => i.number)).toEqual([2]);
    expect(page1.body.nextCursor).toBeString();
    const page2 = await w.changes(null, "GET", `?limit=1&cursor=${page1.body.nextCursor}`);
    expect(page2.body.items.map((i: any) => i.number)).toEqual([1]);
    expect(page2.body.nextCursor).toBeNull();

    expect((await w.changes(null, "GET", "?author=bob")).body.items.map((i: any) => i.number)).toEqual([1]);
    expect((await w.changes(null, "GET", "?author=nobody")).body.items).toEqual([]);
    expect((await w.changes(null, "GET", "?q=add")).body.items.map((i: any) => i.number)).toEqual([1]);
    expect((await w.changes(null, "GET", "?q=%232")).body.items.map((i: any) => i.number)).toEqual([2]);
    expect((await w.changes(null, "GET", "?kind=pull_request")).body.items).toEqual([]);
    expect((await w.changes(null, "GET", "?state=merged")).body.items).toEqual([]);
    expect((await w.changes(null, "GET", "?state=bogus")).status).toBe(400);
    expect((await w.changes(null, "GET", "?cursor=garbage")).status).toBe(400);
  });

  test("commits and diff of a change", async () => {
    const commits = await w.changes(null, "GET", "/1/commits");
    expect(commits.status).toBe(200);
    expect(commits.body.map((c: any) => [c.sha, c.subject])).toEqual([[feature, "Add a and b"]]);
    const diff = await w.changes(null, "GET", "/1/diff");
    expect(diff.body.stats).toEqual({ files: 2, additions: 2, deletions: 0 });
    expect(diff.body.files.map((f: any) => f.path).sort()).toEqual(["a.txt", "dir/b.txt"]);
    const one = await w.changes(null, "GET", "/1/diff?path=dir/b.txt");
    expect(one.body.files.map((f: any) => f.path)).toEqual(["dir/b.txt"]);
    expect(one.body.files[0].hunks[0].lines[0]).toMatchObject({ type: "add", newLine: 1, content: "b" });
    expect((await w.changes(null, "GET", "/1/diff?path=README.md")).status).toBe(404);
    expect((await w.changes(null, "GET", "/1/diff?path=../x")).status).toBe(400);
  });

  test("the author edits title, description, draft state; others with only write cannot", async () => {
    const edited = await w.changes(w.bob, "PATCH", "/1", { title: "Add a (v2)", body: "Better text", draft: true });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ title: "Add a (v2)", body: "Better text", draft: true });
    expect(edited.body.mergeability.blockers.join(" ")).toContain("draft");
    const ready = await w.changes(w.bob, "PATCH", "/1", { draft: false });
    expect(ready.body.draft).toBe(false);
    expect((await w.changes(w.erin, "PATCH", "/1", { title: "Hijacked" })).status).toBe(403);
    expect((await w.changes(w.alice, "PATCH", "/1", { body: "Maintainer edit" })).status).toBe(200);
    const timeline = await w.changes(null, "GET", "/1/timeline");
    const kinds = timeline.body.filter((i: any) => i.type === "event").map((i: any) => i.event.kind);
    expect(kinds).toEqual(["title_changed", "draft", "ready"]);
    const titleEvent = timeline.body.find((i: any) => i.type === "event" && i.event.kind === "title_changed").event;
    expect(titleEvent).toMatchObject({ actor: { handle: "bob" }, data: { from: "Add a", to: "Add a (v2)" } });
  });

  test("closing and reopening: the author, or anyone with write; readers cannot", async () => {
    expect((await w.changes(w.carol, "PATCH", "/1", { state: "closed" })).status).toBe(403);
    const closed = await w.changes(w.erin, "PATCH", "/1", { state: "closed" });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ state: "closed", closedBy: { handle: "erin" } });
    expect(closed.body.closedAt).toBeString();
    expect(closed.body.mergeability.blockers.join(" ")).toContain("closed");
    expect(closed.body.permissions.merge).toBe(false);
    expect((await w.changes(null, "GET", "")).body.items.map((i: any) => i.number)).toEqual([2]);
    const reopened = await w.changes(w.bob, "PATCH", "/1", { state: "open" });
    expect(reopened.body).toMatchObject({ state: "open", closedBy: null, closedAt: null });
    const kinds = (await w.changes(null, "GET", "/1/timeline")).body.filter((i: any) => i.type === "event").map((i: any) => i.event.kind);
    expect(kinds.slice(-2)).toEqual(["closed", "reopened"]);
  });

  test("retargeting to another branch records an event and recomputes the base", async () => {
    await w.branch("release", { "r.txt": "r\n" });
    const reply = await w.changes(w.erin, "PATCH", "/2", { targetBranch: "release" });
    expect(reply.status).toBe(200);
    expect(reply.body.targetBranch).toBe("release");
    expect(reply.body.baseSha).toBe(w.base);
    const event = (await w.changes(null, "GET", "/2/timeline")).body.find((i: any) => i.type === "event" && i.event.kind === "target_changed");
    expect(event.event.data).toEqual({ from: "main", to: "release" });
    expect((await w.changes(w.erin, "PATCH", "/2", { targetBranch: "nope" })).status).toBe(400);
    expect((await w.changes(w.erin, "PATCH", "/2", { targetBranch: "second" })).status).toBe(400);
  });

  test("validation: names, existence, identical branches, nothing to merge, unknown fields", async () => {
    const open = (body: object) => w.changes(w.bob, "POST", "", body);
    expect((await open({ title: "x", sourceBranch: "nope" })).status).toBe(400);
    expect((await open({ title: "x", sourceBranch: "feature", targetBranch: "nope" })).status).toBe(400);
    expect((await open({ title: "x", sourceBranch: "main" })).status).toBe(400); // same branch
    expect((await open({ title: "x", sourceBranch: "bad..name" })).status).toBe(400);
    expect((await open({ title: "x", sourceBranch: "-evil" })).status).toBe(400);
    expect((await open({ title: "  ", sourceBranch: "feature" })).status).toBe(400);
    expect((await open({ sourceBranch: "feature" })).status).toBe(400);
    // a branch with no commits the target lacks
    await w.t.commit(w.repo, { branch: "same-as-main", from: "main", files: {}, message: "no-op" }).catch(() => null);
    const behind = await w.git(["rev-parse", "main"]);
    await w.git(["update-ref", "refs/heads/identical", behind]);
    const nothing = await open({ title: "x", sourceBranch: "identical" });
    expect(nothing.status).toBe(400);
    expect(nothing.body.error.message).toContain("nothing to merge");
  });

  test("histories with nothing in common cannot be merged, so they cannot be opened either", async () => {
    await w.orphan("alone");
    const reply = await w.changes(w.bob, "POST", "", { title: "x", sourceBranch: "alone" });
    expect(reply.status).toBe(400);
    expect(reply.body.error.message).toContain("no common history");
    expect(await w.git(["for-each-ref", "--format=%(refname)", "refs/merge-requests/"])).not.toContain("alone");
  });

  test("retargeting onto a branch that already has an open change for this source is a conflict", async () => {
    await w.branch("dup-src", { "dup.txt": "1\n" });
    const first = await w.openMr("dup-src");
    await w.branch("dup-target", { "dt.txt": "1\n" }, { from: "main" });
    const second = await w.openMr("dup-src", { targetBranch: "dup-target" });
    const reply = await w.changes(w.bob, "PATCH", `/${second.number}`, { targetBranch: "main" });
    expect(reply.status).toBe(409);
    expect(reply.body.error.details).toMatchObject({ number: first.number });
    // Closing one makes room: reopening the closed one is then refused instead.
    expect((await w.changes(w.bob, "PATCH", `/${first.number}`, { state: "closed" })).status).toBe(200);
    expect((await w.changes(w.bob, "PATCH", `/${second.number}`, { targetBranch: "main" })).status).toBe(200);
    expect((await w.changes(w.bob, "PATCH", `/${first.number}`, { state: "open" })).status).toBe(409);
  });

  test("opening the same change twice at once (a double click) makes one; different ones get consecutive numbers", async () => {
    await w.branch("twice", { "twice.txt": "1\n" });
    await w.branch("a-1", { "a1.txt": "1\n" });
    await w.branch("a-2", { "a2.txt": "1\n" });
    const open = (sourceBranch: string, user = w.bob) => w.changes(user, "POST", "", { title: sourceBranch, sourceBranch });
    const [one, two, three, four] = await Promise.all([open("twice"), open("twice", w.erin), open("a-1"), open("a-2")]);
    expect([one.status, two.status].sort()).toEqual([201, 409]);
    expect([three.status, four.status]).toEqual([201, 201]);
    const numbers = [one, two, three, four].filter((r) => r.status === 201).map((r) => r.body.number).sort((a, b) => a - b);
    expect(numbers).toEqual([numbers[0], numbers[0] + 1, numbers[0] + 2]); // no gaps, no repeats
    const refs = (await w.git(["for-each-ref", "--format=%(refname)", "refs/merge-requests/"])).split("\n");
    expect(refs.length).toBe(refs.filter((r) => /^refs\/merge-requests\/\d+\/head$/.test(r)).length);
    for (const number of numbers) expect(refs).toContain(`refs/merge-requests/${number}/head`);
  });

  test("a missing change is a 404", async () => {
    expect((await w.changes(null, "GET", "/99")).status).toBe(404);
    expect((await w.changes(null, "GET", "/0")).status).toBe(404);
    expect((await w.changes(null, "GET", "/abc")).status).toBe(404);
  });
});
