/**
 * Commit statuses on merge and pull requests: the head commit's combined state on lists and details, finding the change
 * of a source branch, and required status checks blocking merges until every listed context succeeded on the head.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CommitStatusState } from "../../shared/types";
import type { RepoRow } from "../repos-core";
import type { TestUser } from "../test-utils";
import { type World, world } from "./testing";

let w: World;

beforeAll(async () => {
  w = await world();
});
afterAll(() => w.cleanup());

/** Reports a status (as bob, who writes) on a commit of alice/demo or of another repository. */
async function report(sha: string, context: string, state: CommitStatusState, opts: { as?: TestUser; repo?: string } = {}) {
  const reply = await w.call(opts.as ?? w.bob, "POST", `/api/repos/${opts.repo ?? "alice/demo"}/statuses/${sha}`, { state, context });
  if (reply.status !== 201) throw new Error(`reporting a status failed: ${reply.status} ${JSON.stringify(reply.body)}`);
  return reply.body;
}

const detail = async (number: number, user: TestUser | null = w.bob) => (await w.changes(user, "GET", `/${number}`)).body;
const listed = async (number: number, query = "?state=all") => (await w.changes(null, "GET", query)).body.items.find((item: any) => item.number === number);
const merge = (number: number, user: TestUser = w.bob) => w.changes(user, "POST", `/${number}/merge`, { method: "merge" });

describe("the head commit's combined state", () => {
  test("lists and details show it, and it follows the head", async () => {
    const head = await w.branch("hs-1", { "hs1.txt": "1\n" });
    const mr = await w.openMr("hs-1");
    expect(mr.headStatus).toBe("none");
    expect((await listed(mr.number)).headStatus).toBe("none");
    await report(head, "ci/build", "running");
    expect((await detail(mr.number)).headStatus).toBe("pending");
    await report(head, "ci/build", "success");
    expect((await detail(mr.number, null)).headStatus).toBe("success");
    expect((await listed(mr.number)).headStatus).toBe("success");
    await report(head, "ci/lint", "error");
    expect((await listed(mr.number)).headStatus).toBe("failure");
    // Statuses belong to commits: a new head starts without any.
    await w.branch("hs-1", { "hs1b.txt": "2\n" });
    await w.settle();
    expect((await detail(mr.number)).headStatus).toBe("none");
  });
});

describe("GET …/changes?sourceBranch=", () => {
  test("finds the changes of exactly that branch, from this repository or a fork", async () => {
    await w.branch("sb/feature", { "sb.txt": "1\n" });
    await w.branch("sb/feature-2", { "sb2.txt": "1\n" });
    const mr = await w.openMr("sb/feature");
    const other = await w.openMr("sb/feature-2");
    const fork = await w.fork(w.dave);
    await w.branch("sb/feature", { "fork.txt": "1\n" }, { repo: fork });
    const pr = await w.openPr(fork, w.dave, "sb/feature");
    const numbers = async (query: string) => ((await w.changes(null, "GET", query)).body.items as any[]).map((item) => item.number).sort((a, b) => a - b);
    expect(await numbers("?sourceBranch=sb%2Ffeature")).toEqual([mr.number, pr.number].sort((a, b) => a - b));
    expect(await numbers("?sourceBranch=sb%2Ffeature&kind=merge_request")).toEqual([mr.number]);
    expect(await numbers("?sourceBranch=sb%2Ffeature&kind=pull_request")).toEqual([pr.number]);
    expect(await numbers("?sourceBranch=sb%2Ffeature-2")).toEqual([other.number]);
    expect(await numbers("?sourceBranch=sb")).toEqual([]);
    expect(await numbers("?sourceBranch=SB%2FFEATURE")).toEqual([]); // branch names are case sensitive
    expect((await w.changes(w.bob, "PATCH", `/${mr.number}`, { state: "closed" })).status).toBe(200);
    expect(await numbers("?sourceBranch=sb%2Ffeature&kind=merge_request")).toEqual([]); // open ones by default
    expect(await numbers("?sourceBranch=sb%2Ffeature&kind=merge_request&state=closed")).toEqual([mr.number]);
    expect((await w.changes(null, "GET", "?sourceBranch=")).status).toBe(200); // empty: no filter
    expect((await w.changes(null, "GET", `?sourceBranch=${encodeURIComponent("a\u0001b")}`)).status).toBe(400);
    expect((await w.changes(null, "GET", `?sourceBranch=${"x".repeat(301)}`)).status).toBe(400);
  });
});

