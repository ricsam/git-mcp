/**
 * Test helpers: an isolated context (temporary DATA_DIR, migrated SQLite, repository store) and an app, plus helpers
 * to create users, groups, repositories and commits directly. Use from any module's *.test.ts:
 *
 *   const t = await testApp();
 *   const alice = t.user({ name: "Alice" });                    // { user, token, headers, request, json }
 *   const repo = await t.repo({ owner: alice, name: "demo", visibility: "private", init: true });
 *   await t.commit(repo, { branch: "main", files: { "src/a.ts": "export {}\n" }, message: "Add a" });
 *   const res = await alice.request("/api/repos/alice/demo");   // Bearer-authenticated, read+write+admin scopes
 *   await t.cleanup();
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupRole, RepoRole, SystemRole, TokenScope, Visibility } from "../shared/types";
import { SESSION_COOKIE } from "../shared/brand";
import { branchRef, ZERO_SHA } from "../shared/refs";
import { createApp, createContext } from "./app";
import { createApiToken, createSession } from "./auth/core";
import { loadConfig } from "./config";
import { now } from "./db";
import type { PushEvent } from "./events";
import { createGroup, type GroupRow } from "./groups-core";
import { commitOf, repoGit } from "./git/read";
import type { Identity } from "./git/store";
import { commitChanges } from "./git/write";
import type { App, AppContext } from "./http";
import { namespaceOfGroup, namespaceOfUser } from "./namespaces-core";
import { createRepository, getRepo, markPushed, type RepoRow } from "./repos-core";
import { createUser, type UserRow } from "./users-core";

export const TEST_BASE_URL = "http://127.0.0.1:3999";

export interface TestUser {
  user: UserRow;
  token: string;
  headers: Record<string, string>;
  /** app.request with this user's bearer token (JSON content type when a string body is given). */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** Like request, but parses JSON and throws with the error body on non-2xx. */
  json<T = any>(path: string, init?: RequestInit): Promise<T>;
  /** A browser-style session cookie header for this user (cookie + same-origin Origin for mutations). */
  sessionHeaders(): Record<string, string>;
  /** HTTP Basic credentials as git sends them (user name + token as password). */
  basicAuth(): string;
}

export interface TestRepoInput {
  /** A user (their personal namespace) or a group (its namespace). */
  owner: TestUser | GroupRow;
  name: string;
  visibility?: Visibility;
  description?: string;
  defaultBranch?: string;
  /** Create an initial README.md commit. */
  init?: boolean;
  forkOf?: RepoRow;
  createdBy?: TestUser;
}

export interface TestCommitInput {
  branch: string;
  /** path -> content; null deletes the path. */
  files: Record<string, string | null>;
  message?: string;
  author?: Identity;
  /** Start a new branch from this branch/SHA (default: the branch's current head, or no parent for a new root). */
  from?: string;
  /** Emit a push event like a real push would (default true). */
  emit?: boolean;
}

export interface TestApp {
  ctx: AppContext;
  app: App;
  dataDir: string;
  /** Anonymous request. */
  request(path: string, init?: RequestInit): Promise<Response>;
  user(options?: { name?: string; email?: string; handle?: string; role?: SystemRole; scopes?: TokenScope[] }): TestUser;
  group(options: { name: string; slug?: string; admin?: TestUser | null; members?: [TestUser, GroupRole][] }): GroupRow;
  addMember(group: GroupRow, member: TestUser, role: GroupRole): void;
  repo(input: TestRepoInput): Promise<RepoRow>;
  /** Adds a direct collaborator. */
  collaborator(repo: RepoRow, member: TestUser, role: RepoRole): void;
  /** Commits files to a branch of a repository directly (no network); returns the new commit SHA. */
  commit(repo: RepoRow, input: TestCommitInput): Promise<string>;
  /** The current head of a branch, or null. */
  head(repo: RepoRow, branch: string): Promise<string | null>;
  cleanup(): Promise<void>;
}

let counter = 0;

export const TEST_AUTHOR: Identity = { name: "Test Author", email: "author@example.com" };

