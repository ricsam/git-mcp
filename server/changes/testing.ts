/**
 * Test fixtures for the changes module: a world with a repository and people in every role, request helpers, and
 * shortcuts for branches, forks, branch protection and git inspection.
 */
import type { RepoRole, Visibility } from "../../shared/types";
import { now } from "../db";
import { repoGit } from "../git/read";
import type { Identity } from "../git/store";
import { createCommit, writeTree } from "../git/write";
import type { RepoRow } from "../repos-core";
import { type TestApp, TEST_AUTHOR, TEST_BASE_URL, testApp, type TestUser } from "../test-utils";

export interface Reply {
  status: number;
  body: any;
}

export interface World {
  t: TestApp;
  /** Owner (admin) of alice/demo. */
  alice: TestUser;
  /** Collaborator with write. */
  bob: TestUser;
  /** Collaborator with read. */
  carol: TestUser;
  /** Signed in, no role. */
  dave: TestUser;
  /** Another collaborator with write. */
  erin: TestUser;
  /** Instance administrator. */
  admin: TestUser;
  repo: RepoRow;
  /** "/api/repos/alice/demo" */
  api: string;
  /** The commit main points at after the initial README. */
  base: string;
  call(user: TestUser | null, method: string, path: string, body?: unknown): Promise<Reply>;
  /** GET/POST … under /api/repos/alice/demo/changes. */
  changes(user: TestUser | null, method: string, suffix: string, body?: unknown): Promise<Reply>;
  /** Commits files to a branch (created from `from`, default main) and emits the push event. */
  branch(name: string, files: Record<string, string | null>, opts?: { from?: string; message?: string; repo?: RepoRow; author?: Identity }): Promise<string>;
  /** A fork of alice/demo owned by `owner` (a copy of its branches). */
  fork(owner: TestUser, visibility?: Visibility): Promise<RepoRow>;
  /** Opens a merge request (as bob unless told otherwise) and returns the ChangeRequest. */
  openMr(sourceBranch: string, opts?: { as?: TestUser; title?: string; targetBranch?: string; draft?: boolean; body?: string }): Promise<any>;
  /** Opens a pull request from `fork` (as the fork's owner unless told otherwise). */
  openPr(fork: RepoRow, owner: TestUser, sourceBranch: string, opts?: { title?: string; targetBranch?: string }): Promise<any>;
  /** A branch that starts a history of its own (no commit in common with main); returns its commit. Emits the push event. */
  orphan(name: string, files?: Record<string, string>): Promise<string>;
  /** Adds a branch protection rule to alice/demo. */
  protect(pattern: string, rule?: Partial<{ pushRole: RepoRole | "nobody"; mergeRole: RepoRole; requiredApprovals: number; dismissStaleApprovals: boolean; allowForcePush: boolean; allowDeletion: boolean; requiredStatusChecks: string[] }>): void;
  /** Runs git in a repository (default: alice/demo) and returns trimmed stdout. */
  git(args: string[], repo?: RepoRow): Promise<string>;
  /** Waits for the event handlers to finish. */
  settle(): Promise<void>;
  cleanup(): Promise<void>;
}

export async function world(opts: { visibility?: Visibility } = {}): Promise<World> {
  const t = await testApp();
  const alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  const bob = t.user({ name: "Bob", handle: "bob", email: "bob@example.com" });
  const carol = t.user({ name: "Carol", handle: "carol", email: "carol@example.com" });
  const dave = t.user({ name: "Dave", handle: "dave", email: "dave@example.com" });
  const erin = t.user({ name: "Erin", handle: "erin", email: "erin@example.com" });
  const admin = t.user({ name: "Admin", handle: "root-admin", email: "admin@example.com", role: "admin" });
  const repo = await t.repo({ owner: alice, name: "demo", visibility: opts.visibility ?? "public", init: true });
  t.collaborator(repo, bob, "write");
  t.collaborator(repo, carol, "read");
  t.collaborator(repo, erin, "write");
  const api = "/api/repos/alice/demo";
  const base = (await t.head(repo, "main"))!;

  const call: World["call"] = async (user, method, path, body) => {
    const init: RequestInit = { method };
    if (body !== undefined) init.body = JSON.stringify(body);
    // Anonymous mutations are browser-style requests: they need the same-origin header.
    if (!user && method !== "GET") init.headers = { Origin: TEST_BASE_URL };
    const res = await (user ? user.request(path, init) : t.request(path, init));
    const text = await res.text();
    let parsed: any = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, body: parsed };
  };

  const w: World = {
    t,
    alice,
    bob,
    carol,
    dave,
    erin,
    admin,
    repo,
    api,
    base,
    call,
    changes: (user, method, suffix, body) => call(user, method, `${api}/changes${suffix}`, body),
    async branch(name, files, o = {}) {
      const target = o.repo ?? repo;
      const exists = !!(await t.head(target, name));
      return t.commit(target, { branch: name, from: exists ? undefined : (o.from ?? "main"), files, message: o.message, author: o.author });
    },
    async fork(owner, visibility) {
      const fork = await t.repo({ owner, name: "demo", visibility: visibility ?? repo.visibility, forkOf: repo });
      return fork;
    },
    async openMr(sourceBranch, o = {}) {
      const reply = await call(o.as ?? bob, "POST", `${api}/changes`, { title: o.title ?? `Merge ${sourceBranch}`, sourceBranch, targetBranch: o.targetBranch, draft: o.draft, body: o.body });
      if (reply.status !== 201) throw new Error(`opening a merge request failed: ${reply.status} ${JSON.stringify(reply.body)}`);
      return reply.body;
    },
    async openPr(fork, owner, sourceBranch, o = {}) {
      const reply = await call(owner, "POST", `${api}/changes`, { title: o.title ?? `Pull ${sourceBranch}`, sourceRepo: `${owner.user.handle}/${fork.name}`, sourceBranch, targetBranch: o.targetBranch });
      if (reply.status !== 201) throw new Error(`opening a pull request failed: ${reply.status} ${JSON.stringify(reply.body)}`);
      return reply.body;
    },
    async orphan(name, files = { "orphan.txt": "alone\n" }) {
      const r = repoGit(t.ctx.repos, repo.id);
      const tree = await writeTree(r, null, Object.entries(files).map(([path, content]) => ({ path, content })));
      const sha = await createCommit(r, { tree, parents: [], message: "A history of its own\n", author: TEST_AUTHOR });
      const old = await t.head(repo, name);
      await r.git.run(["update-ref", `refs/heads/${name}`, sha], { gitDir: r.gitDir });
      await t.ctx.events.emit("push", { repoId: repo.id, actorId: null, updates: [{ ref: `refs/heads/${name}`, oldSha: old ?? "0".repeat(40), newSha: sha }], source: "push" });
      return sha;
    },
    protect(pattern, rule = {}) {
      t.ctx.db
        .query(
          `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, required_status_checks, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          repo.id,
          pattern,
          rule.pushRole ?? "write",
          rule.mergeRole ?? "write",
          rule.allowForcePush ? 1 : 0,
          rule.allowDeletion ? 1 : 0,
          rule.requiredApprovals ?? 0,
          rule.dismissStaleApprovals === false ? 0 : 1,
          JSON.stringify(rule.requiredStatusChecks ?? []),
          now(),
          now(),
        );
    },
    async git(args, target = repo) {
      const r = repoGit(t.ctx.repos, target.id);
      return (await r.git.text(args, { gitDir: r.gitDir })).trim();
    },
    settle: () => t.ctx.events.drain(),
    cleanup: () => t.cleanup(),
  };
  return w;
}
