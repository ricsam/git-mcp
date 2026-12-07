/**
 * Commit statuses: who may report them, how reports are validated and limited, the current status per context, the
 * history, the combined state, the batch lookup for lists, audit, events, and what happens with archived and deleted
 * repositories.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { combineStatusStates, MAX_CONTEXTS_PER_COMMIT, MAX_STATUSES_PER_COMMIT } from "../../shared/statuses";
import type { CombinedStatus, CommitStatus, CommitStatusState, Page } from "../../shared/types";
import { createApiToken } from "../auth/core";
import { now } from "../db";
import type { CommitStatusEvent } from "../events";
import type { RepoRow } from "../repos-core";
import { type TestApp, testApp, type TestUser } from "../test-utils";
import { errorOf, get, getJson, gitText, send } from "./testing";

let t: TestApp;
let alice: TestUser, writer: TestUser, maintainer: TestUser, reader: TestUser, stranger: TestUser, root: TestUser;
let repo: RepoRow;
let open: RepoRow;
let main: string;
let counter = 0;
const events: CommitStatusEvent[] = [];

const api = (name = "ci") => `/api/repos/alice/${name}`;
const report = (user: TestUser | null, sha: string, body: unknown, name = "ci") => send(t, user, `${api(name)}/statuses/${sha}`, "POST", body);
const combined = (ref: string, name = "ci", user: TestUser | null = alice) => getJson<CombinedStatus>(t, user, `${api(name)}/commits/${ref}/status`);
const statuses = (ref: string, query = "", name = "ci") => getJson<Page<CommitStatus>>(t, alice, `${api(name)}/commits/${ref}/statuses${query}`);

/** A new commit on a branch of its own (statuses and limits of different tests never meet). */
async function freshCommit(target: RepoRow = repo): Promise<string> {
  const n = ++counter;
  return t.commit(target, { branch: `topic-${n}`, from: "main", files: { [`f${n}.txt`]: `${n}\n` } });
}

async function ok<T = any>(res: Response, status: number): Promise<T> {
  const text = await res.text();
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

/** Rows straight into the table, for the limits. */
function insertRows(sha: string, count: number, context: (i: number) => string, target: RepoRow = repo) {
  const insert = t.ctx.db.query("INSERT INTO commit_statuses (id, repo_id, sha, context, state, created_at) VALUES (?, ?, ?, ?, 'success', ?)");
  t.ctx.db.transaction(() => {
    for (let i = 0; i < count; i++) insert.run(crypto.randomUUID(), target.id, sha, context(i), now());
  })();
}

function auditOf(sha: string): Record<string, unknown>[] {
  const rows = t.ctx.db.query("SELECT actor_id, target_id, details FROM audit_log WHERE action = 'repo.status.create' ORDER BY id").all() as { actor_id: string; target_id: string; details: string }[];
  return rows.map((row) => ({ actorId: row.actor_id, targetId: row.target_id, ...JSON.parse(row.details) })).filter((entry) => entry.sha === sha);
}

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice" });
  writer = t.user({ name: "Wanda Writer", handle: "writer" });
  maintainer = t.user({ name: "Max", handle: "maintainer" });
  reader = t.user({ name: "Rita", handle: "reader" });
  stranger = t.user({ name: "Sam", handle: "stranger" });
  root = t.user({ name: "Root", handle: "root", role: "admin" });
  repo = await t.repo({ owner: alice, name: "ci", visibility: "private", init: true });
  open = await t.repo({ owner: alice, name: "open", visibility: "public", init: true });
  for (const target of [repo, open]) {
    t.collaborator(target, writer, "write");
    t.collaborator(target, maintainer, "maintain");
    t.collaborator(target, reader, "read");
  }
  main = (await t.head(repo, "main"))!;
  t.ctx.events.on("commit.status", (event) => {
    events.push(event);
  });
});

afterAll(() => t.cleanup());

