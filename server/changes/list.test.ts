import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { repoGit } from "../git/read";
import { createCommit } from "../git/write";
import { TEST_AUTHOR } from "../test-utils";
import { MAX_LIST_NUMBERS } from "./routes";
import { type Reply, type World, world } from "./testing";

/**
 * GET …/changes: the default order (newest first), sort=updated (most recently updated first, its own cursors),
 * number= (specific changes), and the promise sort=updated rests on: updated_at moves with every change of a change.
 */
describe("listing merge and pull requests: sort and number", () => {
  let w: World;

  /** GET …/changes with these query parameters (encoded here). */
  const list = (params: Record<string, string | number> = {}, as: World["alice"] | null = null): Promise<Reply> =>
    w.changes(as, "GET", `?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`);
  const numbers = async (params: Record<string, string | number> = {}) => {
    const reply = await list(params);
    expect(reply.status).toBe(200);
    return reply.body.items.map((item: any) => item.number) as number[];
  };
  /** Every page of a listing, following nextCursor. */
  const allPages = async (params: Record<string, string | number>) => {
    const pages: number[][] = [];
    let cursor: string | null = null;
    do {
      const reply: Reply = await list(cursor ? { ...params, cursor } : params);
      expect(reply.status).toBe(200);
      pages.push(reply.body.items.map((item: any) => item.number));
      cursor = reply.body.nextCursor;
    } while (cursor && pages.length < 20);
    return pages;
  };
  /** The change that was updated last. */
  const lastUpdated = async () => (await numbers({ state: "all", sort: "updated", limit: 1 }))[0];
  const row = (number: number) => w.t.ctx.db.query("SELECT * FROM change_requests WHERE repo_id = ? AND number = ?").get(w.repo.id, number) as Record<string, any>;
  const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const invalid = (reply: Reply) => {
    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe("invalid_request");
    return reply.body.error.message as string;
  };

  beforeAll(async () => {
    w = await world();
    // !1 … !5, opened in this order; !5 by erin, the rest by bob.
    for (const n of [1, 2, 3, 4, 5]) {
      await w.branch(`l${n}`, { [`l${n}.txt`]: `${n}\n` });
      await w.openMr(`l${n}`, { as: n === 5 ? w.erin : w.bob, title: `Change ${n}` });
    }
    // Then: a new title for !1, !2 merged, !3 closed (in this order).
    expect((await w.changes(w.bob, "PATCH", "/1", { title: "Change 1, renamed" })).status).toBe(200);
    expect((await w.changes(w.alice, "POST", "/2/merge", {})).status).toBe(200);
    expect((await w.changes(w.bob, "PATCH", "/3", { state: "closed" })).status).toBe(200);
  });
  afterAll(() => w.cleanup());

  test("the default order is unchanged: the newest (highest number) first, whatever was updated", async () => {
    expect(await numbers({ state: "all" })).toEqual([5, 4, 3, 2, 1]);
    expect(await numbers()).toEqual([5, 4, 1]);
    const plain = await list({ state: "all", limit: 2 });
    expect(await list({ state: "all", limit: 2, sort: "created" })).toEqual(plain);
    expect(await allPages({ state: "all", limit: 2 })).toEqual([[5, 4], [3, 2], [1]]);
    // A cursor from before sort existed ({ n }) keeps working.
    expect(await numbers({ state: "all", cursor: cursorOf({ n: 3 }) })).toEqual([2, 1]);
  });

  test("sort=updated lists the most recently updated first; merged and closed ones were updated when that happened", async () => {
    const reply = await list({ state: "all", sort: "updated" });
    expect(reply.status).toBe(200);
    const items = reply.body.items;
    expect(items.map((item: any) => item.number)).toEqual([3, 2, 1, 5, 4]);
    for (let i = 1; i < items.length; i++) expect(items[i - 1].updatedAt > items[i].updatedAt).toBe(true);
    const merged = items.find((item: any) => item.number === 2);
    expect(merged.state).toBe("merged");
    expect(merged.mergedAt <= merged.updatedAt).toBe(true);
    const closed = items.find((item: any) => item.number === 3);
    expect(closed.state).toBe("closed");
    expect(closed.closedAt <= closed.updatedAt).toBe(true);
    // The same summaries as the default order, only ordered differently.
    const byNumber = (await list({ state: "all" })).body.items;
    expect([...items].sort((a: any, b: any) => b.number - a.number)).toEqual(byNumber);

    // Combined with the filters.
    expect(await numbers({ sort: "updated" })).toEqual([1, 5, 4]);
    expect(await numbers({ state: "merged", sort: "updated" })).toEqual([2]);
    expect(await numbers({ state: "closed", sort: "updated" })).toEqual([3]);
    expect(await numbers({ state: "all", sort: "updated", kind: "merge_request" })).toEqual([3, 2, 1, 5, 4]);
    expect(await numbers({ state: "all", sort: "updated", kind: "pull_request" })).toEqual([]);
    expect(await numbers({ state: "all", sort: "updated", author: "erin" })).toEqual([5]);
    expect(await numbers({ state: "all", sort: "updated", q: "renamed" })).toEqual([1]);

    // A comment counts as an update too.
    expect((await w.changes(w.carol, "POST", "/4/comments", { body: "Looks good" })).status).toBe(201);
    expect(await numbers({ state: "all", sort: "updated" })).toEqual([4, 3, 2, 1, 5]);
    // The default order does not care.
    expect(await numbers({ state: "all" })).toEqual([5, 4, 3, 2, 1]);
  });

  test("sort=updated pages with cursors of its own; a cursor of one sort is refused by the other", async () => {
    expect(await allPages({ state: "all", sort: "updated", limit: 2 })).toEqual([[4, 3], [2, 1], [5]]);
    expect(await allPages({ state: "all", sort: "updated", limit: 1 })).toEqual([[4], [3], [2], [1], [5]]);
    expect(await allPages({ sort: "updated", limit: 2 })).toEqual([[4, 1], [5]]);

    const updated = (await list({ state: "all", sort: "updated", limit: 2 })).body.nextCursor as string;
    const created = (await list({ state: "all", limit: 2 })).body.nextCursor as string;
    expect(invalid(await list({ state: "all", cursor: updated }))).toBe("Invalid cursor");
    expect(invalid(await list({ state: "all", sort: "created", cursor: updated }))).toBe("Invalid cursor");
    expect(invalid(await list({ state: "all", sort: "updated", cursor: created }))).toBe("Invalid cursor");
    expect(invalid(await list({ state: "all", sort: "updated", cursor: "garbage" }))).toBe("Invalid cursor");
    for (const bad of [{ s: "updated", n: 3 }, { s: "updated", u: 5, n: 3 }, { s: "updated", u: "2026-01-01T00:00:00.000Z" }, { s: "updated", u: "2026-01-01T00:00:00.000Z", n: "3" }, { s: "created", n: 3 }, { n: 1.5 }])
      expect(invalid(await list({ state: "all", sort: bad.s === "updated" ? "updated" : "created", cursor: cursorOf(bad) }))).toBe("Invalid cursor");
    // Valid cursors still work after the refusals.
    expect(await numbers({ state: "all", sort: "updated", limit: 2, cursor: updated })).toEqual([2, 1]);
    expect(await numbers({ state: "all", limit: 2, cursor: created })).toEqual([3, 2]);
  });

  test("number= narrows the list to those changes, combined with every other filter", async () => {
    expect(await numbers({ number: "2,4", state: "all" })).toEqual([4, 2]);
    expect(await numbers({ number: "2,4" })).toEqual([4]); // state still defaults to open: !2 is merged
    expect(await numbers({ number: "2,4", state: "merged" })).toEqual([2]);
    expect(await numbers({ number: "4,2,4,99", state: "all" })).toEqual([4, 2]); // duplicates count once, !99 does not exist
    expect(await numbers({ number: "99", state: "all" })).toEqual([]);
    expect(await numbers({ number: " 1, 2 ", state: "all" })).toEqual([2, 1]);
    expect(await numbers({ number: "4,5", state: "all", author: "erin" })).toEqual([5]);
    expect(await numbers({ number: "1,2,3", state: "all", q: "renamed" })).toEqual([1]);
    expect(await numbers({ number: "1,2", state: "all", kind: "pull_request" })).toEqual([]);
    expect((await w.changes(null, "GET", "?number=2&number=4&state=all")).body.items.map((item: any) => item.number)).toEqual([4, 2]);
    expect(await numbers({ number: "2,4,5", state: "all", sort: "updated" })).toEqual([4, 2, 5]);

    // The same summaries as the list itself.
    const all = (await list({ state: "all" })).body.items;
    expect((await list({ number: "3,1", state: "all" })).body.items).toEqual(all.filter((item: any) => [3, 1].includes(item.number)));

    // Pages, in both orders.
    expect(await allPages({ number: "1,2,3,4,5", state: "all", limit: 2 })).toEqual([[5, 4], [3, 2], [1]]);
    expect(await allPages({ number: "1,2,3,4,5", state: "all", sort: "updated", limit: 2 })).toEqual([[4, 3], [2, 1], [5]]);
    expect(await allPages({ number: "5,1,3", state: "all", sort: "updated", limit: 1 })).toEqual([[3], [1], [5]]);

    // As many as allowed at once, and readers see the same.
    const most = Array.from({ length: MAX_LIST_NUMBERS }, (_, i) => i + 1).join(",");
    expect(await numbers({ number: most, state: "all" })).toEqual([5, 4, 3, 2, 1]);
    const asReader = await list({ number: "1,2", state: "all" }, w.carol);
    expect(asReader.body.items.map((item: any) => item.number)).toEqual([2, 1]);
  });

  test("number=, sort and limit are validated", async () => {
    const tooMany = Array.from({ length: MAX_LIST_NUMBERS + 1 }, (_, i) => i + 1).join(",");
    for (const bad of ["", " ", ",", "1,", ",1", "1,,2", tooMany, "1,".repeat(MAX_LIST_NUMBERS) + "1"]) expect(invalid(await list({ number: bad, state: "all" }))).toContain("number must list 1 to 100");
    for (const bad of ["0", "-1", "abc", "1.5", "1e3", "0x10", "+1", "1 2", "99999999999999999999", "4,0"]) expect(invalid(await list({ number: bad, state: "all" }))).toContain("Not a merge or pull request number");
    expect(invalid(await w.changes(null, "GET", "?number"))).toContain("number must list");
    expect(invalid(await w.changes(null, "GET", `?number=${"1".repeat(5000)}`))).toContain("number must list");
    for (const sort of ["bogus", "number", "UPDATED"]) invalid(await list({ sort }));
    for (const limit of ["0", "101", "-1", "abc", "1.5"]) invalid(await list({ limit, sort: "updated" }));
    expect(await numbers({ state: "all", sort: "updated", limit: 100 })).toEqual([4, 3, 2, 1, 5]);
    // Unknown repositories are still 404, before any of this.
    expect((await w.call(null, "GET", "/api/repos/alice/nope/changes?number=1")).status).toBe(404);
  });

  test("updated_at moves with draft, target, head, merges by push and reopening", async () => {
    const before = row(1).updated_at;
    expect((await w.changes(w.bob, "PATCH", "/1", { draft: true })).status).toBe(200);
    expect(await lastUpdated()).toBe(1);
    expect(row(1).updated_at > before).toBe(true);

    await w.branch("l-target", { "t.txt": "t\n" });
    expect((await w.changes(w.erin, "PATCH", "/5", { targetBranch: "l-target" })).status).toBe(200);
    expect(await lastUpdated()).toBe(5);

    // A push to the source branch moves the head.
    const head = await w.branch("l4", { "more.txt": "more\n" });
    expect(row(4).head_sha).toBe(head);
    expect(await lastUpdated()).toBe(4);

    // Someone merges !4 by hand and pushes the merge commit: merged by the push, updated after it merged.
    const main = (await w.t.head(w.repo, "main"))!;
    const tree = (await w.git(["merge-tree", "--write-tree", main, head])).split("\n")[0]!;
    const merge = await createCommit(repoGit(w.t.ctx.repos, w.repo.id), { tree, parents: [main, head], message: "Merge by hand\n", author: TEST_AUTHOR });
    await w.git(["update-ref", "refs/heads/main", merge, main]);
    await w.t.ctx.events.emit("push", { repoId: w.repo.id, actorId: w.erin.user.id, updates: [{ ref: "refs/heads/main", oldSha: main, newSha: merge }], source: "push" });
    const byPush = (await list({ state: "merged", sort: "updated" })).body.items;
    expect(byPush.map((item: any) => item.number)).toEqual([4, 2]);
    expect(byPush[0].mergedAt <= byPush[0].updatedAt).toBe(true);

    expect((await w.changes(w.bob, "PATCH", "/3", { state: "open" })).status).toBe(200);
    expect(await lastUpdated()).toBe(3);
    expect(await numbers({ state: "all", sort: "updated" })).toEqual([3, 4, 5, 1, 2]);
  });

  test("a request refused half-way never leaves an edit behind without a newer updated_at", async () => {
    // The title is saved before the target branch turns out not to exist.
    const before = row(5);
    const reply = await w.changes(w.erin, "PATCH", "/5", { title: "Change 5, renamed", targetBranch: "no-such-branch" });
    expect(reply.status).toBe(400);
    const after = row(5);
    expect(after.title === before.title || after.updated_at > before.updated_at).toBe(true);
    if (after.title !== before.title) expect(await lastUpdated()).toBe(5);

    // Reopening refused (another open change has the same branches) after the title was saved.
    expect((await w.changes(w.bob, "PATCH", "/3", { state: "closed" })).status).toBe(200);
    await w.openMr("l3", { title: "Change 3 again" });
    const closed = row(3);
    const refused = await w.changes(w.bob, "PATCH", "/3", { title: "Change 3, renamed", state: "open" });
    expect(refused.status).toBe(409);
    const now = row(3);
    expect(now.title === closed.title || now.updated_at > closed.updated_at).toBe(true);
  });

  test("ties in updated_at are ordered by number and never split or repeated across pages", async () => {
    const db = w.t.ctx.db;
    const at = (number: number, value: string) => db.query("UPDATE change_requests SET updated_at = ? WHERE repo_id = ? AND number = ?").run(value, w.repo.id, number);
    for (const number of [1, 2, 3, 4, 5, 6]) at(number, "2030-01-01T00:00:00.000Z");
    at(2, "2030-01-02T00:00:00.000Z");
    at(5, "2030-01-02T00:00:00.000Z");
    expect(await numbers({ state: "all", sort: "updated" })).toEqual([5, 2, 6, 4, 3, 1]);
    expect(await allPages({ state: "all", sort: "updated", limit: 1 })).toEqual([[5], [2], [6], [4], [3], [1]]);
    expect(await allPages({ state: "all", sort: "updated", limit: 4 })).toEqual([[5, 2, 6, 4], [3, 1]]);
    expect(await allPages({ number: "1,2,4,5", state: "all", sort: "updated", limit: 1 })).toEqual([[5], [2], [4], [1]]);
  });

  test("no page sorts a whole repository: sort=updated reads change_requests_updated, number= looks changes up by number", async () => {
    const db = w.t.ctx.db;
    expect(db.query("SELECT name FROM schema_migrations WHERE name = 'changes:002-list-by-update'").get()).toEqual({ name: "changes:002-list-by-update" });
    // Record the statement the route runs, then ask SQLite how it runs it.
    const seen: string[] = [];
    const query = db.query.bind(db);
    db.query = ((sql: string) => {
      if (/^SELECT c\.\* FROM .*change_requests c WHERE/s.test(sql)) seen.push(sql);
      return query(sql);
    }) as typeof db.query;
    const plan = async (params: Record<string, string | number>) => {
      seen.length = 0;
      expect((await list(params)).status).toBe(200);
      expect(seen.length).toBe(1);
      const sql = seen[0]!;
      const holes = sql.split("?").length - 1;
      return (query(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: holes }, () => null)) as { detail: string }[]).map((step) => step.detail).join(" | ");
    };
    try {
      const cursor: string = (await list({ state: "all", sort: "updated", limit: 1 })).body.nextCursor;
      const filters: Record<string, string>[] = [{ state: "all" }, { state: "merged" }, { state: "open", kind: "merge_request" }, { state: "all", cursor }, { state: "merged", cursor }];
      for (const params of filters) {
        const steps = await plan({ ...params, sort: "updated" });
        expect(steps).toContain("change_requests_updated");
        expect(steps).not.toContain("TEMP B-TREE");
      }
      // At most 100 rows qualify with number=: each is looked up in the unique (repo_id, number) index, then sorted.
      const created: string = (await list({ state: "all", limit: 1 })).body.nextCursor;
      const byNumber: Record<string, string>[] = [{ state: "all" }, { state: "merged" }, { state: "open", kind: "merge_request", author: "bob" }, { state: "all", cursor: created }];
      const byNumberUpdated: Record<string, string>[] = [{ state: "all" }, { state: "merged" }, { state: "open", kind: "merge_request" }, { state: "all", cursor }, { state: "merged", cursor }];
      const checks = [...byNumber.map((params) => ({ ...params, number: "1,2,3" })), ...byNumberUpdated.map((params) => ({ ...params, number: "1,2,3", sort: "updated" }))];
      for (const params of checks) {
        const steps = await plan(params); // one at a time: plan() reads what the route just ran
        expect(steps).toContain("(repo_id=? AND number=?)");
        expect(steps).not.toContain("change_requests_updated");
        expect(steps).not.toContain("change_requests_list");
      }
      expect(await plan({ state: "all" })).not.toContain("TEMP B-TREE");
    } finally {
      db.query = query;
    }
  });
});
