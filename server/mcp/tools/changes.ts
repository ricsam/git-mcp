/** Merge requests and pull requests: reading them, and opening, discussing, reviewing, updating and merging them. */
import { z } from "zod";
import type { ChangeComment, ChangeRequest, ChangeRequestSummary, ChangeReview, CombinedStatus, Commit, DiffResult, Page, TimelineItem } from "../../../shared/types";
import { changeFacts, changeLabel, changeLine, checkLines, commitLine, kindName, timelineItems } from "../render";
import { MAX_TEXT_CHARS, clipText, oneLine, plural, untrusted } from "../text";
import {
  READ_ONLY,
  type RepoAddress,
  ToolInputError,
  type ToolContext,
  UNTRUSTED_DESCRIPTION,
  additive,
  compact,
  cursorField,
  defineTool,
  destructive,
  fullShaField,
  limitField,
  line,
  numberField,
  text,
  pageFooter,
  parseRepo,
  repoField,
} from "./common";
import { diffSection } from "./diff";

const TIMELINE_CHARS = 30_000;
const COMMITS_SHOWN = 50;

const changeApi = (address: RepoAddress, number: number) => `${address.api}/changes/${number}`;

const MERGE_METHODS = ["merge", "squash", "fast_forward", "rebase"] as const;

function changeData(change: ChangeRequest, repo: string, ctx: ToolContext) {
  return {
    repo,
    number: change.number,
    kind: change.kind,
    state: change.state,
    draft: change.draft || undefined,
    title: change.title,
    url: ctx.urls.change(repo, change.kind, change.number),
    author: change.author?.handle,
    sourceRepo: change.sourceRepo?.fullName,
    sourceBranch: change.sourceBranch,
    targetBranch: change.targetBranch,
    headSha: change.headSha,
    headStatus: change.headStatus,
    mergeability: { status: change.mergeability.status, methods: change.mergeability.methods, blockers: change.mergeability.blockers, conflicts: change.mergeability.conflicts.length ? change.mergeability.conflicts : undefined },
    approvals: change.approvals,
    permissions: change.permissions,
    mergeCommitSha: change.mergeCommitSha ?? undefined,
  };
}

/** A short block of facts after a write operation on a change. */
const factsBlock = (change: ChangeRequest, repo: string, ctx: ToolContext) => changeFacts(change, repo, ctx.urls);

const titleBlock = (change: ChangeRequest) => untrusted(`Title: ${change.title}${change.body ? `\n\n${clipText(change.body, MAX_TEXT_CHARS).text}` : "\n\n(no description)"}`);

