/** Branch protection rules: validation, who may list and change them, and that the shared rule set follows them. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ZERO_SHA } from "../../shared/refs";
import type { BranchProtection } from "../../shared/types";
import { protectionFor, refUpdateProblem } from "../protections-core";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { MAX_PROTECTIONS_PER_REPO } from "./protections";
import { anonymousCaller, auditEntries, type Caller, del, get, patch, post, read } from "./testing";

let t: TestApp;
let anon: Caller;
let alice: TestUser, bob: TestUser, admin: TestUser;
let reader: TestUser, writer: TestUser, maintainer: TestUser, collabAdmin: TestUser;
let counter = 0;

async function fresh(visibility: "private" | "public" = "private"): Promise<RepoRow> {
  const repo = await t.repo({ owner: alice, name: `rules-${++counter}`, visibility });
  t.collaborator(repo, reader, "read");
  t.collaborator(repo, writer, "write");
  t.collaborator(repo, maintainer, "maintain");
  t.collaborator(repo, collabAdmin, "admin");
  return repo;
}
const url = (repo: RepoRow) => `/api/repos/alice/${repo.name}/protections`;
const rules = async (who: Caller, repo: RepoRow) => read<BranchProtection[]>(await get(who, url(repo)));

beforeAll(async () => {
  t = await testApp();
  anon = anonymousCaller(t);
  alice = t.user({ name: "Alice", handle: "alice" });
  bob = t.user({ name: "Bob", handle: "bob" });
  admin = t.user({ name: "Root", handle: "root-admin", role: "admin" });
  reader = t.user({ handle: "reader" });
  writer = t.user({ handle: "writer" });
  maintainer = t.user({ handle: "maintainer" });
  collabAdmin = t.user({ handle: "collab-admin" });
});

afterAll(() => t.cleanup());

describe("POST /api/repos/:owner/:repo/protections", () => {
  test("creates a rule; only the pattern is required, the rest defaults to the lightest protection", async () => {
    const repo = await fresh();
    const res = await post(maintainer, url(repo), { pattern: "main" });
    expect(res.status).toBe(201);
    const rule = await read<BranchProtection>(res);
    expect(rule).toMatchObject({
      pattern: "main",
      pushRole: "write",
      mergeRole: "write",
      allowForcePush: false,
      allowDeletion: false,
      requiredApprovals: 0,
      dismissStaleApprovals: true,
      requiredStatusChecks: [],
    });
    expect(rule.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rule.createdAt).toBe(rule.updatedAt);
    expect(await rules(alice, repo)).toEqual([rule]);
    expect(auditEntries(t, "repo.protection.create").find((e) => e.target_id === repo.id)).toMatchObject({ actor_id: maintainer.user.id, details: { protectionId: rule.id, pattern: "main" } });
  });

  test("all fields can be set", async () => {
    const repo = await fresh();
    const body = { pattern: "release/**", pushRole: "nobody", mergeRole: "maintain", allowForcePush: true, allowDeletion: true, requiredApprovals: 10, dismissStaleApprovals: false, requiredStatusChecks: ["ci/build"] };
    const rule = await read<BranchProtection>(await post(alice, url(repo), body));
    expect(rule).toMatchObject(body);
    for (const pushRole of ["read", "write", "maintain", "admin", "nobody"] as const) {
      const res = await post(alice, url(repo), { pattern: `push-${pushRole}`, pushRole });
      expect([pushRole, res.status]).toEqual([pushRole, 201]);
      expect((await read<BranchProtection>(res)).pushRole).toBe(pushRole);
    }
  });

  test("patterns: branch names with * and **; anything else is refused", async () => {
    const repo = await fresh();
    for (const pattern of ["main", "release/*", "release/**", "*", "**", "feature/*/ready", "v1.x", "hotfix-*"])
      expect([pattern, (await post(alice, url(repo), { pattern })).status]).toEqual([pattern, 201]);
    for (const pattern of ["", " ", "a b", "x..y", "refs/heads/main", "-x", "a:b", "a~b", "/lead", "trail/", "x.lock", "a//b", "x".repeat(251)])
      expect([pattern, (await post(alice, url(repo), { pattern })).status]).toEqual([pattern, 400]);
    expect((await post(alice, url(repo), {})).status).toBe(400);
    expect((await post(alice, url(repo), { pattern: 5 })).status).toBe(400);
  });

  test("roles and approvals are validated", async () => {
    const repo = await fresh();
    const bad: Record<string, unknown>[] = [
      { pushRole: "everyone" },
      { pushRole: "owner" },
      { mergeRole: "nobody" }, // only pushing can be reserved for merges
      { mergeRole: "boss" },
      { requiredApprovals: -1 },
      { requiredApprovals: 11 },
      { requiredApprovals: 1.5 },
      { requiredApprovals: "2" },
      { allowForcePush: "yes" },
      { dismissStaleApprovals: 0 },
      { id: "x" },
      { createdAt: "2026-01-01" },
    ];
    for (const extra of bad) expect([JSON.stringify(extra), (await post(alice, url(repo), { pattern: "main", ...extra })).status]).toEqual([JSON.stringify(extra), 400]);
    expect(await rules(alice, repo)).toEqual([]);
    for (const requiredApprovals of [0, 1, 5, 10]) expect((await post(alice, url(repo), { pattern: `approvals-${requiredApprovals}`, requiredApprovals })).status).toBe(201);
  });

  test("a pattern can only be used once per repository, exactly as written", async () => {
    const repo = await fresh();
    expect((await post(alice, url(repo), { pattern: "main" })).status).toBe(201);
    const duplicate = await post(alice, url(repo), { pattern: "main", pushRole: "admin" });
    expect(duplicate.status).toBe(409);
    expect((await read(duplicate)).error.code).toBe("conflict");
    expect((await post(alice, url(repo), { pattern: "Main" })).status).toBe(201); // branch names are case sensitive
    expect((await post(alice, url(repo), { pattern: "main*" })).status).toBe(201);
    expect((await post(alice, url(await fresh()), { pattern: "main" })).status).toBe(201); // another repository
    expect(await rules(alice, repo)).toHaveLength(3);
  });

  test("a repository has a limited number of rules", async () => {
    const repo = await fresh();
    const insert = t.ctx.db.query(
      "INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, created_at, updated_at) VALUES (?, ?, ?, 'write', 'write', '2026-01-01', '2026-01-01')",
    );
    for (let i = 0; i < MAX_PROTECTIONS_PER_REPO; i++) insert.run(crypto.randomUUID(), repo.id, `b${i}`);
    const res = await post(alice, url(repo), { pattern: "one-too-many" });
    expect(res.status).toBe(409);
    expect((await read(res)).error.message).toContain(String(MAX_PROTECTIONS_PER_REPO));
  });
});