describe("POST /api/repos/:owner/:repo/statuses/:sha", () => {
  test("a writer reports a status; the answer is the status with its creator", async () => {
    const sha = await freshCommit();
    const status = await ok<CommitStatus>(await report(writer, sha, { state: "success", context: "  ci/build  ", description: "  All 120 tests passed ", targetUrl: "https://ci.example.com/runs/7?tab=log" }), 201);
    expect(status).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      sha,
      context: "ci/build",
      state: "success",
      description: "All 120 tests passed",
      targetUrl: "https://ci.example.com/runs/7?tab=log",
      creator: { id: writer.user.id, handle: "writer", name: "Wanda Writer" },
      createdAt: expect.any(String),
    });
    expect(Date.parse(status.createdAt)).toBeGreaterThan(Date.now() - 60_000);
    expect((await combined(sha)).statuses).toEqual([status]);
  });

  test("description and target URL are optional: missing, null and empty mean none", async () => {
    const sha = await freshCommit();
    for (const extra of [{}, { description: null, targetUrl: null }, { description: "   ", targetUrl: "" }]) {
      const status = await ok<CommitStatus>(await report(writer, sha, { state: "pending", context: "ci/optional", ...extra }), 201);
      expect([JSON.stringify(extra), status.description, status.targetUrl]).toEqual([JSON.stringify(extra), null, null]);
    }
  });

  test("every state can be reported; the SHA may be given in capitals", async () => {
    const sha = await freshCommit();
    for (const state of ["pending", "running", "success", "failure", "error", "cancelled"] as const)
      expect((await ok<CommitStatus>(await report(writer, sha.toUpperCase(), { state, context: `state/${state}` }), 201)).state).toBe(state);
    expect((await combined(sha)).totalCount).toBe(6);
    const error = await errorOf(await report(writer, sha, { state: "done", context: "x" }));
    expect([error.status, error.code]).toEqual([400, "invalid_request"]);
  });

  test("the SHA must be a full commit SHA of this repository", async () => {
    const tree = await gitText(t, repo.id, ["rev-parse", "main^{tree}"]);
    const blob = await gitText(t, repo.id, ["rev-parse", "main:README.md"]);
    await ok(await send(t, alice, `${api()}/tags`, "POST", { name: `annotated-${++counter}`, from: "main", message: "A release" }), 201);
    const tagObject = await gitText(t, repo.id, ["rev-parse", `refs/tags/annotated-${counter}`]);
    const otherRepoCommit = (await t.head(open, "main"))!;
    const body = { state: "success", context: "ci/build" };
    for (const sha of [main.slice(0, 7), main.slice(0, 39), `${main}0`, "main", "z".repeat(40), `${main.slice(0, 39)} `]) {
      const error = await errorOf(await report(writer, encodeURIComponent(sha), body));
      expect([sha, error.status]).toEqual([sha, 400]);
    }
    for (const sha of ["0".repeat(40), "1234567890".repeat(4), tree.trim(), blob.trim(), tagObject.trim(), otherRepoCommit]) {
      const error = await errorOf(await report(writer, sha, body));
      expect([sha, error.status, error.message]).toEqual([sha, 404, "Commit not found"]);
    }
  });

  test("the body is strict and every field is checked", async () => {
    const sha = await freshCommit();
    const bad: unknown[] = [
      { context: "ci" },
      { state: "success" },
      { state: "success", context: "" },
      { state: "success", context: "   " },
      { state: "success", context: "x".repeat(101) },
      { state: "success", context: "two\nlines" },
      { state: "success", context: "tab\there" },
      { state: "success", context: "bidi\u202eevil" },
      { state: "success", context: "zero\u200bwidth" },
      { state: "success", context: 42 },
      { state: "success", context: "ci", description: "x".repeat(301) },
      { state: "success", context: "ci", description: "line one\nline two" },
      { state: "success", context: "ci", description: "carriage\rreturn" },
      { state: "success", context: "ci", targetUrl: "ci.example.com/run/1" },
      { state: "success", context: "ci", targetUrl: "/relative/path" },
      { state: "success", context: "ci", targetUrl: "javascript:alert(1)" },
      { state: "success", context: "ci", targetUrl: "ftp://ci.example.com/run" },
      { state: "success", context: "ci", targetUrl: "https://user:secret@ci.example.com/run" },
      { state: "success", context: "ci", targetUrl: "https://ci.example.com/a b" },
      { state: "success", context: "ci", targetUrl: `https://ci.example.com/${"x".repeat(2000)}` },
      { state: "success", context: "ci", url: "https://ci.example.com" },
      { state: "success", context: "ci", target_url: "https://ci.example.com" },
      { state: "SUCCESS", context: "ci" },
      [],
      "not json",
    ];
    for (const body of bad) {
      const error = await errorOf(await report(writer, sha, body));
      expect([JSON.stringify(body).slice(0, 80), error.status, error.code]).toEqual([JSON.stringify(body).slice(0, 80), 400, "invalid_request"]);
    }
    // Limits are inclusive; spaces inside a context and other scripts are fine.
    for (const context of ["x".repeat(100), "deploy / staging", "Prüfung: Läuft", "👩‍💻 review"])
      expect((await ok<CommitStatus>(await report(writer, sha, { state: "success", context, description: "d".repeat(300), targetUrl: `http://ci.example.com/${"x".repeat(1975)}` }), 201)).context).toBe(context);
    expect(auditOf(sha)).toHaveLength(4); // refused reports are not audited
  });

  test("who may report: write on the repository and the write scope", async () => {
    const sha = await freshCommit();
    const body = { state: "success", context: "ci/who" };
    expect((await report(null, sha, body)).status).toBe(404); // private: anonymous callers are not told it exists
    expect((await report(stranger, sha, body)).status).toBe(404);
    expect((await report(reader, sha, body)).status).toBe(403);
    for (const who of [writer, maintainer, alice, root]) expect([who.user.handle, (await report(who, sha, body)).status]).toEqual([who.user.handle, 201]);

    const openSha = (await t.head(open, "main"))!;
    expect((await report(null, openSha, body, "open")).status).toBe(401); // public: sign in first
    expect((await report(stranger, openSha, body, "open")).status).toBe(403);
    expect((await report(reader, openSha, body, "open")).status).toBe(403);

    // A read-only token of someone who may write is refused, and so is the token an MCP client got (outside /mcp).
    const readOnly = t.user({ handle: `read-only-${++counter}`, scopes: ["read"] });
    t.collaborator(repo, readOnly, "write");
    const refused = await errorOf(await report(readOnly, sha, body));
    expect([refused.status, refused.message]).toEqual([403, "This token lacks the write scope"]);
    const oauth = createApiToken(t.ctx.db, { userId: writer.user.id, name: "agent", scopes: ["read", "write"], source: "oauth", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const viaOauth = await t.request(`${api()}/statuses/${sha}`, { method: "POST", headers: { Authorization: `Bearer ${oauth.token}` }, body: JSON.stringify(body) });
    expect(viaOauth.status).toBe(403);
    expect((await errorOf(viaOauth)).message).toContain("MCP");

    // A browser session works from the app's own origin only.
    const session = writer.sessionHeaders();
    expect((await t.request(`${api()}/statuses/${sha}`, { method: "POST", headers: session, body: JSON.stringify(body) })).status).toBe(201);
    expect((await t.request(`${api()}/statuses/${sha}`, { method: "POST", headers: { Cookie: session.Cookie! }, body: JSON.stringify(body) })).status).toBe(403);
    expect((await t.request(`${api()}/statuses/${sha}`, { method: "POST", headers: { ...session, Origin: "https://evil.example" }, body: JSON.stringify(body) })).status).toBe(403);
    expect((await combined(sha)).statuses.map((s) => s.creator?.handle)).toEqual(["writer"]); // the newest report of the context
  });

  test("unknown repositories are 404, archived ones refuse reports but can still be read", async () => {
    const body = { state: "success", context: "ci/archived" };
    expect((await report(alice, main, body, "no-such-repo")).status).toBe(404);
    const archived = await t.repo({ owner: alice, name: `archived-${++counter}`, visibility: "private", init: true });
    t.collaborator(archived, writer, "write");
    const sha = (await t.head(archived, "main"))!;
    await ok(await report(writer, sha, body, archived.name), 201);
    await ok(await send(t, alice, api(archived.name), "PATCH", { archived: true }), 200);
    const refused = await errorOf(await report(writer, sha, body, archived.name));
    expect([refused.status, refused.message]).toEqual([403, "This repository is archived and read-only"]);
    expect((await report(alice, sha, body, archived.name)).status).toBe(403);
    expect((await combined(sha, archived.name)).totalCount).toBe(1);
  });

  test("each report is audited with the commit, context and state, never the description or URL; and an event says so", async () => {
    const sha = await freshCommit();
    events.length = 0;
    const status = await ok<CommitStatus>(await report(writer, sha, { state: "failure", context: "ci/audit", description: "secret-ish text", targetUrl: "https://ci.example.com/private/run" }), 201);
    expect(auditOf(sha)).toEqual([{ actorId: writer.user.id, targetId: repo.id, fullName: "alice/ci", sha, context: "ci/audit", state: "failure" }]);
    expect(events).toEqual([{ repoId: repo.id, actorId: writer.user.id, statusId: status.id, sha, context: "ci/audit", state: "failure" }]);
  });
});

