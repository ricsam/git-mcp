import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { now } from "../db";
import { type World, world } from "./testing";

const lines = (n: number, mutate: (i: number) => string | null = (i) => `line ${i}`) =>
  Array.from({ length: n }, (_, k) => mutate(k + 1))
    .filter((l): l is string => l !== null)
    .join("\n") + "\n";

/** The line number of a line with this content on one side of a file's diff. */
async function lineOf(w: World, number: number, path: string, content: string, side: "old" | "new"): Promise<number> {
  const diff = (await w.changes(null, "GET", `/${number}/diff?path=${encodeURIComponent(path)}`)).body;
  for (const file of diff.files)
    for (const hunk of file.hunks)
      for (const line of hunk.lines) if (line.content === content && (side === "new" ? line.newLine : line.oldLine) !== null) return side === "new" ? line.newLine : line.oldLine;
  throw new Error(`${content} not found on the ${side} side of ${path}`);
}

describe("comments and replies", () => {
  let w: World;
  let mr: any;
  let head: string;

  beforeAll(async () => {
    w = await world();
    await w.branch("main", { "src/app.ts": lines(10) });
    head = await w.branch("feature", { "src/app.ts": lines(10, (i) => (i === 5 ? "line five" : i === 9 ? null : `line ${i}`)), "src/new.ts": "one\ntwo\nthree\n" });
    mr = await w.openMr("feature", { title: "Change app" });
  });
  afterAll(() => w.cleanup());

  const comment = (user: any, body: object, number = mr.number) => w.changes(user, "POST", `/${number}/comments`, body);

  test("a general comment, by anyone who can read", async () => {
    const reply = await comment(w.carol, { body: "  Looks fine to me  " });
    expect(reply.status).toBe(201);
    expect(reply.body).toMatchObject({ author: { handle: "carol" }, body: "Looks fine to me", inReplyToId: null, reviewId: null, position: null, resolved: false });
    expect(reply.body.createdAt).toBe(reply.body.updatedAt);
    expect((await comment(w.dave, { body: "A stranger can comment on a public repository" })).status).toBe(201);
    expect((await comment(null, { body: "anonymous" })).status).toBe(401);
    expect((await comment(w.carol, { body: "   " })).status).toBe(400);
    expect((await comment(w.carol, {})).status).toBe(400);
    expect((await comment(w.carol, { body: "x".repeat(70_000) })).status).toBe(400);
    expect((await w.changes(null, "GET", `/${mr.number}`)).body.commentCount).toBe(2);
  });

  test("replies belong to the first comment of their thread, also when replying to a reply", async () => {
    const root = (await comment(w.bob, { body: "Why this change?" })).body;
    const first = (await comment(w.alice, { body: "Because.", inReplyToId: root.id })).body;
    expect(first.inReplyToId).toBe(root.id);
    const second = (await comment(w.bob, { body: "Thanks", inReplyToId: first.id })).body;
    expect(second.inReplyToId).toBe(root.id);
    const timeline = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body;
    const item = timeline.find((i: any) => i.type === "comment" && i.comment.id === root.id);
    expect(item.replies.map((r: any) => r.body)).toEqual(["Because.", "Thanks"]);
    expect(timeline.filter((i: any) => i.type === "comment").map((i: any) => i.comment.body)).toEqual(["Looks fine to me", "A stranger can comment on a public repository", "Why this change?"]);
    // Unknown comments, comments of other changes and replies with a position are refused.
    expect((await comment(w.bob, { body: "x", inReplyToId: "nope" })).status).toBe(404);
    expect((await comment(w.bob, { body: "x", inReplyToId: root.id, position: { path: "src/app.ts", side: "new", line: 5 } })).status).toBe(400);
  });

  test("inline comments are checked against the diff and capture a few lines of it", async () => {
    const line = await lineOf(w, mr.number, "src/app.ts", "line five", "new");
    const reply = await comment(w.carol, { body: "Better name?", position: { path: "src/app.ts", side: "new", line } });
    expect(reply.status).toBe(201);
    expect(reply.body.position).toMatchObject({ path: "src/app.ts", side: "new", line, commitSha: head, outdated: false });
    const hunk: string = reply.body.position.diffHunk;
    const hunkLines = hunk.split("\n");
    expect(hunkLines[0]).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@/);
    expect(hunkLines[hunkLines.length - 1]).toBe("+line five");
    expect(hunkLines.length).toBeLessThanOrEqual(5); // the header and at most four lines
    expect(hunkLines).toContain("-line 5");

    // A comment on the old side: a deleted line.
    const old = await lineOf(w, mr.number, "src/app.ts", "line 9", "old");
    const deleted = await comment(w.carol, { body: "Why remove this?", position: { path: "src/app.ts", side: "old", line: old, commitSha: head } });
    expect(deleted.status).toBe(201);
    expect(deleted.body.position.diffHunk.split("\n").pop()).toBe("-line 9");
    // A line of a new file.
    expect((await comment(w.carol, { body: "Nice", position: { path: "src/new.ts", side: "new", line: 2 } })).status).toBe(201);

    // Lines that are not part of the diff, files that are not part of the change, wrong sides, odd paths.
    const bad = async (position: object) => (await comment(w.carol, { body: "x", position })).status;
    expect(await bad({ path: "src/app.ts", side: "new", line: 400 })).toBe(400);
    expect(await bad({ path: "src/app.ts", side: "old", line: 400 })).toBe(400);
    expect(await bad({ path: "README.md", side: "new", line: 1 })).toBe(400);
    expect(await bad({ path: "src/new.ts", side: "old", line: 1 })).toBe(400); // an added file has no old side
    expect(await bad({ path: "../etc/passwd", side: "new", line: 1 })).toBe(400);
    expect(await bad({ path: "src/app.ts", side: "sideways", line: 1 })).toBe(400);
    expect(await bad({ path: "src/app.ts", side: "new", line: 0 })).toBe(400);
    expect(await bad({ path: "src/app.ts", side: "new", line: 1.5 })).toBe(400);
    const stale = await comment(w.carol, { body: "x", position: { path: "src/app.ts", side: "new", line, commitSha: "a".repeat(40) } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toEqual({ headSha: head });
  });

  test("the inline comments of a change, with their replies, optionally of one file", async () => {
    const all = (await w.changes(null, "GET", `/${mr.number}/comments`)).body;
    expect(all.map((c: any) => c.body)).toEqual(["Better name?", "Why remove this?", "Nice"]);
    const root = all[0];
    const reply = (await comment(w.bob, { body: "Fair point", inReplyToId: root.id })).body;
    expect(reply.position).toBeNull();
    const again = (await w.changes(null, "GET", `/${mr.number}/comments`)).body;
    expect(again.map((c: any) => c.body)).toEqual(["Better name?", "Why remove this?", "Nice", "Fair point"]);
    expect(again[3].inReplyToId).toBe(root.id);
    const one = (await w.changes(null, "GET", `/${mr.number}/comments?path=src/new.ts`)).body;
    expect(one.map((c: any) => c.body)).toEqual(["Nice"]);
    expect((await w.changes(null, "GET", `/${mr.number}/comments?path=nothing`)).body).toEqual([]);
    expect((await w.changes(null, "GET", `/${mr.number}/comments?path=../x`)).status).toBe(400);
  });

  test("only the author edits a comment", async () => {
    const mine = (await comment(w.bob, { body: "typo" })).body;
    expect((await w.changes(w.alice, "PATCH", `/${mr.number}/comments/${mine.id}`, { body: "fixed by owner" })).status).toBe(403);
    const edited = await w.changes(w.bob, "PATCH", `/${mr.number}/comments/${mine.id}`, { body: "fixed" });
    expect(edited.status).toBe(200);
    expect(edited.body.body).toBe("fixed");
    expect(edited.body.updatedAt > mine.updatedAt).toBe(true);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}/comments/${mine.id}`, {})).status).toBe(400);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}/comments/${mine.id}`, { body: "" })).status).toBe(400);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}/comments/nope`, { body: "x" })).status).toBe(404);
  });

  test("resolving a thread: the change author, the comment author or anyone with write", async () => {
    const thread = (await comment(w.carol, { body: "Thread to resolve", position: { path: "src/new.ts", side: "new", line: 1 } })).body;
    const reply = (await comment(w.bob, { body: "Done", inReplyToId: thread.id })).body;
    const patch = (user: any, id: string, body: object) => w.changes(user, "PATCH", `/${mr.number}/comments/${id}`, body);
    expect((await patch(w.dave, thread.id, { resolved: true })).status).toBe(403); // somebody else with read
    const resolved = await patch(w.bob, thread.id, { resolved: true }); // the change author
    expect(resolved.status).toBe(200);
    expect(resolved.body.resolved).toBe(true);
    const comments = (await w.changes(null, "GET", `/${mr.number}/comments?path=src/new.ts`)).body;
    expect(comments.filter((c: any) => [thread.id, reply.id].includes(c.id)).map((c: any) => c.resolved)).toEqual([true, true]); // the thread, replies included
    expect((await patch(w.carol, thread.id, { resolved: false })).body.resolved).toBe(false); // the comment's author
    expect((await patch(w.erin, reply.id, { resolved: true })).body.resolved).toBe(true); // write, resolving through a reply
    expect((await patch(w.alice, thread.id, { resolved: false })).body.resolved).toBe(false);
    expect((await patch(w.carol, reply.id, { resolved: true })).status).toBe(200); // the author of the thread's first comment
  });

  test("deleting: the author or a maintainer; the first comment of a thread takes the thread with it", async () => {
    const root = (await comment(w.carol, { body: "Doomed thread" })).body;
    const reply = (await comment(w.bob, { body: "Doomed reply", inReplyToId: root.id })).body;
    const del = (user: any, id: string) => w.changes(user, "DELETE", `/${mr.number}/comments/${id}`);
    expect((await del(w.dave, root.id)).status).toBe(403);
    expect((await del(w.erin, root.id)).status).toBe(403); // write is not enough
    expect((await del(w.bob, reply.id)).status).toBe(204); // the author of the reply
    const another = (await comment(w.bob, { body: "Second reply", inReplyToId: root.id })).body;
    expect((await del(w.alice, root.id)).status).toBe(204); // a maintainer
    const bodies = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body.filter((i: any) => i.type === "comment").map((i: any) => i.comment.body);
    expect(bodies).not.toContain("Doomed thread");
    expect(w.t.ctx.db.query("SELECT count(*) AS n FROM change_comments WHERE id = ?").get(another.id)).toEqual({ n: 0 });
    expect((await del(w.alice, root.id)).status).toBe(404);
    const audited = w.t.ctx.db.query("SELECT action FROM audit_log WHERE action = 'change.comment.delete'").all();
    expect(audited.length).toBe(1);
  });

  test("comments on a closed change are fine; an archived repository is read-only", async () => {
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "closed" })).status).toBe(200);
    expect((await comment(w.carol, { body: "Still talking" })).status).toBe(201);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "open" })).status).toBe(200);
    w.t.ctx.db.query("UPDATE repositories SET archived_at = ? WHERE id = ?").run(now(), w.repo.id);
    try {
      expect((await comment(w.carol, { body: "Too late" })).status).toBe(403);
      expect((await w.changes(null, "GET", `/${mr.number}/timeline`)).status).toBe(200);
    } finally {
      w.t.ctx.db.query("UPDATE repositories SET archived_at = NULL WHERE id = ?").run(w.repo.id);
    }
  });
});

describe("reviews", () => {
  let w: World;
  let mr: any;

  beforeAll(async () => {
    w = await world();
    await w.branch("main", { "src/app.ts": lines(10) });
    await w.branch("feature", { "src/app.ts": lines(10, (i) => (i === 5 ? "line five" : `line ${i}`)) });
    mr = await w.openMr("feature");
  });
  afterAll(() => w.cleanup());

  const review = (user: any, body: object) => w.changes(user, "POST", `/${mr.number}/reviews`, body);

  test("a review with inline comments creates them together, and shows in the timeline", async () => {
    const line = await lineOf(w, mr.number, "src/app.ts", "line five", "new");
    const reply = await review(w.carol, {
      state: "commented",
      body: "A few remarks",
      comments: [
        { body: "Name?", path: "src/app.ts", side: "new", line },
        { body: "Why was this removed?", path: "src/app.ts", side: "old", line: await lineOf(w, mr.number, "src/app.ts", "line 5", "old") },
      ],
    });
    expect(reply.status).toBe(201);
    expect(reply.body).toMatchObject({ author: { handle: "carol" }, state: "commented", body: "A few remarks", dismissed: false, commitSha: mr.headSha });
    const inline = (await w.changes(null, "GET", `/${mr.number}/comments`)).body;
    expect(inline.map((c: any) => [c.body, c.reviewId])).toEqual([["Name?", reply.body.id], ["Why was this removed?", reply.body.id]]);
    // Someone replies to one of the review's comments: the reply is nested in the review, not listed on its own.
    const answer = await w.changes(w.bob, "POST", `/${mr.number}/comments`, { body: "Will do", inReplyToId: inline[0].id });
    const timeline = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body;
    const item = timeline.find((i: any) => i.type === "review");
    expect(item.review.id).toBe(reply.body.id);
    expect(item.comments.map((c: any) => c.body)).toEqual(["Name?", "Will do", "Why was this removed?"]);
    expect(answer.body.reviewId).toBeNull();
    expect(timeline.filter((i: any) => i.type === "comment")).toEqual([]);
    expect((await w.changes(null, "GET", `/${mr.number}`)).body.commentCount).toBe(3);
  });

  test("a review with an invalid inline comment creates nothing", async () => {
    const before = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body.length;
    const bad = await review(w.carol, { state: "commented", comments: [{ body: "fine", path: "src/app.ts", side: "new", line: 5 }, { body: "no such line", path: "src/app.ts", side: "new", line: 999 }] });
    expect(bad.status).toBe(400);
    expect((await w.changes(null, "GET", `/${mr.number}/timeline`)).body.length).toBe(before);
  });

  test("approving and requesting changes; the author may only comment", async () => {
    expect((await review(w.bob, { state: "approved" })).status).toBe(403);
    expect((await review(w.bob, { state: "changes_requested", body: "Self-review" })).status).toBe(403);
    expect((await review(w.bob, { state: "commented", body: "A note to myself" })).status).toBe(201);
    expect((await review(null, { state: "approved" })).status).toBe(401);
    expect((await review(w.carol, { state: "commented" })).status).toBe(400); // nothing to say
    expect((await review(w.carol, { state: "maybe" })).status).toBe(400);
    const approved = await review(w.erin, { state: "approved" });
    expect(approved.status).toBe(201);
    expect(approved.body).toMatchObject({ state: "approved", body: "", dismissed: false });
    const changes = await review(w.alice, { state: "changes_requested", body: "Please add tests" });
    expect(changes.body.state).toBe("changes_requested");
    const detail = (await w.changes(null, "GET", `/${mr.number}`)).body;
    expect(detail.reviewers.approved.map((u: any) => u.handle)).toEqual(["erin"]);
    expect(detail.reviewers.changesRequested.map((u: any) => u.handle)).toEqual(["alice"]);
  });

  test("a review of an older head is refused; only open changes are reviewed", async () => {
    const stale = await review(w.carol, { state: "approved", commitSha: "b".repeat(40) });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toEqual({ headSha: mr.headSha });
    expect((await review(w.carol, { state: "approved", commitSha: mr.headSha })).status).toBe(201);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "closed" })).status).toBe(200);
    expect((await review(w.carol, { state: "commented", body: "late" })).status).toBe(409);
    const detail = (await w.changes(w.carol, "GET", `/${mr.number}`)).body;
    expect(detail.permissions.review).toBe(false);
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "open" })).status).toBe(200);
  });

  test("the timeline is in order: reviews, comments and events together", async () => {
    await w.branch("feature", { "extra.txt": "x\n" });
    const items = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body;
    const times = items.map((i: any) => i.at);
    expect([...times].sort()).toEqual(times);
    expect(new Set(items.map((i: any) => i.type))).toEqual(new Set(["review", "event"]));
    const last = items[items.length - 1];
    expect(last.type).toBe("event");
    expect(last.event.kind).toBe("pushed");
  });
});

describe("inline comments follow the head: outdated detection", () => {
  let w: World;
  let mr: any;
  let first: string;

  beforeAll(async () => {
    w = await world();
    await w.branch("main", { "src/app.ts": lines(10), "gone.txt": "keep\nme\n" });
    first = await w.branch("topic", {
      "src/app.ts": lines(10, (i) => (i === 5 ? "line five" : i === 9 ? null : `line ${i}`)),
      "src/new.ts": "one\ntwo\nthree\n",
      "gone.txt": "keep\nchanged\n",
    });
    mr = await w.openMr("topic");
  });
  afterAll(() => w.cleanup());

  const comments = async () => (await w.changes(null, "GET", `/${mr.number}/comments`)).body as any[];
  const byBody = async (body: string) => (await comments()).find((c) => c.body === body);

  test("comments on the head are current; a comment written on the head says which commit it belongs to", async () => {
    const five = await lineOf(w, mr.number, "src/app.ts", "line five", "new");
    const nine = await lineOf(w, mr.number, "src/app.ts", "line 9", "old");
    const two = await lineOf(w, mr.number, "src/new.ts", "two", "new");
    const changed = await lineOf(w, mr.number, "gone.txt", "changed", "new");
    for (const [body, path, side, line] of [["five", "src/app.ts", "new", five], ["nine", "src/app.ts", "old", nine], ["two", "src/new.ts", "new", two], ["changed", "gone.txt", "new", changed]] as const)
      expect((await w.changes(w.carol, "POST", `/${mr.number}/comments`, { body, position: { path, side, line } })).status).toBe(201);
    for (const c of await comments()) expect([c.body, c.position.outdated, c.position.commitSha]).toEqual([c.body, false, first]);
  });

  test("lines that merely move stay attached, with their new line number", async () => {
    const five = (await byBody("five")).position.line;
    const second = await w.branch("topic", { "src/app.ts": "inserted at the top\n" + lines(10, (i) => (i === 5 ? "line five" : i === 9 ? null : `line ${i}`)) });
    expect((await w.changes(null, "GET", `/${mr.number}`)).body.headSha).toBe(second);
    const five2 = await byBody("five");
    expect(five2.position).toMatchObject({ outdated: false, line: five + 1, commitSha: first });
    for (const body of ["nine", "two"]) expect((await byBody(body)).position.outdated).toBe(false);
  });

  test("a line the new commits changed is outdated; the comment keeps its original line and hunk", async () => {
    const before = await byBody("five");
    await w.branch("topic", { "src/app.ts": "inserted at the top\n" + lines(10, (i) => (i === 5 ? "line FIVE" : i === 9 ? null : `line ${i}`)) });
    const after = await byBody("five");
    expect(after.position.outdated).toBe(true);
    expect(after.position.diffHunk).toBe(before.position.diffHunk);
    expect(after.position.commitSha).toBe(first);
    // Others are untouched by this change.
    for (const body of ["nine", "two"]) expect((await byBody(body)).position.outdated).toBe(false);
    // The timeline shows the same verdict.
    const item = (await w.changes(null, "GET", `/${mr.number}/timeline`)).body.find((i: any) => i.type === "comment" && i.comment.body === "five");
    expect(item.comment.position.outdated).toBe(true);
  });

  test("old-side comments are outdated once the deleted line is back; files that left the diff are outdated", async () => {
    // Put line 9 back and revert gone.txt to the target's version.
    await w.branch("topic", { "src/app.ts": "inserted at the top\n" + lines(10, (i) => (i === 5 ? "line FIVE" : `line ${i}`)), "gone.txt": "keep\nme\n" });
    expect((await byBody("nine")).position.outdated).toBe(true);
    expect((await byBody("changed")).position.outdated).toBe(true);
    expect((await byBody("two")).position.outdated).toBe(false);
    // Removing the new file from the change outdates its comment too.
    await w.branch("topic", { "src/new.ts": null });
    expect((await byBody("two")).position.outdated).toBe(true);
    // New comments are written against the new head.
    const head = (await w.changes(null, "GET", `/${mr.number}`)).body.headSha;
    const five = await lineOf(w, mr.number, "src/app.ts", "line FIVE", "new");
    const fresh = await w.changes(w.carol, "POST", `/${mr.number}/comments`, { body: "fresh", position: { path: "src/app.ts", side: "new", line: five } });
    expect(fresh.body.position).toMatchObject({ commitSha: head, outdated: false });
  });
});
