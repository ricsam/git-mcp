/** Writing to repositories: branches and commits made through the API (no clone needed). */
import { z } from "zod";
import type { BlobResponse, Branch, CommitFilesResponse, FileAction, Repository } from "../../../shared/types";
import { refNameProblem } from "../../../shared/refs";
import { RestError } from "../rest";
import { isBase64, oneLine, plural, splitContent } from "../text";
import { type RepoAddress, type ToolContext, ToolInputError, additive, compact, defineTool, fullShaField, line, parseRepo, refField, repoField, text } from "./common";

/** Everything sent in one commit stays below what the MCP endpoint (16 MiB) and the REST API accept. */
const MAX_COMMIT_CHARS = 12 * 1024 * 1024;
const MAX_ACTIONS = 200;

const actionSchema = z
  .object({
    action: z
      .enum(["create", "update", "upsert", "delete", "move", "replace"])
      .describe(
        "create: new file (fails if it exists); update: replace a whole existing file; upsert: create or replace; delete; move: rename previousPath to path; replace: swap oldText for newText inside an existing file (best for small edits).",
      ),
    path: line(4096).describe("File path (for move: the new path)."),
    content: text(MAX_COMMIT_CHARS).optional().describe("create/update/upsert: the complete file content (text, or base64 with encoding base64)."),
    encoding: z.enum(["utf8", "base64"]).optional().describe("utf8 (default) or base64 (binary files)."),
    executable: z.boolean().optional().describe("create/update/upsert: executable bit (default: no, or unchanged)."),
    previousPath: line(4096).optional().describe("move: where the file is now."),
    oldText: text(MAX_COMMIT_CHARS, 1).optional().describe("replace: exact text to replace, with indentation and line breaks; must occur once unless replaceAll (add surrounding lines to be unique)."),
    newText: text(MAX_COMMIT_CHARS).optional().describe("replace: the new text (may be empty)."),
    replaceAll: z.boolean().optional().describe("replace: replace every occurrence."),
  })
  .strict();

type ActionInput = z.infer<typeof actionSchema>;

const BRANCH_FIELD = line(250);

function validateAction(action: ActionInput, index: number): void {
  const at = `actions[${index}] (${action.action} ${action.path})`;
  const only = (...allowed: (keyof ActionInput)[]) => {
    for (const key of Object.keys(action) as (keyof ActionInput)[]) {
      if (key === "action" || key === "path" || allowed.includes(key)) continue;
      if (action[key] !== undefined) throw new ToolInputError(`${at}: ${key} does not apply to ${action.action}`);
    }
  };
  switch (action.action) {
    case "create":
    case "update":
    case "upsert":
      if (action.content === undefined) throw new ToolInputError(`${at}: content is required (the complete file; use replace to change part of a file)`);
      if (action.encoding === "base64" && !isBase64(action.content)) throw new ToolInputError(`${at}: content is not valid base64`);
      only("content", "encoding", "executable");
      break;
    case "delete":
      only();
      break;
    case "move":
      if (!action.previousPath) throw new ToolInputError(`${at}: previousPath is required (the file's current path)`);
      only("previousPath");
      break;
    case "replace":
      if (action.oldText === undefined || action.newText === undefined) throw new ToolInputError(`${at}: oldText and newText are required`);
      if (action.oldText === action.newText) throw new ToolInputError(`${at}: oldText and newText are identical`);
      only("oldText", "newText", "replaceAll");
      break;
  }
}

/** Where a replace reads the file from: the branch's current head, or the start point when the branch does not exist yet. */
interface ReplaceBase {
  /** Commit SHA the reads are pinned to once the first read happened. */
  sha: string | null;
  /** The branch exists: the commit must still find it at `sha` (expectedHeadSha). */
  onBranch: boolean;
}

async function readForReplace(ctx: ToolContext, address: RepoAddress, input: { branch: string; startFrom?: string; expectedHeadSha?: string }, base: ReplaceBase, path: string): Promise<BlobResponse> {
  const query = (ref: string | undefined) => ({ ref, path });
  const get = (ref: string | undefined) => ctx.rest.json<BlobResponse>("GET", `${address.api}/blob`, { query: query(ref) });
  if (base.sha) return get(base.sha);
  if (input.expectedHeadSha) {
    const blob = await get(input.expectedHeadSha);
    base.sha = blob.ref.sha;
    base.onBranch = true;
    return blob;
  }
  try {
    const blob = await get(`refs/heads/${input.branch}`);
    base.sha = blob.ref.sha;
    base.onBranch = true;
    return blob;
  } catch (error) {
    if (!(error instanceof RestError) || error.code !== "not_found" || !/ref not found/i.test(error.message)) throw error;
  }
  // The branch does not exist: it will be created from startFrom (default: the default branch).
  const blob = await get(input.startFrom);
  base.sha = blob.ref.sha;
  base.onBranch = false;
  return blob;
}