export const changeTools = [
  defineTool({
    name: "list_changes",
    title: "List merge and pull requests",
    description:
      "List a repository's merge requests (opened from a branch of the repository by people who can push to it) and pull requests (opened from a fork by anyone who can read it), newest first (sort updated: the most recently updated first). By default only open ones; state closed, merged or all shows others. Filter by kind, author (handle), source branch (sourceBranch, the exact name: finds the change of a branch) or text in the title and description. Each line shows number, state, title, author, source → target branch, comment count and the head commit's checks. Use get_change for one in full." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      state: z.enum(["open", "closed", "merged", "all"]).optional().describe("Default open."),
      kind: z.enum(["merge_request", "pull_request"]).optional().describe("Only merge requests or only pull requests."),
      author: line(100).optional().describe("Only changes opened by this user (handle)."),
      sourceBranch: line(250).optional().describe("Only changes from this source branch (its exact name), of the repository or of a fork."),
      query: line(200).optional().describe("Text to look for in titles and descriptions."),
      sort: z.enum(["created", "updated"]).optional().describe("Order (default created: the newest first); updated lists the most recently updated first."),
      limit: limitField(),
      cursor: cursorField,
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const state = input.state ?? "open";
      const page = await ctx.rest.json<Page<ChangeRequestSummary>>("GET", `${address.api}/changes`, { query: { kind: input.kind, state, author: input.author, sourceBranch: input.sourceBranch, q: input.query, sort: input.sort, cursor: input.cursor, limit: input.limit } });
      const noun = input.kind ? `${kindName(input.kind)}s` : "merge and pull requests";
      const what = state === "all" ? `All ${noun}` : `${state[0]!.toUpperCase()}${state.slice(1)} ${noun}`;
      const header = `${what} in ${address.fullName}${input.author ? ` by @${input.author}` : ""}${input.sourceBranch ? ` from the branch ${oneLine(input.sourceBranch, 120)}` : ""}${input.query ? ` matching "${oneLine(input.query, 80)}"` : ""}${input.sort === "updated" ? ", the most recently updated first" : ""}: ${page.items.length}${page.nextCursor ? " on this page" : ""}.`;
      const text = page.items.length ? [header, "", untrusted(page.items.map(changeLine).join("\n")), "", pageFooter(page.nextCursor, "changes"), "get_change shows one in full (description, reviews, comments, mergeability); get_change_diff its patch."] : [`${header} None.`];
      return {
        text: text.join("\n"),
        data: {
          changes: page.items.map((change) => compact({ number: change.number, kind: change.kind, state: change.state, draft: change.draft || undefined, title: change.title, author: change.author?.handle, sourceRepo: change.sourceRepo?.fullName, sourceBranch: change.sourceBranch, targetBranch: change.targetBranch, comments: change.commentCount, approvals: change.approvals, headStatus: change.headStatus, updatedAt: change.updatedAt })),
          nextCursor: page.nextCursor,
        },
      };
    },
  }),

  defineTool({
    name: "get_change",
    title: "Show a merge or pull request",
    description:
      "Show one merge request or pull request in full: state, source and target, head commit, whether it merges cleanly and what blocks the user from merging (approvals, required status checks, conflicts, draft, protection), the head commit's checks (commit statuses reported by CI/CD), reviews, what the user may do with it, then the title and description, its commits and the timeline (comments with their ids, inline review comments with file and line, reviews, pushes). Use get_change_diff for the patch." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: { repo: repoField, number: numberField },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const api = changeApi(address, input.number);
      // The change itself must exist; its commits and timeline are shown when they can be had.
      const [changeResult, commitsResult, timelineResult] = await Promise.allSettled([
        ctx.rest.json<ChangeRequest>("GET", api),
        ctx.rest.json<Commit[]>("GET", `${api}/commits`),
        ctx.rest.json<TimelineItem[]>("GET", `${api}/timeline`),
      ]);
      if (changeResult.status === "rejected") throw changeResult.reason;
      const change = changeResult.value;
      const commits = commitsResult.status === "fulfilled" ? commitsResult.value : [];
      const timeline = timelineResult.status === "fulfilled" ? timelineResult.value : [];
      const missing = [commitsResult.status === "rejected" ? "the commits" : null, timelineResult.status === "rejected" ? "the timeline" : null].filter(Boolean);
      const lines = [factsBlock(change, address.fullName, ctx)];
      // The head commit's checks, when something reported or the target branch requires some.
      const required = change.protection?.requiredStatusChecks ?? [];
      if (change.headStatus !== "none" || required.length) {
        const checks = await ctx.rest.json<CombinedStatus>("GET", `${address.api}/commits/${change.headSha}/status`).catch(() => null);
        if (checks) lines.push("", `Checks on the head commit ${change.headSha.slice(0, 7)} (${checks.state}):`, untrusted(checkLines(checks, required).join("\n")));
        else missing.push("the checks");
      }
      lines.push("", "Title and description:", titleBlock(change));
      if (missing.length) lines.push("", `Could not load ${missing.join(" and ")} (try again, or use get_change_diff for the patch).`);
      if (commits.length) {
        const shown = commits.slice(-COMMITS_SHOWN);
        lines.push("", `Commits (${commits.length}${commits.length > shown.length ? `, the latest ${shown.length} shown` : ""}, oldest first):`, untrusted(shown.map(commitLine).join("\n")));
      }
      const items = timelineItems(timeline);
      if (items.length) {
        // Keep the newest items that fit; the description above already carries the start of the story.
        let size = 0;
        let keepFrom = items.length;
        // The newest item is always shown, however long.
        while (keepFrom > 0 && (keepFrom === items.length || size + items[keepFrom - 1]!.length + 1 <= TIMELINE_CHARS)) {
          keepFrom--;
          size += items[keepFrom]!.length + 1;
        }
        const kept = items.slice(keepFrom);
        lines.push("", `Timeline (${items.length} items${keepFrom > 0 ? `; the ${keepFrom} oldest are left out to keep this result short` : ""}, oldest first):`, untrusted(kept.join("\n")));
      } else if (timelineResult.status === "fulfilled") lines.push("", "Timeline: nothing yet.");
      lines.push("", change.state === "open" ? "get_change_diff shows the patch; comment_on_change and review_change take part in the discussion." : "get_change_diff shows the patch.");
      return { text: lines.join("\n"), data: changeData(change, address.fullName, ctx) };
    },
  }),

  defineTool({
    name: "get_change_diff",
    title: "Show the patch of a merge or pull request",
    description:
      "Show the changes of a merge or pull request (from the merge base to its head, as merging would apply them) as a unified patch with an overview of every file. Lines are numbered so you can anchor inline comments (comment_on_change, review_change): context and + lines carry their line number in the new file (side new), - lines their number in the old file (side old). Large patches are cut with a note: fetch one file with path, or only the file list with patch=false. Also gives the head SHA to pass as commitSha when reviewing." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      number: numberField,
      path: line(4096).optional().describe("Only this file (its patch is shown even when the whole diff is large)."),
      patch: z.boolean().optional().describe("false: only the list of changed files, no patches."),
      lineNumbers: z.boolean().optional().describe("Number the lines for inline comments (default true)."),
      ignoreWhitespace: z.boolean().optional().describe("Ignore whitespace changes."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const api = changeApi(address, input.number);
      const [change, diff] = await Promise.all([
        ctx.rest.json<ChangeRequest>("GET", api),
        ctx.rest.json<DiffResult>("GET", `${api}/diff`, { query: { path: input.path, w: input.ignoreWhitespace ? "1" : undefined } }),
      ]);
      const section = diffSection(diff, { patch: input.patch, lineNumbers: input.lineNumbers ?? true });
      const source = change.kind === "pull_request" ? `${change.sourceRepo?.fullName ?? "(deleted fork)"}:${change.sourceBranch}` : change.sourceBranch;
      const text = [`${kindName(change.kind)} ${changeLabel(change.kind, change.number)} in ${address.fullName} (${change.state}): ${source} → ${change.targetBranch}; head ${change.headSha} (pass it as commitSha when you review).`, "", ...section.lines];
      return { text: text.join("\n"), data: { repo: address.fullName, number: change.number, headSha: change.headSha, ...section.data } };
    },
  }),

  defineTool({
    name: "create_change",
    title: "Open a merge or pull request",
    description:
      "Open a merge request or a pull request asking to merge sourceBranch into targetBranch (default: the repository's default branch). Without sourceRepo it is a merge request from a branch of the same repository and needs write access to it. With sourceRepo (a fork of this repository, e.g. made with fork_repository) it is a pull request: anyone who can read the repository can open one. The branch must already contain commits the target lacks (commit_files creates them; compare previews the result). Fails with a conflict when an open change with the same source and target exists. Needs the write scope.",
    write: true,
    annotations: additive(),
    input: {
      repo: repoField.describe("The repository the changes should go into (the target), as owner/name."),
      title: line(255).describe("Short title."),
      body: text(65_536).optional().describe("Description in Markdown: what changes and why."),
      sourceBranch: line(250).describe("The branch with the changes."),
      sourceRepo: repoField.optional().describe("The fork holding sourceBranch, as owner/name. Omit for a merge request from a branch of this repository."),
      targetBranch: line(250).optional().describe("The branch to merge into (default: the repository's default branch)."),
      draft: z.boolean().optional().describe("Open it as a draft (not ready for review or merging)."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const sourceRepo = input.sourceRepo ? parseRepo(input.sourceRepo, ctx.baseUrl).fullName : undefined;
      const change = await ctx.rest.json<ChangeRequest>("POST", `${address.api}/changes`, {
        json: { title: input.title, body: input.body, sourceRepo, sourceBranch: input.sourceBranch, targetBranch: input.targetBranch, draft: input.draft },
      });
      const text = [`Opened ${kindName(change.kind)} ${changeLabel(change.kind, change.number)} in ${address.fullName}.`, "", factsBlock(change, address.fullName, ctx), "", titleBlock(change), "", "People with access can now review it; comment_on_change, review_change and merge_change continue from here."];
      return { text: text.join("\n"), data: changeData(change, address.fullName, ctx) };
    },
  }),

  defineTool({
    name: "comment_on_change",
    title: "Comment on a merge or pull request",
    description:
      "Add a comment to a merge or pull request. A general comment needs only body. An inline comment on the diff needs path and line (and side: new for context and added lines, old for removed lines; see the numbers in get_change_diff); it must lie on the diff. Reply to a thread with inReplyToId (a comment id from get_change). Anyone who can read the repository can comment. Needs the write scope. Prefer review_change to give several inline comments with a verdict at once.",
    write: true,
    annotations: additive(),
    input: {
      repo: repoField,
      number: numberField,
      body: text(65_536, 1).describe("The comment, in Markdown."),
      inReplyToId: line(100).optional().describe("Reply in this thread: the id of its first comment (or any comment in it)."),
      path: line(4096).optional().describe("Inline comment: the file."),
      line: z.coerce.number().int().min(1).optional().describe("Inline comment: the line number (new file for side new, old file for side old)."),
      side: z.enum(["new", "old"]).optional().describe("Inline comment: new (default) for context and added lines, old for removed lines."),
      commitSha: fullShaField("Inline comment: the head commit the line numbers refer to (default: the current head).").optional(),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      if ((input.path === undefined) !== (input.line === undefined)) throw new ToolInputError("An inline comment needs both path and line");
      if (input.path === undefined && (input.side !== undefined || input.commitSha !== undefined)) throw new ToolInputError("side and commitSha only apply to inline comments (with path and line)");
      if (input.path !== undefined && input.inReplyToId !== undefined) throw new ToolInputError("A reply continues a thread: give inReplyToId without path and line");
      const position = input.path !== undefined ? { path: input.path, line: input.line!, side: input.side ?? "new", commitSha: input.commitSha } : undefined;
      const comment = await ctx.rest.json<ChangeComment>("POST", `${changeApi(address, input.number)}/comments`, { json: { body: input.body, inReplyToId: input.inReplyToId, position } });
      const where = comment.position ? ` on ${comment.position.path}:${comment.position.line}` : input.inReplyToId ? " (reply)" : "";
      return { text: `Comment added to change ${input.number} in ${address.fullName}${where}. Comment id: ${comment.id}.`, data: { repo: address.fullName, number: input.number, commentId: comment.id, path: comment.position?.path, line: comment.position?.line } };
    },
  }),

  defineTool({
    name: "resolve_comment",
    title: "Resolve or reopen a comment thread",
    description:
      "Mark a comment (and so its thread) of a merge or pull request as resolved, or reopen it with resolved=false. Typically done once the point was addressed. The change's author, the comment's author and people with write access may; the comment id is shown by get_change. Needs the write scope.",
    write: true,
    annotations: additive(true),
    input: {
      repo: repoField,
      number: numberField,
      commentId: line(100).describe("The comment's id, from get_change."),
      resolved: z.boolean().optional().describe("true (default): resolved; false: open again."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const resolved = input.resolved ?? true;
      const comment = await ctx.rest.json<ChangeComment>("PATCH", `${changeApi(address, input.number)}/comments/${encodeURIComponent(input.commentId)}`, { json: { resolved } });
      return { text: `Comment ${comment.id} of change ${input.number} in ${address.fullName} is now ${comment.resolved ? "resolved" : "open"}.`, data: { repo: address.fullName, number: input.number, commentId: comment.id, resolved: comment.resolved } };
    },
  }),

  defineTool({
    name: "review_change",
    title: "Review a merge or pull request",
    description:
      "Submit a review of a merge or pull request: a verdict (approved, changes_requested or commented), an optional summary and any number of inline comments (path, line, side). Approving and requesting changes are not allowed on your own change; an approval counts towards the required approvals when the user has write access or more. Pass commitSha (the head SHA you reviewed, from get_change or get_change_diff) so the review is refused when new commits arrived meanwhile. Needs the write scope.",
    write: true,
    annotations: additive(),
    input: {
      repo: repoField,
      number: numberField,
      state: z.enum(["approved", "changes_requested", "commented"]).describe("The verdict."),
      body: text(65_536).optional().describe("Summary of the review, in Markdown."),
      comments: z
        .array(
          z
            .object({
              path: line(4096).describe("The file."),
              line: z.coerce.number().int().min(1).describe("Line number: in the new file for side new, in the old file for side old."),
              side: z.enum(["new", "old"]).optional().describe("new (default): context and added lines; old: removed lines."),
              body: text(65_536, 1).describe("The comment, in Markdown."),
            })
            .strict(),
        )
        .max(200)
        .optional()
        .describe("Inline comments on the diff, submitted together with the review."),
      commitSha: fullShaField("The head commit you reviewed (full SHA from get_change); the review is refused (conflict) when the head moved on.").optional(),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      if (input.state === "commented" && !input.body && !input.comments?.length) throw new ToolInputError("A review that only comments needs a body or at least one inline comment");
      const review = await ctx.rest.json<ChangeReview>("POST", `${changeApi(address, input.number)}/reviews`, {
        json: { state: input.state, body: input.body, comments: input.comments?.map((comment) => ({ path: comment.path, line: comment.line, side: comment.side ?? "new", body: comment.body })), commitSha: input.commitSha },
      });
      const verdict = review.state === "approved" ? "Approved" : review.state === "changes_requested" ? "Requested changes on" : "Reviewed";
      return {
        text: `${verdict} change ${input.number} in ${address.fullName} at ${review.commitSha.slice(0, 7)}${input.comments?.length ? ` with ${plural(input.comments.length, "inline comment")}` : ""}. Review id: ${review.id}.`,
        data: { repo: address.fullName, number: input.number, reviewId: review.id, state: review.state, commitSha: review.commitSha },
      };
    },
  }),

  defineTool({
    name: "merge_change",
    title: "Merge a merge or pull request",
    description:
      "Merge an open merge or pull request into its target branch. This changes the target branch for everyone: do it only when the user asked you to. method is merge (merge commit), squash, fast_forward or rebase (default: the repository's default; get_change lists the methods that work now). Branch protection decides who may merge and what must hold first (approvals, required status checks, no conflicts, not a draft); when blocked, the error lists the blockers. Pass expectedHeadSha (the head you reviewed) to refuse when new commits arrived. deleteSourceBranch removes the source branch of a merge request afterwards. Needs the write scope.",
    write: true,
    annotations: destructive(),
    input: {
      repo: repoField,
      number: numberField,
      method: z.enum(MERGE_METHODS).optional().describe("How to merge (default: the repository's default merge method)."),
      commitTitle: line(255).optional().describe("Subject of the merge or squash commit (a default is generated)."),
      commitMessage: text(65_536).optional().describe("Body of the merge or squash commit."),
      expectedHeadSha: fullShaField("Refuse (conflict) when the head is no longer this commit (full SHA from get_change).").optional(),
      deleteSourceBranch: z.boolean().optional().describe("Delete the source branch afterwards (merge requests; needs write access to it)."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const change = await ctx.rest.json<ChangeRequest>("POST", `${changeApi(address, input.number)}/merge`, {
        json: { method: input.method, commitTitle: input.commitTitle, commitMessage: input.commitMessage, expectedHeadSha: input.expectedHeadSha, deleteSourceBranch: input.deleteSourceBranch },
      });
      const text = [`Merged ${changeLabel(change.kind, change.number)} into ${address.fullName}:${change.targetBranch}${change.mergeMethod ? ` by ${change.mergeMethod}` : ""}${change.mergeCommitSha ? `; the target is now at ${change.mergeCommitSha.slice(0, 7)}` : ""}.`, `URL: ${ctx.urls.change(address.fullName, change.kind, change.number)}`];
      return { text: text.join("\n"), data: changeData(change, address.fullName, ctx) };
    },
  }),

  defineTool({
    name: "update_change",
    title: "Update a merge or pull request",
    description:
      "Edit a merge or pull request: title, description, target branch, draft state, or close or reopen it (state). The author and people with write access may close and reopen; editing others' changes needs maintain access. Merged changes cannot change state. Give only the fields you want to change. Needs the write scope.",
    write: true,
    annotations: additive(true),
    input: {
      repo: repoField,
      number: numberField,
      title: line(255).optional().describe("New title."),
      body: text(65_536).optional().describe("New description (replaces the old one)."),
      targetBranch: line(250).optional().describe("New target branch."),
      draft: z.boolean().optional().describe("true: mark as a draft; false: ready for review."),
      state: z.enum(["open", "closed"]).optional().describe("closed: close it without merging; open: reopen it."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const { repo: _repo, number, ...fields } = input;
      if (Object.values(fields).every((value) => value === undefined)) throw new ToolInputError("Nothing to update: give at least one of title, body, targetBranch, draft or state");
      const change = await ctx.rest.json<ChangeRequest>("PATCH", changeApi(address, number), { json: fields });
      return { text: [`Updated ${kindName(change.kind)} ${changeLabel(change.kind, change.number)} in ${address.fullName}.`, "", factsBlock(change, address.fullName, ctx)].join("\n"), data: changeData(change, address.fullName, ctx) };
    },
  }),
];

