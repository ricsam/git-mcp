/**
 * SSH keys and deploy keys over HTTP (internal-docs/api.md, "SSH"):
 *
 *   GET/POST /api/me/ssh-keys, DELETE /api/me/ssh-keys/:id                  a user's own keys
 *   GET/POST /api/repos/:owner/:repo/deploy-keys, DELETE …/deploy-keys/:id  keys of one repository (repository admin)
 *   GET /api/admin/users/:id/ssh-keys, DELETE /api/admin/ssh-keys/:id        administrators
 *
 * Keys are credentials: adding one needs the `write` scope, and tokens issued to MCP clients (OAuth) may never add
 * one, so an agent cannot give itself a way in that outlives its grant.
 */
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { assertRepoLevel, assertWritable, principal } from "../access";
import { audit } from "../auth/audit";
import { type App, type AppC, type AppContext, fail, jsonBody, requireAdmin, requireScope, requireUser, type UserActor } from "../http";
import { findRepo, type RepoRow, repoFullName } from "../repos-core";
import { getUser, userSummaries } from "../users-core";
import {
  addDeployKey,
  addSshKey,
  type DeployKeyRow,
  getDeployKey,
  getSshKey,
  keyTitle,
  listDeployKeys,
  listSshKeys,
  parsePublicKey,
  toDeployKey,
  toSshKey,
} from "./keys";

const addKeySchema = z.object({ title: z.string().optional(), key: z.string() }).strict();
const addDeployKeySchema = addKeySchema.extend({ readOnly: z.boolean().optional() }).strict();

/** Key requests are tiny. */
const smallBody = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: { code: "payload_too_large", message: "Request body too large" } }, 413) });

function refuseOAuth(current: UserActor) {
  if (current.oauthClientId) throw fail.forbidden("Apps connected through OAuth (such as MCP clients) cannot add SSH keys: add the key in the web app or with a personal access token");
}

function via(current: UserActor): { via: "session" | "token"; tokenId: string | null } {
  return { via: current.via, tokenId: current.tokenId };
}

function repoOf(c: AppC, ctx: AppContext): RepoRow {
  const repo = findRepo(ctx.db, c.req.param("owner")!, c.req.param("repo")!);
  if (!repo) throw fail.notFound("Repository not found");
  return repo;
}

function deployKeyDtos(ctx: AppContext, rows: DeployKeyRow[]) {
  const people = userSummaries(ctx.db, rows.map((row) => row.created_by));
  return rows.map((row) => toDeployKey(row, row.created_by ? (people.get(row.created_by) ?? null) : null));
}

export function registerSshRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  // -- a user's own keys ------------------------------------------------------------------------------------------

  app.get("/api/me/ssh-keys", (c) => {
    const { user } = requireUser(c, "read");
    return c.json(listSshKeys(db, user.id).map(toSshKey));
  });

  app.post("/api/me/ssh-keys", smallBody, async (c) => {
    const current = requireUser(c, "write");
    refuseOAuth(current);
    const input = await jsonBody(c, addKeySchema);
    const key = parsePublicKey(input.key);
    const row = addSshKey(db, current.user.id, key, keyTitle(input.title, key));
    audit(c, "ssh_key.add", { type: "ssh_key", id: row.id }, { title: row.title, keyType: row.key_type, fingerprint: row.fingerprint, ...via(current) });
    return c.json(toSshKey(row), 201);
  });

  app.delete("/api/me/ssh-keys/:id", (c) => {
    const current = requireUser(c, "write");
    const row = getSshKey(db, c.req.param("id"));
    if (!row || row.user_id !== current.user.id) throw fail.notFound("SSH key not found");
    db.query("DELETE FROM ssh_keys WHERE id = ?").run(row.id);
    audit(c, "ssh_key.remove", { type: "ssh_key", id: row.id }, { title: row.title, keyType: row.key_type, fingerprint: row.fingerprint, ...via(current) });
    return c.body(null, 204);
  });

  // -- deploy keys: one repository, no user ------------------------------------------------------------------------

  // The repository is resolved before anything else, so a missing and an unreadable repository answer the same 404 to
  // everyone (anonymous callers included); assertRepoLevel then answers 401 to anonymous callers of readable ones.
  app.get("/api/repos/:owner/:repo/deploy-keys", (c) => {
    requireScope(c, "read");
    const repo = repoOf(c, ctx);
    assertRepoLevel(db, principal(c), repo, "admin");
    return c.json(deployKeyDtos(ctx, listDeployKeys(db, repo.id)));
  });

  app.post("/api/repos/:owner/:repo/deploy-keys", smallBody, async (c) => {
    requireScope(c, "write");
    const repo = repoOf(c, ctx);
    assertRepoLevel(db, principal(c), repo, "admin");
    const current = requireUser(c, "write");
    refuseOAuth(current);
    assertWritable(repo);
    const input = await jsonBody(c, addDeployKeySchema);
    const key = parsePublicKey(input.key);
    const row = addDeployKey(db, repo.id, current.user.id, key, keyTitle(input.title, key), input.readOnly ?? true);
    audit(c, "deploy_key.add", { type: "deploy_key", id: row.id }, { repo: repoFullName(db, repo), title: row.title, keyType: row.key_type, fingerprint: row.fingerprint, readOnly: !!row.read_only, ...via(current) });
    return c.json(deployKeyDtos(ctx, [row])[0], 201);
  });

  app.delete("/api/repos/:owner/:repo/deploy-keys/:id", (c) => {
    requireScope(c, "write");
    const repo = repoOf(c, ctx);
    assertRepoLevel(db, principal(c), repo, "admin");
    const current = requireUser(c, "write");
    const row = getDeployKey(db, c.req.param("id"));
    if (!row || row.repo_id !== repo.id) throw fail.notFound("Deploy key not found");
    db.query("DELETE FROM deploy_keys WHERE id = ?").run(row.id);
    audit(c, "deploy_key.remove", { type: "deploy_key", id: row.id }, { repo: repoFullName(db, repo), title: row.title, keyType: row.key_type, fingerprint: row.fingerprint, ...via(current) });
    return c.body(null, 204);
  });

  // -- administrators ---------------------------------------------------------------------------------------------

  app.get("/api/admin/users/:id/ssh-keys", (c) => {
    requireAdmin(c);
    const user = getUser(db, c.req.param("id"));
    if (!user) throw fail.notFound("User not found");
    return c.json(listSshKeys(db, user.id).map(toSshKey));
  });

  app.delete("/api/admin/ssh-keys/:id", (c) => {
    const current = requireAdmin(c);
    const row = getSshKey(db, c.req.param("id"));
    if (!row) throw fail.notFound("SSH key not found");
    db.query("DELETE FROM ssh_keys WHERE id = ?").run(row.id);
    audit(c, "ssh_key.remove", { type: "ssh_key", id: row.id }, { title: row.title, keyType: row.key_type, fingerprint: row.fingerprint, ownerId: row.user_id, byAdmin: true, ...via(current) });
    return c.body(null, 204);
  });
}
