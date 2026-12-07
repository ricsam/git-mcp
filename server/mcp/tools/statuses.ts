/** Commit statuses: what CI/CD tools reported on a commit, and reporting a result (a build, tests, a deployment). */
import { z } from "zod";
import { refNameProblem, SHORT_SHA_PATTERN } from "../../../shared/refs";
import { COMMIT_STATUS_STATES, MAX_STATUS_CONTEXT_LENGTH, MAX_STATUS_DESCRIPTION_LENGTH, MAX_STATUS_TARGET_URL_LENGTH, statusContextProblem, statusDescriptionProblem, statusTargetUrlProblem } from "../../../shared/statuses";
import type { CombinedStatus, CommitStatus, Page } from "../../../shared/types";
import { combinedStatusText, statusLine } from "../render";
import { RestError } from "../rest";
import { oneLine, plural, untrusted } from "../text";
import { READ_ONLY, ToolInputError, UNTRUSTED_DESCRIPTION, additive, compact, cursorField, defineTool, fullShaField, limitField, line, pageFooter, parseRepo, refField, repoField } from "./common";

/** How a ref is written in the result: the default branch, a branch or tag name, or a short SHA. */
const refLabel = (ref: string, sha: string) => (ref === "HEAD" ? `the default branch (${sha.slice(0, 7)})` : ref.toLowerCase() === sha ? sha.slice(0, 7) : `${ref} (${sha.slice(0, 7)})`);

const compactStatus = (status: CommitStatus) => compact({ id: status.id, context: status.context, state: status.state, description: status.description, targetUrl: status.targetUrl, creator: status.creator?.handle, createdAt: status.createdAt });

const COMBINED_RULE = "The combined status is failure when any check failed, reported an error or was cancelled, pending while any is pending or running, and success when all succeeded.";

/** The ref goes into the URL path: it must be a commit SHA, a branch or tag name or a full ref (so never `.` or `..`). */
function checkRef(ref: string) {
  if (ref === "HEAD" || SHORT_SHA_PATTERN.test(ref)) return;
  if (refNameProblem(ref.startsWith("refs/") ? ref.slice(5) : ref)) throw new ToolInputError(`"${oneLine(ref, 100)}" is not a branch, tag or commit SHA`);
}