/** `oldText` in the line endings of the file when the file uses CRLF throughout and the text uses LF. */
function matchLineEndings(text: string, content: string): string {
  if (!text.includes("\n") || text.includes("\r\n")) return text;
  return splitContent(content).lineEnding === "crlf" ? text.replace(/\n/g, "\r\n") : text;
}

export function replaceIn(content: string, action: ActionInput): { content: string; count: number } {
  const oldText = matchLineEndings(action.oldText!, content);
  const newText = matchLineEndings(action.newText!, content);
  const parts = content.split(oldText);
  const count = parts.length - 1;
  if (count === 0) throw new ToolInputError(`replace in ${action.path}: oldText was not found. Read the file again (read_file) and copy the text exactly, including indentation and line breaks.`);
  if (count > 1 && !action.replaceAll) throw new ToolInputError(`replace in ${action.path}: oldText occurs ${count} times. Add surrounding lines to make it unique, or set replaceAll to replace every occurrence.`);
  if (action.replaceAll) return { content: parts.join(newText), count };
  const at = content.indexOf(oldText);
  return { content: content.slice(0, at) + newText + content.slice(at + oldText.length), count: 1 };
}

export const writeTools = [
  defineTool({
    name: "create_branch",
    title: "Create a branch",
    description:
      "Create a branch in a repository, starting at a branch, tag or commit (default: the default branch). Needs write access to the repository and the write scope. commit_files can also create a branch by itself (it starts a new branch from startFrom), so this is only needed to branch without committing yet.",
    write: true,
    annotations: additive(),
    input: {
      repo: repoField,
      name: BRANCH_FIELD.describe("Name of the new branch, for example feature/login-fix."),
      from: refField.optional().describe("Where to start: a branch, tag or commit SHA (default: the default branch)."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const problem = refNameProblem(input.name);
      if (problem) throw new ToolInputError(`"${input.name}" is not a valid branch name: ${problem}`);
      const branch = await ctx.rest.json<Branch>("POST", `${address.api}/branches`, { json: { name: input.name, from: input.from } });
      return {
        text: `Created branch ${branch.name} in ${address.fullName} at ${branch.commit.shortSha}${input.from ? ` (from ${input.from})` : ""}. commit_files adds commits to it; create_change proposes merging it.`,
        data: { repo: address.fullName, branch: branch.name, sha: branch.commit.sha },
      };
    },
  }),

  defineTool({
    name: "commit_files",
    title: "Commit file changes",
    description:
      "Make one commit on a branch of a repository without a clone: create, update, upsert, delete, move or replace files, all in a single commit by the user. The branch is created from startFrom (default: the default branch) when it does not exist yet, so a new branch plus its first commit is one call. Send complete content for create and update; for small edits to an existing file prefer action replace (oldText → newText), which needs no copy of the rest of the file. Binary files: encoding base64. Pass expectedHeadSha (the branch's head you built on) to refuse the commit when someone pushed meanwhile (conflict). Branch protection applies: pushing straight to a protected branch is refused, use a new branch and create_change. Archived repositories are read-only. Needs write access and the write scope. To contribute to a repository you cannot push to, fork_repository first and commit to the fork.",
    write: true,
    annotations: additive(),
    input: {
      repo: repoField,
      branch: BRANCH_FIELD.describe("The branch to commit to (created when it does not exist)."),
      message: text(10_000, 1).describe("Commit message: a short subject line, optionally a blank line and a longer explanation."),
      actions: z.array(actionSchema).min(1).max(MAX_ACTIONS).describe("The file changes of the commit, applied in order."),
      startFrom: refField.optional().describe("When the branch does not exist: the branch, tag or commit to start it from (default: the default branch)."),
      expectedHeadSha: fullShaField("Refuse (conflict) when the branch head is no longer this commit (full 40-character SHA, from list_branches or an earlier commit_files).").optional(),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const problem = refNameProblem(input.branch);
      if (problem) throw new ToolInputError(`"${input.branch}" is not a valid branch name: ${problem}`);
      input.actions.forEach(validateAction);
      const size = input.actions.reduce((sum, action) => sum + (action.content?.length ?? 0) + (action.newText?.length ?? 0) + action.path.length, 0);
      if (size > MAX_COMMIT_CHARS) throw new ToolInputError(`The commit is too large (${Math.round(size / 1024 / 1024)} MiB): send fewer or smaller files per call`);

      // Replaces of one file are applied in order to a single read of it and become one update.
      const replaces = new Map<string, ActionInput[]>();
      for (const action of input.actions) if (action.action === "replace") replaces.set(action.path, [...(replaces.get(action.path) ?? []), action]);
      for (const action of input.actions) {
        if (action.action === "replace") continue;
        for (const path of [action.path, action.previousPath]) if (path !== undefined && replaces.has(path)) throw new ToolInputError(`${path}: a file edited with replace cannot be changed another way in the same commit`);
      }
      const base: ReplaceBase = { sha: null, onBranch: false };
      const actions: FileAction[] = [];
      const done = new Set<string>();
      for (const action of input.actions) {
        if (action.action === "replace") {
          if (done.has(action.path)) continue;
          done.add(action.path);
          const blob = await readForReplace(ctx, address, input, base, action.path);
          if (blob.symlinkTarget !== null) throw new ToolInputError(`${action.path} is a symbolic link; replace edits regular files`);
          if (blob.binary) throw new ToolInputError(`${action.path} is a binary file; replace edits text files`);
          if (blob.lfs) throw new ToolInputError(`${action.path} is a Git LFS pointer; replace cannot edit it`);
          if (blob.content === null || blob.truncated) throw new ToolInputError(`${action.path} is too large to edit with replace (${blob.size} bytes); send the complete content with update instead`);
          let content = blob.content;
          for (const edit of replaces.get(action.path)!) content = replaceIn(content, edit).content;
          actions.push({ action: "update", path: action.path, content, encoding: "utf8", executable: blob.mode === "100755" });
        } else if (action.action === "delete") actions.push({ action: "delete", path: action.path });
        else if (action.action === "move") actions.push({ action: "move", path: action.path, previousPath: action.previousPath! });
        else actions.push({ action: action.action, path: action.path, content: action.content!, ...(action.encoding ? { encoding: action.encoding } : {}), ...(action.executable !== undefined ? { executable: action.executable } : {}) });
      }

      const expectedHeadSha = input.expectedHeadSha ?? (base.onBranch ? (base.sha ?? undefined) : undefined);
      const result = await ctx.rest.json<CommitFilesResponse>("POST", `${address.api}/commits`, {
        json: { branch: input.branch, startFrom: input.startFrom, message: input.message, actions, expectedHeadSha },
      });
      const summary = input.actions.map((action) => (action.action === "move" ? `move ${action.previousPath} → ${action.path}` : action.action === "replace" ? `edit ${action.path}` : `${action.action} ${action.path}`));
      const text = [
        `Committed ${result.commit.shortSha} to ${result.branch} in ${address.fullName}${result.created ? `, a new branch started from ${input.startFrom ?? "the default branch"}` : ""}: ${oneLine(result.commit.subject, 120)}`,
        `Changes (${plural(input.actions.length, "file change")}): ${summary.slice(0, 30).join("; ")}${summary.length > 30 ? `; … ${summary.length - 30} more` : ""}`,
        `URL: ${ctx.urls.commit(address.fullName, result.commit.sha)}`,
      ];
      // Tell the agent how to propose the commit: from a fork it goes to the original as a pull request.
      const repo = await ctx.rest.json<Repository>("GET", address.api).catch(() => null);
      if (repo?.isFork && repo.parent) text.push(`To propose it to the original repository: create_change with repo=${repo.parent.fullName}, sourceRepo=${address.fullName}, sourceBranch=${result.branch} (a pull request).`);
      else if (result.branch !== (repo?.defaultBranch ?? "")) text.push(`To propose it: create_change with repo=${address.fullName}, sourceBranch=${result.branch} (a merge request).`);
      return { text: text.join("\n"), data: compact({ repo: address.fullName, branch: result.branch, created: result.created, sha: result.commit.sha, files: input.actions.length }) };
    },
  }),
];
