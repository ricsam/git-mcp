/**
 * POST /api/repos/:owner/:repo/commits: one commit made of file actions (create, update, upsert, delete, move) on a
 * branch, with no clone needed. The same rules as a push apply (branch protection through refUpdateProblem), the ref moves
 * compare-and-swap, and the author and committer are the caller. The MCP `commit_files` tool calls this route.
 */
import { z } from "zod";
import { branchRef, refNameProblem, ZERO_SHA } from "../../shared/refs";
import type { CommitFilesRequest, CommitFilesResponse } from "../../shared/types";
import { type App, fail, jsonBody } from "../http";
import { cleanPath, commitOf, getCommit, resolveRef } from "../git/read";
import { createCommit, RefUpdateConflict, updateRef, writeBlob } from "../git/write";
import { refUpdateProblem } from "../protections-core";
import { markPushed } from "../repos-core";
import { actingUser, attachUsers, auditRepo, callerIdentity, emitPush, guarded, isEmptyRepo, loadRepo, mapLimit, type RepoRequest, refText } from "./common";
import { LIMITS } from "./limits";
import { refTip } from "./refs";
import { buildTree, lookupPaths, type PathEntry, treeOf, typesAt, type TreeChange } from "./tree-edit";

// ---------------------------------------------------------------------------------------------------------------
// Paths