export const statusTools = [
  defineTool({
    name: "get_commit_statuses",
    title: "Show the statuses of a commit",
    description:
      "Show what CI/CD tools reported on a commit (builds, tests, deployments, review apps): its combined status and the current status of every context that reported (state, description, link to the details, who reported it and when). The combined status is failure when any check failed, errored or was cancelled, pending while any is pending or running, success when all succeeded and none when nothing reported. ref is a commit SHA, branch or tag (default: the default branch). history=true lists every status ever reported on the commit instead, newest first, in pages. Branch protection can require contexts to succeed before merging; get_change shows those." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      ref: refField.optional().describe("Commit SHA, branch or tag (default: the default branch)."),
      history: z.boolean().optional().describe("true: every status reported on the commit, newest first, instead of the current status of each context."),
      limit: limitField(100, 30).describe("With history: how many statuses per page (default 30, at most 100)."),
      cursor: cursorField.describe("With history: the cursor of the previous page."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const ref = input.ref ?? "HEAD";
      checkRef(ref);
      const path = `${address.api}/commits/${encodeURIComponent(ref)}`;
      if (!input.history) {
        if (input.cursor !== undefined) throw new ToolInputError("cursor pages through the history: pass history=true with it");
        const status = await ctx.rest.json<CombinedStatus>("GET", `${path}/status`);
        const where = `${refLabel(ref, status.sha)} of ${address.fullName}`;
        const lines = [`Combined status of ${where}: ${status.state} — ${combinedStatusText(status)}.`, `Commit: ${ctx.urls.commit(address.fullName, status.sha)}`];
        if (status.statuses.length) lines.push("", "Current status of each context, the most recently updated first:", untrusted(status.statuses.map(statusLine).join("\n")), "", COMBINED_RULE, "history=true lists every status reported on the commit.");
        return { text: lines.join("\n"), data: { repo: address.fullName, sha: status.sha, state: status.state, totalCount: status.totalCount, statuses: status.statuses.map(compactStatus) } };
      }
      const page = await ctx.rest.json<Page<CommitStatus>>("GET", `${path}/statuses`, { query: { history: "1", limit: input.limit, cursor: input.cursor } });
      const sha = page.items[0]?.sha;
      const where = sha ? refLabel(ref, sha) : ref === "HEAD" ? "the default branch" : ref;
      const header = `Statuses reported on ${where} of ${address.fullName}, newest first: ${page.items.length}${page.nextCursor ? " on this page" : ""}.`;
      const text = page.items.length ? [header, "", untrusted(page.items.map(statusLine).join("\n")), "", pageFooter(page.nextCursor, "statuses")] : [`${header} None.`];
      return { text: text.join("\n"), data: { repo: address.fullName, sha, statuses: page.items.map(compactStatus), nextCursor: page.nextCursor } };
    },
  }),

  defineTool({
    name: "set_commit_status",
    title: "Report a status on a commit",
    description:
      "Report the result of a check on a commit, as a CI/CD tool does: a context (what reports, e.g. ci/build, tests/unit or deploy/staging), a state (pending: queued; running; success; failure: the check failed; error: it could not run; cancelled), an optional one-line description and an optional link to the details (targetUrl, http or https). The newest status of a context is its current one; earlier ones stay as its history. Branch protection can require contexts to succeed before merging, so report only what was actually checked, and only when the user asked you to. Needs write access to the repository and the write scope.",
    write: true,
    annotations: additive(),
    input: {
      repo: repoField,
      sha: fullShaField("The commit: its full 40-character SHA (list_commits, list_branches and get_change show it)."),
      state: z.enum(COMMIT_STATUS_STATES).describe("pending (queued), running, success, failure (the check failed), error (it could not run) or cancelled."),
      context: line(MAX_STATUS_CONTEXT_LENGTH).describe("What reports, e.g. ci/build or deploy/staging (one line, at most 100 characters)."),
      description: line(MAX_STATUS_DESCRIPTION_LENGTH, 0).optional().describe("One line about the result, e.g. 118 of 120 tests passed (at most 300 characters)."),
      targetUrl: line(MAX_STATUS_TARGET_URL_LENGTH).optional().describe("An http or https link to the details, e.g. the build log."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const context = input.context.trim();
      const description = input.description?.trim() || undefined;
      const problem = statusContextProblem(context) ?? (description ? statusDescriptionProblem(description) : null) ?? (input.targetUrl ? statusTargetUrlProblem(input.targetUrl.trim()) : null);
      if (problem) throw new ToolInputError(problem);
      const sha = input.sha.toLowerCase();
      const status = await ctx.rest.json<CommitStatus>("POST", `${address.api}/statuses/${sha}`, { json: { state: input.state, context, description, targetUrl: input.targetUrl?.trim() || undefined } });
      const lines = [`Reported ${status.state} for ${JSON.stringify(status.context)} on commit ${sha.slice(0, 7)} of ${address.fullName}.`];
      let combined: CombinedStatus | null = null;
      try {
        combined = await ctx.rest.json<CombinedStatus>("GET", `${address.api}/commits/${sha}/status`);
      } catch (error) {
        if (!(error instanceof RestError)) throw error;
      }
      if (combined) lines.push(`The commit's combined status is now ${combined.state} (${plural(combined.totalCount, "context")}); get_commit_statuses shows them all.`);
      lines.push(`Commit: ${ctx.urls.commit(address.fullName, sha)}`);
      return { text: lines.join("\n"), data: { repo: address.fullName, sha, id: status.id, context: status.context, state: status.state, combinedState: combined?.state } };
    },
  }),
];