describe("required status checks", () => {
  test("block merging until every listed context succeeded on the head commit", async () => {
    w.protect("checked", { requiredStatusChecks: ["ci/build", "cd/review-app"] });
    await w.branch("checked", { "checked.txt": "base\n" }, { from: "main" });
    const head = await w.branch("rc-src", { "rc.txt": "1\n" });
    const mr = await w.openMr("rc-src", { targetBranch: "checked" });
    expect(mr.protection).toEqual({ pattern: "checked", requiredApprovals: 0, mergeRole: "write", requiredStatusChecks: ["ci/build", "cd/review-app"] });
    const blocker = (details: string) => `checked requires the status checks "ci/build", "cd/review-app" to succeed on the head commit; ${details}.`;
    expect(mr.mergeability.blockers).toEqual([blocker('"ci/build" has not reported, "cd/review-app" has not reported')]);
    expect(mr.permissions.merge).toBe(true); // bob may merge; the checks are what stands in the way
    const refused = await merge(mr.number);
    expect(refused.status).toBe(412);
    expect(refused.body.error.code).toBe("precondition_failed");
    expect(refused.body.error.details.blockers).toEqual([blocker('"ci/build" has not reported, "cd/review-app" has not reported')]);

    await report(head, "ci/build", "success");
    await report(head, "optional/lint", "failure"); // contexts that are not required never block
    const steps: [CommitStatusState, string][] = [
      ["pending", '"cd/review-app" is pending'],
      ["running", '"cd/review-app" is still running'],
      ["failure", '"cd/review-app" failed'],
      ["error", '"cd/review-app" reported an error'],
      ["cancelled", '"cd/review-app" was cancelled'],
    ];
    for (const [state, details] of steps) {
      await report(head, "cd/review-app", state);
      expect([state, (await detail(mr.number)).mergeability.blockers]).toEqual([state, [blocker(details)]]);
      expect([state, (await merge(mr.number)).status]).toEqual([state, 412]);
    }
    await report(head, "cd/review-app", "success");
    const ready = await detail(mr.number);
    expect(ready.mergeability.blockers).toEqual([]);
    expect(ready.headStatus).toBe("failure"); // optional/lint failed; only required contexts decide
    const merged = await merge(mr.number);
    expect(merged.status).toBe(200);
    expect(merged.body.state).toBe("merged");
    // A merged change has no blockers about checks any more.
    expect((await detail(mr.number)).mergeability.blockers.join(" ")).not.toContain("status check");
  });

  test("new commits need the checks again; one required context reads in the singular", async () => {
    w.protect("single", { requiredStatusChecks: ["ci/build"] });
    await w.branch("single", { "single.txt": "base\n" }, { from: "main" });
    const first = await w.branch("single-src", { "s1.txt": "1\n" });
    const mr = await w.openMr("single-src", { targetBranch: "single" });
    await report(first, "ci/build", "success");
    expect((await detail(mr.number)).mergeability.blockers).toEqual([]);
    const second = await w.branch("single-src", { "s2.txt": "2\n" });
    await w.settle();
    const pushed = await detail(mr.number);
    expect(pushed.headSha).toBe(second);
    expect(pushed.mergeability.blockers).toEqual(['single requires the status check "ci/build" to succeed on the head commit; "ci/build" has not reported.']);
    expect((await merge(mr.number)).status).toBe(412);
    await report(second, "ci/build", "success");
    expect((await merge(mr.number)).status).toBe(200);
  });

  test("rules without required checks, and branches without rules, are not affected", async () => {
    w.protect("unchecked", { requiredApprovals: 0 });
    await w.branch("unchecked", { "u.txt": "base\n" }, { from: "main" });
    const head = await w.branch("u-src", { "u1.txt": "1\n" });
    await report(head, "ci/build", "failure");
    const mr = await w.openMr("u-src", { targetBranch: "unchecked" });
    expect(mr.protection.requiredStatusChecks).toEqual([]);
    expect(mr.headStatus).toBe("failure");
    expect(mr.mergeability.blockers).toEqual([]);
    expect((await merge(mr.number)).status).toBe(200);
  });

  test("pull requests: statuses reported to the target repository count, statuses reported to the fork never do", async () => {
    w.protect("fork-target", { requiredStatusChecks: ["ci/build"] });
    await w.branch("fork-target", { "ft.txt": "base\n" }, { from: "main" });
    const fork: RepoRow = await w.fork(w.erin);
    const head = await w.branch("from-fork", { "ff.txt": "1\n" }, { repo: fork });
    const pr = await w.openPr(fork, w.erin, "from-fork", { targetBranch: "fork-target" });
    expect(pr.kind).toBe("pull_request");
    // The fork's owner can report on the fork, which proves nothing to the target repository.
    await report(head, "ci/build", "success", { as: w.erin, repo: `erin/${fork.name}` });
    let current = await detail(pr.number);
    expect(current.headStatus).toBe("none");
    expect(current.mergeability.blockers).toEqual(['fork-target requires the status check "ci/build" to succeed on the head commit; "ci/build" has not reported.']);
    // dave cannot write to alice/demo, so he cannot report there either.
    expect((await w.call(w.dave, "POST", `${w.api}/statuses/${head}`, { state: "success", context: "ci/build" })).status).toBe(403);
    // Someone with write on the target reports on the head, which the target holds as refs/pull/<n>/head.
    await report(head, "ci/build", "success");
    current = await detail(pr.number);
    expect(current.headStatus).toBe("success");
    expect(current.mergeability.blockers).toEqual([]);
    expect((await merge(pr.number)).status).toBe(200);
  });
});