describe("GET /api/repos/:owner/:repo/protections", () => {
  test("lists the rules by pattern for people with write access", async () => {
    const repo = await fresh();
    for (const pattern of ["zeta", "alpha", "release/*", "main"]) await post(alice, url(repo), { pattern });
    for (const who of [writer, maintainer, collabAdmin, alice, admin]) {
      const list = await rules(who, repo);
      expect([who.user.handle, list.map((r) => r.pattern)]).toEqual([who.user.handle, ["alpha", "main", "release/*", "zeta"]]);
    }
  });

  test("readers, strangers and anonymous callers do not see them", async () => {
    const repo = await fresh();
    expect((await get(reader, url(repo))).status).toBe(403);
    expect((await get(bob, url(repo))).status).toBe(404);
    expect((await get(anon, url(repo))).status).toBe(404);
    const open = await fresh("public");
    expect((await get(bob, url(open))).status).toBe(403); // can read the repository, not the rules
    expect((await get(anon, url(open))).status).toBe(401);
  });
});

describe("PATCH /api/repos/:owner/:repo/protections/:id", () => {
  test("changes only what is sent", async () => {
    const repo = await fresh();
    const rule = await read<BranchProtection>(await post(alice, url(repo), { pattern: "main", pushRole: "maintain", requiredApprovals: 2, allowDeletion: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const res = await patch(maintainer, `${url(repo)}/${rule.id}`, { requiredApprovals: 3, dismissStaleApprovals: false });
    expect(res.status).toBe(200);
    const changed = await read<BranchProtection>(res);
    expect(changed).toMatchObject({ id: rule.id, pattern: "main", pushRole: "maintain", mergeRole: "write", requiredApprovals: 3, allowDeletion: true, dismissStaleApprovals: false, createdAt: rule.createdAt });
    expect(changed.updatedAt > rule.updatedAt).toBe(true);
    expect(await rules(alice, repo)).toEqual([changed]);
    const entry = auditEntries(t, "repo.protection.update").find((e) => e.target_id === repo.id)!;
    expect(entry.details).toMatchObject({ protectionId: rule.id, changes: { requiredApprovals: { from: 2, to: 3 }, dismissStaleApprovals: { from: true, to: false } } });
    // The pattern can be renamed, roles can be switched to "nobody".
    const renamed = await read<BranchProtection>(await patch(alice, `${url(repo)}/${rule.id}`, { pattern: "trunk", pushRole: "nobody" }));
    expect(renamed).toMatchObject({ pattern: "trunk", pushRole: "nobody" });
    expect((await patch(alice, `${url(repo)}/${rule.id}`, {})).status).toBe(200); // nothing to change
  });

  test("validation as for new rules; a taken pattern conflicts", async () => {
    const repo = await fresh();
    const first = await read<BranchProtection>(await post(alice, url(repo), { pattern: "main" }));
    await post(alice, url(repo), { pattern: "develop" });
    expect((await patch(alice, `${url(repo)}/${first.id}`, { pattern: "develop" })).status).toBe(409);
    expect((await patch(alice, `${url(repo)}/${first.id}`, { pattern: "main" })).status).toBe(200); // its own pattern is fine
    for (const body of [{ pattern: "a b" }, { pattern: "" }, { pushRole: "everyone" }, { mergeRole: "nobody" }, { requiredApprovals: 11 }, { requiredApprovals: -1 }, { repoId: "x" }, { allowForcePush: null }])
      expect([JSON.stringify(body), (await patch(alice, `${url(repo)}/${first.id}`, body)).status]).toEqual([JSON.stringify(body), 400]);
    expect((await rules(alice, repo)).find((r) => r.id === first.id)).toMatchObject({ pattern: "main", pushRole: "write" });
  });

  test("a rule is only reachable through its own repository", async () => {
    const repo = await fresh();
    const other = await fresh();
    const rule = await read<BranchProtection>(await post(alice, url(repo), { pattern: "main" }));
    expect((await patch(alice, `${url(other)}/${rule.id}`, { requiredApprovals: 1 })).status).toBe(404);
    expect((await del(alice, `${url(other)}/${rule.id}`)).status).toBe(404);
    expect((await patch(alice, `${url(repo)}/not-an-id`, { requiredApprovals: 1 })).status).toBe(404);
    expect((await rules(alice, repo))[0]!.requiredApprovals).toBe(0);
  });
});

describe("DELETE /api/repos/:owner/:repo/protections/:id", () => {
  test("removes the rule", async () => {
    const repo = await fresh();
    const rule = await read<BranchProtection>(await post(alice, url(repo), { pattern: "main", pushRole: "nobody" }));
    expect((await del(maintainer, `${url(repo)}/${rule.id}`)).status).toBe(204);
    expect(await rules(alice, repo)).toEqual([]);
    expect((await del(alice, `${url(repo)}/${rule.id}`)).status).toBe(404);
    expect(auditEntries(t, "repo.protection.delete").find((e) => e.target_id === repo.id)).toMatchObject({ actor_id: maintainer.user.id, details: { pattern: "main", pushRole: "nobody" } });
  });
});

describe("who may change rules", () => {
  test("creating, changing and deleting need maintain", async () => {
    const callers: [string, TestUser | null, number][] = [
      ["anonymous", null, 404],
      ["stranger", bob, 404],
      ["reader", reader, 403],
      ["writer", writer, 403],
      ["maintainer", maintainer, 201],
      ["collaborator admin", collabAdmin, 201],
      ["owner", alice, 201],
      ["instance admin", admin, 201],
    ];
    for (const [label, who, created] of callers) {
      const repo = await fresh();
      const rule = await read<BranchProtection>(await post(alice, url(repo), { pattern: "existing" }));
      const call = who ?? anon;
      const changed = created === 201 ? 200 : created;
      const deleted = created === 201 ? 204 : created;
      expect([label, "create", (await post(call, url(repo), { pattern: "new" })).status]).toEqual([label, "create", created]);
      expect([label, "update", (await patch(call, `${url(repo)}/${rule.id}`, { requiredApprovals: 1 })).status]).toEqual([label, "update", changed]);
      expect([label, "delete", (await del(call, `${url(repo)}/${rule.id}`)).status]).toEqual([label, "delete", deleted]);
    }
    // A public repository: anonymous callers are asked to sign in, other signed-in users are refused.
    const open = await fresh("public");
    expect((await post(anon, url(open), { pattern: "x" })).status).toBe(401);
    expect((await post(bob, url(open), { pattern: "x" })).status).toBe(403);
  });

  test("tokens need the write scope", async () => {
    const readOnly = t.user({ handle: "ro-rules", scopes: ["read"] });
    await t.repo({ owner: readOnly, name: "mine", visibility: "private" });
    expect((await post(readOnly, "/api/repos/ro-rules/mine/protections", { pattern: "main" })).status).toBe(403);
    expect((await get(readOnly, "/api/repos/ro-rules/mine/protections")).status).toBe(200);
  });

  test("archived repositories keep their rules as they are", async () => {
    const repo = await fresh();
    const rule = await read<BranchProtection>(await post(alice, url(repo), { pattern: "main" }));
    await patch(alice, `/api/repos/alice/${repo.name}`, { archived: true });
    expect((await post(alice, url(repo), { pattern: "other" })).status).toBe(403);
    expect((await patch(alice, `${url(repo)}/${rule.id}`, { requiredApprovals: 2 })).status).toBe(403);
    expect((await del(alice, `${url(repo)}/${rule.id}`)).status).toBe(403);
    expect(await rules(alice, repo)).toEqual([rule]);
  });
});

describe("required status checks", () => {
  test("a rule lists the contexts that must succeed: none by default, trimmed, each once, in the order given", async () => {
    const repo = await fresh();
    expect((await read<BranchProtection>(await post(alice, url(repo), { pattern: "main" }))).requiredStatusChecks).toEqual([]);
    const res = await post(maintainer, url(repo), { pattern: "release/*", requiredStatusChecks: [" ci/build ", "cd/review-app", "ci/build", "deploy / staging"] });
    expect(res.status).toBe(201);
    const rule = await read<BranchProtection>(res);
    expect(rule.requiredStatusChecks).toEqual(["ci/build", "cd/review-app", "deploy / staging"]);
    expect((await rules(writer, repo)).find((r) => r.id === rule.id)).toEqual(rule);
    expect(auditEntries(t, "repo.protection.create").find((e) => e.details?.protectionId === rule.id)!.details).toMatchObject({ requiredStatusChecks: ["ci/build", "cd/review-app", "deploy / staging"] });
  });

  test("contexts are checked like the contexts of statuses, at most 20", async () => {
    const repo = await fresh();
    const bad: unknown[] = [[""], ["   "], ["x".repeat(101)], ["two\nlines"], ["bidi\u202e"], ["tab\tx"], [7], [null], "ci/build", null, { context: "ci" }, Array.from({ length: 21 }, (_, i) => `check-${i}`)];
    for (const requiredStatusChecks of bad) {
      const res = await post(alice, url(repo), { pattern: "main", requiredStatusChecks });
      expect([JSON.stringify(requiredStatusChecks).slice(0, 40), res.status]).toEqual([JSON.stringify(requiredStatusChecks).slice(0, 40), 400]);
    }
    expect(await rules(alice, repo)).toEqual([]);
    const twenty = Array.from({ length: 20 }, (_, i) => `check-${i}`);
    expect((await read<BranchProtection>(await post(alice, url(repo), { pattern: "main", requiredStatusChecks: [...twenty, "check-0"] }))).requiredStatusChecks).toEqual(twenty);
  });

  test("PATCH replaces the list, other changes keep it, and the audit log shows the change", async () => {
    const repo = await fresh();
    const rule = await read<BranchProtection>(await post(alice, url(repo), { pattern: "main", requiredStatusChecks: ["ci/build"] }));
    const kept = await read<BranchProtection>(await patch(alice, `${url(repo)}/${rule.id}`, { requiredApprovals: 1 }));
    expect(kept.requiredStatusChecks).toEqual(["ci/build"]);
    const updates = () => auditEntries(t, "repo.protection.update").filter((e) => e.details?.protectionId === rule.id);
    expect(updates()[0]!.details!.changes).toEqual({ requiredApprovals: { from: 0, to: 1 } });
    const changed = await read<BranchProtection>(await patch(maintainer, `${url(repo)}/${rule.id}`, { requiredStatusChecks: ["deploy", "ci/build"] }));
    expect(changed.requiredStatusChecks).toEqual(["deploy", "ci/build"]);
    expect(updates()[0]!.details!.changes).toEqual({ requiredStatusChecks: { from: ["ci/build"], to: ["deploy", "ci/build"] } });
    const same = updates().length;
    expect((await patch(alice, `${url(repo)}/${rule.id}`, { requiredStatusChecks: ["deploy", " ci/build"] })).status).toBe(200);
    expect(updates().length).toBe(same); // the same list again changes nothing
    expect((await patch(alice, `${url(repo)}/${rule.id}`, { requiredStatusChecks: ["ok", ""] })).status).toBe(400);
    expect((await read<BranchProtection>(await patch(alice, `${url(repo)}/${rule.id}`, { requiredStatusChecks: [] }))).requiredStatusChecks).toEqual([]);
  });
});

describe("the rules are the ones pushes and merges follow", () => {
  test("protectionFor and refUpdateProblem see rules created through the API", async () => {
    const repo = await fresh();
    await post(alice, url(repo), { pattern: "main", pushRole: "nobody", mergeRole: "maintain" });
    await post(alice, url(repo), { pattern: "release/*", pushRole: "maintain", allowDeletion: true });
    await post(alice, url(repo), { pattern: "release/special", pushRole: "write", allowForcePush: true });
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    expect(protectionFor(t.ctx.db, repo.id, "main")).toMatchObject({ push_role: "nobody", merge_role: "maintain" });
    expect(protectionFor(t.ctx.db, repo.id, "release/1.0")!.pattern).toBe("release/*");
    expect(protectionFor(t.ctx.db, repo.id, "release/special")!.pattern).toBe("release/special");
    const row = t.ctx.db.query("SELECT * FROM repositories WHERE id = ?").get(repo.id) as RepoRow;
    const update = (ref: string, oldSha = A, newSha = B, forced = false) => ({ ref, oldSha, newSha, forced });
    expect(refUpdateProblem(t.ctx.db, row, "admin", update("refs/heads/main"))).toContain("merge");
    expect(refUpdateProblem(t.ctx.db, row, "write", update("refs/heads/release/1.0"))).toContain("maintain");
    expect(refUpdateProblem(t.ctx.db, row, "maintain", update("refs/heads/release/1.0", A, ZERO_SHA))).toBeNull();
    expect(refUpdateProblem(t.ctx.db, row, "write", update("refs/heads/release/special", A, B, true))).toBeNull();
    // Deleting the rule lifts the protection.
    const [main] = (await rules(alice, repo)).filter((r) => r.pattern === "main");
    await del(alice, `${url(repo)}/${main!.id}`);
    expect(refUpdateProblem(t.ctx.db, row, "write", update("refs/heads/main"))).toBeNull();
  });
});