describe("reading statuses", () => {
  let sha: string;

  beforeAll(async () => {
    sha = await freshCommit();
    // a: pending → running → success; b: pending → failure (reported last)
    for (const [context, state] of [["a", "pending"], ["a", "running"], ["b", "pending"], ["a", "success"], ["b", "failure"]] as const) await ok(await report(writer, sha, { state, context: `ci/${context}` }), 201);
  });

  test("the current status of each context, the most recently updated first", async () => {
    const page = await statuses(sha);
    expect(page.items.map((s) => [s.context, s.state])).toEqual([["ci/b", "failure"], ["ci/a", "success"]]);
    expect(page.nextCursor).toBeNull();
  });

  test("history=1: every status, newest first, in pages", async () => {
    const all = await statuses(sha, "?history=1");
    expect(all.items.map((s) => `${s.context}:${s.state}`)).toEqual(["ci/b:failure", "ci/a:success", "ci/b:pending", "ci/a:running", "ci/a:pending"]);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Page<CommitStatus> = await statuses(sha, `?history=1&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.items.map((s) => `${s.context}:${s.state}`));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect([pages, seen]).toEqual([3, all.items.map((s) => `${s.context}:${s.state}`)]);
    // The current statuses page the same way.
    const first = await statuses(sha, "?limit=1");
    expect(first.items.map((s) => s.context)).toEqual(["ci/b"]);
    const second = await statuses(sha, `?limit=1&cursor=${first.nextCursor}`);
    expect([second.items.map((s) => s.context), second.nextCursor]).toEqual([["ci/a"], null]);
    // A cursor belongs to its listing.
    const historyCursor = (await statuses(sha, "?history=1&limit=1")).nextCursor!;
    expect((await get(t, alice, `${api()}/commits/${sha}/statuses?cursor=${historyCursor}`)).status).toBe(400);
    expect((await get(t, alice, `${api()}/commits/${sha}/statuses?history=1&cursor=garbage`)).status).toBe(400);
    expect((await get(t, alice, `${api()}/commits/${sha}/statuses?history=maybe`)).status).toBe(400);
  });

  test("the combined status: failure, pending, success or none", async () => {
    expect(await combined(sha)).toMatchObject({ sha, state: "failure", totalCount: 2 });
    expect((await combined(sha)).statuses.map((s) => s.context)).toEqual(["ci/b", "ci/a"]);
    const quiet = await freshCommit();
    expect(await combined(quiet)).toEqual({ sha: quiet, state: "none", totalCount: 0, statuses: [] });
    expect(await statuses(quiet)).toEqual({ items: [], nextCursor: null });
    // The newest status of a context counts: a failure that is followed by a success is a success.
    const fixed = await freshCommit();
    const states = async (...reports: [string, CommitStatusState][]) => {
      for (const [context, state] of reports) await ok(await report(writer, fixed, { state, context }), 201);
      return (await combined(fixed)).state;
    };
    expect(await states(["build", "failure"])).toBe("failure");
    expect(await states(["build", "success"])).toBe("success");
    expect(await states(["deploy", "running"])).toBe("pending");
    expect(await states(["lint", "pending"])).toBe("pending");
    expect(await states(["deploy", "success"], ["lint", "success"])).toBe("success");
    expect(await states(["lint", "cancelled"])).toBe("failure");
    expect(await states(["lint", "success"], ["deploy", "error"])).toBe("failure");
  });

  test("the commit can be named like in the other commit routes: SHA, abbreviation, branch, tag, HEAD", async () => {
    const tip = await t.commit(repo, { branch: "feature/with-slash", from: "main", files: { "slash.txt": "x\n" } });
    await ok(await report(writer, tip, { state: "success", context: "ci/named" }), 201);
    await ok(await send(t, alice, `${api()}/tags`, "POST", { name: "v-named", from: tip }), 201);
    for (const ref of [tip, tip.slice(0, 8), "feature%2Fwith-slash", "v-named", "refs%2Fheads%2Ffeature%2Fwith-slash"]) {
      const status = await combined(ref);
      expect([ref, status.sha, status.state]).toEqual([ref, tip, "success"]);
      expect([ref, (await statuses(ref)).items.length]).toEqual([ref, 1]);
    }
    expect((await combined("HEAD")).sha).toBe((await t.head(repo, "main"))!);
    for (const ref of ["no-such-branch", "0".repeat(40), "deadbeef"]) {
      const error = await errorOf(await get(t, alice, `${api()}/commits/${ref}/status`));
      expect([ref, error.status, error.message]).toEqual([ref, 404, "Ref not found"]);
    }
    expect((await get(t, alice, `${api()}/commits/${encodeURIComponent("bad\u0001ref")}/statuses`)).status).toBe(400);
    const empty = await t.repo({ owner: alice, name: `empty-${++counter}`, visibility: "private" });
    const missing = await errorOf(await get(t, alice, `${api(empty.name)}/commits/main/status`));
    expect([missing.status, missing.details]).toEqual([404, { empty: true }]);
  });

  test("everyone who can read the repository reads its statuses; nobody else learns anything", async () => {
    for (const who of [reader, writer, root]) expect([who.user.handle, (await get(t, who, `${api()}/commits/${sha}/status`)).status]).toEqual([who.user.handle, 200]);
    for (const who of [stranger, null]) {
      for (const path of [`/commits/${sha}/status`, `/commits/${sha}/statuses`, `/statuses?shas=${sha}`]) expect([path, (await get(t, who, `${api()}${path}`)).status]).toEqual([path, 404]);
    }
    const openSha = (await t.head(open, "main"))!;
    await ok(await report(writer, openSha, { state: "success", context: "ci/public" }, "open"), 201);
    expect((await combined(openSha, "open", null)).statuses.map((s) => s.creator?.handle)).toEqual(["writer"]);
    // Statuses belong to their repository: the same commit in a fork has none of them.
    const fork = await t.repo({ owner: stranger, name: "open-fork", visibility: "public", forkOf: open });
    const forkStatus = await getJson<CombinedStatus>(t, stranger, `/api/repos/stranger/${fork.name}/commits/${openSha}/status`);
    expect(forkStatus).toEqual({ sha: openSha, state: "none", totalCount: 0, statuses: [] });
  });
});

describe("GET /api/repos/:owner/:repo/statuses?shas=", () => {
  test("the combined statuses of several commits in the order asked, each once", async () => {
    const [one, two, three] = [await freshCommit(), await freshCommit(), await freshCommit()];
    await ok(await report(writer, one, { state: "success", context: "ci/build" }), 201);
    await ok(await report(writer, two, { state: "running", context: "ci/build" }), 201);
    await ok(await report(writer, two, { state: "success", context: "ci/lint" }), 201);
    const list = await getJson<CombinedStatus[]>(t, reader, `${api()}/statuses?shas=${three},${two.toUpperCase()},${one},${three}`);
    expect(list.map((s) => [s.sha, s.state, s.totalCount])).toEqual([
      [three, "none", 0],
      [two, "pending", 2],
      [one, "success", 1],
    ]);
    expect(list[1]!.statuses.map((s) => s.context)).toEqual(["ci/lint", "ci/build"]);
    // SHAs of no commit here simply have nothing.
    expect(await getJson<CombinedStatus[]>(t, reader, `${api()}/statuses?shas=${"a".repeat(40)}`)).toEqual([{ sha: "a".repeat(40), state: "none", totalCount: 0, statuses: [] }]);
  });

  test("1 to 100 full SHAs", async () => {
    const many = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(40, "0"));
    expect(await getJson<CombinedStatus[]>(t, alice, `${api()}/statuses?shas=${many.join(",")}`)).toHaveLength(100);
    for (const query of ["", "?shas=", "?shas=,", `?shas=${[...many, "f".repeat(40)].join(",")}`, `?shas=${main.slice(0, 7)}`, "?shas=main", `?shas=${main},nope`]) {
      const error = await errorOf(await get(t, alice, `${api()}/statuses${query}`));
      expect([query.slice(0, 60), error.status]).toEqual([query.slice(0, 60), 400]);
    }
  });
});

describe("limits", () => {
  test(`a commit collects at most ${MAX_STATUSES_PER_COMMIT} statuses`, async () => {
    const sha = await freshCommit();
    insertRows(sha, MAX_STATUSES_PER_COMMIT - 1, (i) => `bulk/${i % 10}`);
    await ok(await report(writer, sha, { state: "success", context: "bulk/0" }), 201);
    const refused = await errorOf(await report(writer, sha, { state: "success", context: "bulk/0" }));
    expect([refused.status, refused.code, refused.details]).toEqual([409, "conflict", { reason: "too_many_statuses", limit: MAX_STATUSES_PER_COMMIT }]);
    expect((t.ctx.db.query("SELECT count(*) AS n FROM commit_statuses WHERE sha = ?").get(sha) as { n: number }).n).toBe(MAX_STATUSES_PER_COMMIT);
    // Other commits are not affected.
    await ok(await report(writer, await freshCommit(), { state: "success", context: "bulk/0" }), 201);
  });

  test(`at most ${MAX_CONTEXTS_PER_COMMIT} contexts report on one commit; they can keep reporting`, async () => {
    const sha = await freshCommit();
    insertRows(sha, MAX_CONTEXTS_PER_COMMIT, (i) => `ctx/${i}`);
    const refused = await errorOf(await report(writer, sha, { state: "success", context: "ctx/new" }));
    expect([refused.status, refused.details]).toEqual([409, { reason: "too_many_contexts", limit: MAX_CONTEXTS_PER_COMMIT }]);
    await ok(await report(writer, sha, { state: "failure", context: "ctx/7" }), 201);
    const status = await combined(sha);
    expect([status.totalCount, status.state, status.statuses[0]!.context]).toEqual([MAX_CONTEXTS_PER_COMMIT, "failure", "ctx/7"]);
  });
});

describe("the life of statuses", () => {
  test("deleting a repository deletes its statuses", async () => {
    const doomed = await t.repo({ owner: alice, name: `doomed-${++counter}`, visibility: "private", init: true });
    const sha = (await t.head(doomed, "main"))!;
    await ok(await report(alice, sha, { state: "success", context: "ci/build" }, doomed.name), 201);
    const count = () => (t.ctx.db.query("SELECT count(*) AS n FROM commit_statuses WHERE repo_id = ?").get(doomed.id) as { n: number }).n;
    expect(count()).toBe(1);
    await ok(await send(t, alice, api(doomed.name), "DELETE", { confirm: `alice/${doomed.name}` }), 204);
    expect(count()).toBe(0);
  });

  test("statuses stay with their commit when the branch moves on", async () => {
    const first = await freshCommit();
    await ok(await report(writer, first, { state: "success", context: "ci/build" }), 201);
    const branch = `topic-${counter}`;
    const second = await t.commit(repo, { branch, files: { "later.txt": "later\n" } });
    expect((await combined(branch)).sha).toBe(second);
    expect((await combined(branch)).state).toBe("none");
    expect((await combined(first)).state).toBe("success");
  });

  test("the combined state: failure beats pending beats success; none without statuses", () => {
    expect(combineStatusStates([])).toBe("none");
    expect(combineStatusStates(["success"])).toBe("success");
    expect(combineStatusStates(["success", "pending"])).toBe("pending");
    expect(combineStatusStates(["running", "success"])).toBe("pending");
    for (const failed of ["failure", "error", "cancelled"] as const) expect(combineStatusStates(["success", "pending", failed, "running"])).toBe("failure");
  });
});

test("anonymous browser requests without the app's origin are refused before anything else", async () => {
  const res = await t.request(`${api("open")}/statuses/${main}`, { method: "POST", headers: { Origin: "https://evil.example" }, body: JSON.stringify({ state: "success", context: "x" }) });
  expect(res.status).toBe(403);
});