export async function testApp(env: Record<string, string> = {}): Promise<TestApp> {
  const dataDir = await mkdtemp(join(tmpdir(), "git-mcp-test-"));
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: dataDir,
    BASE_URL: TEST_BASE_URL,
    SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    SSH_PORT: "0",
    // No git process caps by default: tests run many clones and pushes of one user at once, and a process that is still
    // exiting keeps its slot for a moment (a flake under load). Tests of the caps set their own values.
    GIT_MAX_CONCURRENCY: "1000",
    GIT_MAX_CONCURRENCY_PER_CLIENT: "1000",
    ...env,
  });
  const ctx = await createContext(config);
  const app = createApp(ctx);

  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return Promise.resolve(app.request(path, { ...init, headers }, { remoteAddress: "127.0.0.1" }));
  };

  const t: TestApp = {
    ctx,
    app,
    dataDir,
    request,
    user(options = {}) {
      const n = ++counter;
      const user = createUser(ctx.db, {
        name: options.name ?? `User ${n}`,
        email: options.email ?? `user${n}@example.com`,
        handle: options.handle,
        role: options.role ?? "user",
      });
      const { token } = createApiToken(ctx.db, {
        userId: user.id,
        name: "test",
        scopes: options.scopes ?? ["read", "write", "admin"],
        source: "manual",
        expiresAt: null,
      });
      const headers = { Authorization: `Bearer ${token}` };
      const userRequest = (path: string, init: RequestInit = {}) => {
        const merged = new Headers(init.headers);
        for (const [k, v] of Object.entries(headers)) if (!merged.has(k)) merged.set(k, v);
        return request(path, { ...init, headers: merged });
      };
      return {
        user,
        token,
        headers,
        request: userRequest,
        async json(path, init) {
          const res = await userRequest(path, init);
          const text = await res.text();
          const body = text ? JSON.parse(text) : null;
          if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${res.status}: ${text}`);
          return body;
        },
        sessionHeaders() {
          const { token: session } = createSession(ctx.db, user.id);
          return { Cookie: `${SESSION_COOKIE}=${session}`, Origin: TEST_BASE_URL };
        },
        basicAuth() {
          return `Basic ${Buffer.from(`${user.handle}:${token}`).toString("base64")}`;
        },
      };
    },
    group({ name, slug, admin = null, members = [] }) {
      const group = createGroup(ctx.db, { name, slug, createdBy: admin?.user.id ?? null, adminUserId: admin?.user.id ?? null });
      for (const [member, role] of members) t.addMember(group, member, role);
      return group;
    },
    addMember(group, member, role) {
      ctx.db
        .query("INSERT INTO group_members (group_id, user_id, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(group_id, user_id) DO UPDATE SET role = excluded.role")
        .run(group.id, member.user.id, role, now());
    },
    async repo(input) {
      const namespace = "user" in input.owner ? namespaceOfUser(ctx.db, input.owner.user.id) : namespaceOfGroup(ctx.db, input.owner.id);
      const creator = input.createdBy ?? ("user" in input.owner ? input.owner : null);
      return createRepository(ctx, {
        namespace,
        name: input.name,
        description: input.description,
        visibility: input.visibility ?? "private",
        defaultBranch: input.defaultBranch ?? "main",
        createdBy: creator?.user.id ?? null,
        initReadme: input.init && !input.forkOf ? TEST_AUTHOR : null,
        forkOf: input.forkOf ?? null,
      });
    },
    collaborator(repo, member, role) {
      ctx.db
        .query("INSERT INTO repo_members (repo_id, user_id, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(repo_id, user_id) DO UPDATE SET role = excluded.role")
        .run(repo.id, member.user.id, role, now());
    },
    async commit(repo, input) {
      const r = repoGit(ctx.repos, repo.id);
      const ref = branchRef(input.branch);
      const current = await commitOf(r, ref);
      const parent = input.from ? await commitOf(r, input.from.startsWith("refs/") || /^[0-9a-f]{40}$/.test(input.from) ? input.from : branchRef(input.from)) : current;
      if (input.from && !parent) throw new Error(`No such start point: ${input.from}`);
      const changes = Object.entries(input.files).map(([path, content]) => ({ path, content }));
      const sha = await commitChanges(r, {
        ref,
        parent,
        expectedOld: current ?? ZERO_SHA,
        changes,
        message: input.message ?? `Update ${Object.keys(input.files).join(", ")}`,
        author: input.author ?? TEST_AUTHOR,
      });
      markPushed(ctx.db, repo.id);
      if (input.emit !== false) {
        const event: PushEvent = { repoId: repo.id, actorId: null, updates: [{ ref, oldSha: current ?? ZERO_SHA, newSha: sha }], source: "push" };
        await ctx.events.emit("push", event);
      }
      return sha;
    },
    async head(repo, branch) {
      return commitOf(repoGit(ctx.repos, repo.id), branchRef(branch));
    },
    async cleanup() {
      await ctx.events.drain();
      ctx.db.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  return t;
}

export { getRepo };