const IGNORABLE = /[\u200c\u200d\u200e\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * Whether a path segment names git's own directory on some file system: `.git` in any letter case, with trailing dots or
 * spaces or an NTFS stream suffix, the NTFS short name `git~1`, or with the code points HFS+ ignores. Such paths would
 * let a commit overwrite .git/config (hooks) in the working tree of whoever clones it.
 */
export function isDotGit(segment: string): boolean {
  const name = segment.replace(IGNORABLE, "").toLowerCase().replace(/[. ]+$/, "").split(":")[0]!.replace(/[. ]+$/, "");
  return name === ".git" || name === "git~1";
}

/** A file path of an action: relative, normalized by cleanPath, without `.git` segments, backslashes or over-long names. */
export function actionPath(raw: string, label: string): string {
  if (typeof raw !== "string") throw fail.invalid(`${label} must be a string`);
  const shown = JSON.stringify(raw.length > 120 ? `${raw.slice(0, 120)}…` : raw);
  const path = cleanPath(raw);
  if (path === null || path === "") throw fail.invalid(`${label} ${shown} is not a valid file path`);
  if (raw.endsWith("/")) throw fail.invalid(`${label} ${shown} names a directory; give the path of a file`);
  if (path.includes("\\")) throw fail.invalid(`${label} ${shown} cannot contain backslashes`);
  for (const segment of path.split("/")) {
    if (isDotGit(segment)) throw fail.invalid(`${label} ${shown} cannot contain a .git directory`);
    if (new TextEncoder().encode(segment).length > 255) throw fail.invalid(`${label} ${shown} has a name longer than 255 bytes`);
  }
  return path;
}

/** The strict ancestors of a path: "a/b/c.txt" -> ["a", "a/b"]. */
function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

// ---------------------------------------------------------------------------------------------------------------
// Request

const path = z.string().min(1).max(4096);
const content = (action: "create" | "update" | "upsert") =>
  z.object({ action: z.literal(action), path, content: z.string(), encoding: z.enum(["utf8", "base64"]).optional(), executable: z.boolean().optional() });

const requestSchema = z.object({
  branch: z.string().min(1).max(400),
  startFrom: refText.optional(),
  message: z
    .string()
    .max(LIMITS.commitMessage)
    .refine((text) => !text.includes("\0"), "Cannot contain NUL characters"),
  actions: z.array(z.discriminatedUnion("action", [content("create"), content("update"), content("upsert"), z.object({ action: z.literal("delete"), path }), z.object({ action: z.literal("move"), path, previousPath: path })])).min(1),
  expectedHeadSha: z.string().regex(/^[0-9a-fA-F]{40}$/, "expectedHeadSha must be a full commit SHA").optional(),
}) satisfies z.ZodType<CommitFilesRequest, CommitFilesRequest>;

type Action = z.infer<typeof requestSchema>["actions"][number];

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function fileBytes(action: Extract<Action, { content: string }>): Uint8Array {
  if (action.encoding !== "base64") return new TextEncoder().encode(action.content);
  const compact = action.content.replace(/\s+/g, "");
  if (!BASE64.test(compact)) throw fail.invalid(`The content of ${JSON.stringify(action.path)} is not valid base64`);
  return Buffer.from(compact, "base64");
}

function conflict(path: string, reason: "exists" | "missing" | "directory" | "blocked" | "submodule", message: string) {
  return fail.conflict(message, { path, reason });
}

// ---------------------------------------------------------------------------------------------------------------
// The route

export function registerCommitRoutes(app: App) {
  app.post("/api/repos/:owner/:repo/commits", async (c) => {
    const rq = loadRepo(c, "write", true);
    const user = actingUser(rq);
    const body = await jsonBody(c, requestSchema);
    if (body.actions.length > LIMITS.commitActions) throw fail.invalid(`A commit can have at most ${LIMITS.commitActions} actions`);
    if (!body.message.trim()) throw fail.invalid("A commit message is required");
    const branchProblem = refNameProblem(body.branch);
    if (branchProblem) throw fail.invalid(`Invalid branch name: ${branchProblem}`);

    // Validate every path before touching the repository, and refuse paths that overlap each other.
    const planned = body.actions.map((action) => ({
      action,
      path: actionPath(action.path, "path"),
      previousPath: action.action === "move" ? actionPath(action.previousPath, "previousPath") : null,
    }));
    const touched = planned.flatMap((item) => (item.previousPath ? [item.path, item.previousPath] : [item.path]));
    const seen = new Set<string>();
    for (const p of touched) {
      if (seen.has(p)) throw fail.invalid(`${JSON.stringify(p)} is used by more than one action; each path can appear once per commit`);
      seen.add(p);
    }
    for (const p of touched) for (const a of ancestors(p)) if (seen.has(a)) throw fail.invalid(`${JSON.stringify(a)} is used both as a file and as the directory of ${JSON.stringify(p)}`);

    return guarded(async () => {
      const ref = branchRef(body.branch);
      const hadRefs = !(await isEmptyRepo(rq));
      const current = await commitOf(rq.git, ref);
      if (!current && (await refTip(rq.git, ref))) throw fail.conflict(`${body.branch} does not point to a commit`);
      const expected = body.expectedHeadSha?.toLowerCase();
      if (expected && expected !== current) throw fail.conflict(current ? "The branch has moved on since expectedHeadSha" : "The branch does not exist", { head: current });

      // The commit to build on: the branch itself, or the start point of a new branch.
      let parent = current;
      if (!current) {
        if (body.startFrom) {
          const from = await resolveRef(rq.git, body.startFrom);
          if (!from) throw fail.notFound(hadRefs ? "startFrom was not found" : "This repository is empty; leave out startFrom to make its first commit");
          parent = from.sha;
        } else if (hadRefs) {
          parent = await commitOf(rq.git, branchRef(rq.repo.default_branch));
          if (!parent) throw fail.notFound(`The default branch ${rq.repo.default_branch} does not exist; set startFrom`);
        }
      }

      // The same rules as a push. The new commit does not exist yet, and the rules only ask whether the ref is created,
      // updated or deleted (any non-zero SHA stands for it); it is a fast-forward of the branch by construction.
      const problem = refUpdateProblem(rq.ctx.db, rq.repo, rq.access.level, { ref, oldSha: current ?? ZERO_SHA, newSha: "1".repeat(40), forced: false });
      if (problem) throw fail.precondition(problem);

      const changes = await planChanges(rq, parent, planned);
      const baseTree = parent ? await treeOf(rq.git, parent) : null;
      const tree = await buildTree(rq.git, baseTree, changes);
      if (tree === baseTree) throw fail.invalid("These actions would not change anything, so there is nothing to commit", { reason: "empty" });
      const message = body.message.replace(/\r\n/g, "\n");
      const sha = await createCommit(rq.git, { tree, parents: parent ? [parent] : [], message: message.endsWith("\n") ? message : `${message}\n`, author: callerIdentity(rq.ctx.config, user) });
      try {
        await updateRef(rq.git, ref, sha, current ?? ZERO_SHA, "commit (api)");
      } catch (error) {
        if (error instanceof RefUpdateConflict) throw fail.conflict("The branch was updated concurrently; fetch its new head and try again");
        throw error;
      }
      markPushed(rq.ctx.db, rq.repo.id);
      // The first branch of an empty repository becomes its default branch when the configured default does not exist.
      const becameDefault = !hadRefs && body.branch !== rq.repo.default_branch;
      if (becameDefault) {
        await rq.ctx.repos.git.run(["symbolic-ref", "HEAD", ref], { gitDir: rq.git.gitDir });
        rq.ctx.db.query("UPDATE repositories SET default_branch = ? WHERE id = ?").run(body.branch, rq.repo.id);
      }
      // What was committed, never the files or the message: the branch, the new commit and what it was built on, how many
      // files the actions change (one per action) and of which kinds.
      const kinds: Record<string, number> = {};
      for (const { action } of body.actions) kinds[action] = (kinds[action] ?? 0) + 1;
      auditRepo(rq, "repo.commit", { branch: body.branch, sha, parent, created: !current, files: body.actions.length, actions: kinds, ...(becameDefault ? { defaultBranch: body.branch } : {}) });
      await emitPush(rq, user.id, [{ ref, oldSha: current ?? ZERO_SHA, newSha: sha }]);
      const commit = (await getCommit(rq.git, sha))!;
      attachUsers(rq.ctx.db, [commit]);
      const response: CommitFilesResponse = { commit, branch: body.branch, created: !current };
      return c.json(response, 201);
    });
  });
}

type Planned = { action: Action; path: string; previousPath: string | null };

/** Checks every action against the commit being built on and turns them into tree changes (blobs are written here). */
async function planChanges(rq: RepoRequest, parent: string | null, planned: Planned[]): Promise<TreeChange[]> {
  const targets = planned.flatMap((item) => (item.previousPath ? [item.path, item.previousPath] : [item.path]));
  const states = parent ? await lookupPaths(rq.git, parent, targets) : new Map<string, PathEntry>();
  // A file in the way of a new directory ("a" is a file, a/b.txt is being created) would be silently replaced.
  if (parent) {
    const adds = planned.filter((item) => item.action.action !== "delete").map((item) => item.path);
    const types = await typesAt(rq.git, parent, [...new Set(adds.flatMap(ancestors))]);
    for (const [dir, type] of types) if (type !== "tree" && type !== "missing") throw conflict(dir, "blocked", `${JSON.stringify(dir)} is a file, so nothing can be created below it`);
  }

  const changes: TreeChange[] = [];
  const writes: { path: string; bytes: Uint8Array; mode: string }[] = [];
  for (const { action, path, previousPath } of planned) {
    const state = states.get(path);
    switch (action.action) {
      case "create":
      case "update":
      case "upsert": {
        if (state?.type === "tree") throw conflict(path, "directory", `${JSON.stringify(path)} is a directory`);
        if (state?.type === "commit") throw conflict(path, "submodule", `${JSON.stringify(path)} is a submodule`);
        if (action.action === "create" && state) throw conflict(path, "exists", `${JSON.stringify(path)} already exists; use update or upsert to change it`);
        if (action.action === "update" && !state) throw conflict(path, "missing", `${JSON.stringify(path)} does not exist; use create or upsert to add it`);
        // An update keeps the executable bit unless told otherwise.
        const executable = action.executable ?? (state?.mode === "100755");
        writes.push({ path, bytes: fileBytes(action), mode: executable ? "100755" : "100644" });
        break;
      }
      case "delete": {
        if (!state) throw conflict(path, "missing", `${JSON.stringify(path)} does not exist`);
        if (state.type === "tree") throw conflict(path, "directory", `${JSON.stringify(path)} is a directory; delete its files one by one`);
        if (state.type === "commit") throw conflict(path, "submodule", `${JSON.stringify(path)} is a submodule and cannot be deleted through the API`);
        changes.push({ path, entry: null });
        break;
      }
      case "move": {
        const from = states.get(previousPath!);
        if (!from) throw conflict(previousPath!, "missing", `${JSON.stringify(previousPath)} does not exist`);
        if (from.type === "tree") throw conflict(previousPath!, "directory", `${JSON.stringify(previousPath)} is a directory; move its files one by one`);
        if (from.type === "commit") throw conflict(previousPath!, "submodule", `${JSON.stringify(previousPath)} is a submodule and cannot be moved through the API`);
        if (state) throw conflict(path, "exists", `${JSON.stringify(path)} already exists`);
        changes.push({ path: previousPath!, entry: null }, { path, entry: { mode: from.mode, sha: from.sha } });
        break;
      }
    }
  }
  const shas = await mapLimit(writes, 8, (write) => writeBlob(rq.git, write.bytes));
  for (const [index, write] of writes.entries()) changes.push({ path: write.path, entry: { mode: write.mode, sha: shas[index]! } });
  return changes;
}
