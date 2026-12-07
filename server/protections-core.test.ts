import { afterAll, beforeAll, expect, test } from "bun:test";
import { ZERO_SHA } from "../shared/refs";
import { now } from "./db";
import { fetchFromRepo } from "./git/write";
import { repoGit } from "./git/read";
import { protectionFor, refUpdateProblem } from "./protections-core";
import type { RepoRow } from "./repos-core";
import { type TestApp, testApp } from "./test-utils";

let t: TestApp;
let repo: RepoRow;
const A = "a".repeat(40);
const B = "b".repeat(40);

beforeAll(async () => {
  t = await testApp();
  const alice = t.user({ handle: "alice" });
  repo = await t.repo({ owner: alice, name: "rules", init: true });
  const insert = t.ctx.db.query(
    `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'write', ?, ?, 0, 1, ?, ?)`,
  );
  insert.run(crypto.randomUUID(), repo.id, "main", "nobody", 0, 0, now(), now());
  insert.run(crypto.randomUUID(), repo.id, "release/*", "maintain", 0, 1, now(), now());
  insert.run(crypto.randomUUID(), repo.id, "release/special", "write", 1, 0, now(), now());
});

afterAll(() => t.cleanup());

const update = (ref: string, oldSha = A, newSha = B, forced = false) => ({ ref, oldSha, newSha, forced });

test("most specific rule wins", () => {
  expect(protectionFor(t.ctx.db, repo.id, "release/special")!.pattern).toBe("release/special");
  expect(protectionFor(t.ctx.db, repo.id, "release/1.0")!.pattern).toBe("release/*");
  expect(protectionFor(t.ctx.db, repo.id, "release/1/2")).toBeNull();
  expect(protectionFor(t.ctx.db, repo.id, "feature")).toBeNull();
});

test("refUpdateProblem", () => {
  const db = t.ctx.db;
  expect(refUpdateProblem(db, repo, "write", update("refs/heads/feature"))).toBeNull();
  expect(refUpdateProblem(db, repo, "read", update("refs/heads/feature"))).toContain("write access");
  expect(refUpdateProblem(db, repo, "admin", update("refs/pull/1/head"))).toContain("only branches");
  expect(refUpdateProblem(db, repo, "admin", update("refs/heads/main"))).toContain("must be merged");
  expect(refUpdateProblem(db, repo, "write", update("refs/heads/main"), { viaMerge: true })).toBeNull();
  expect(refUpdateProblem(db, repo, "admin", update("refs/heads/main", A, ZERO_SHA))).toContain("default branch");
  expect(refUpdateProblem(db, repo, "write", update("refs/heads/release/1"))).toContain("maintain");
  expect(refUpdateProblem(db, repo, "maintain", update("refs/heads/release/1"))).toBeNull();
  expect(refUpdateProblem(db, repo, "maintain", update("refs/heads/release/1", A, B, true))).toContain("force pushes");
  expect(refUpdateProblem(db, repo, "maintain", update("refs/heads/release/1", A, ZERO_SHA))).toBeNull();
  expect(refUpdateProblem(db, repo, "write", update("refs/heads/release/special", A, B, true))).toBeNull();
  expect(refUpdateProblem(db, repo, "write", update("refs/heads/release/special", A, ZERO_SHA))).toContain("cannot be deleted");
  expect(refUpdateProblem(db, repo, "write", update("refs/tags/v1", ZERO_SHA, B))).toBeNull();
  expect(refUpdateProblem(db, repo, "write", update("refs/tags/v1"))).toContain("maintainers");
  expect(refUpdateProblem(db, repo, "write", update("refs/heads/bad..name", ZERO_SHA, B))).toContain("Invalid branch name");
  expect(refUpdateProblem(db, { ...repo, archived_at: now() }, "admin", update("refs/heads/feature"))).toContain("archived");
});

test("fetchFromRepo copies a fork's branch into a ref of the target", async () => {
  const bob = t.user({ handle: "bob" });
  const fork = await t.repo({ owner: bob, name: "rules", forkOf: repo });
  const sha = await t.commit(fork, { branch: "fix", from: "main", files: { "fix.txt": "fixed\n" } });
  const target = repoGit(t.ctx.repos, repo.id);
  expect(await fetchFromRepo(target, t.ctx.repos.path(fork.id), "refs/heads/fix", "refs/pull/1/head")).toBe(sha);
  expect(await fetchFromRepo(target, t.ctx.repos.path(fork.id), "refs/heads/missing", "refs/pull/2/head")).toBeNull();
});
