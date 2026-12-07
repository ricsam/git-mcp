/**
 * Renders API DTOs (shared/types) as compact, model-friendly text. Pure functions: no I/O, so they are unit tested with
 * plain objects. Text written by other people (descriptions, names, messages, comments, file contents) is returned
 * inside untrusted-content blocks by the callers (see text.ts `untrusted`).
 */
import type {
  Branch,
  ChangeComment,
  ChangeEvent,
  ChangeKind,
  ChangeRequest,
  ChangeRequestSummary,
  CodeSearchHit,
  CombinedStatus,
  CombinedStatusState,
  Commit,
  CommitStatus,
  DiffLine,
  DiffResult,
  FileDiff,
  GitPerson,
  Group,
  RepoSummary,
  Repository,
  Tag,
  TimelineItem,
  TreeEntry,
  UserSummary,
} from "../../shared/types";
import { MAX_COMMENT_CHARS, MAX_TEXT_CHARS, clipText, day, formatBytes, indent, oneLine, plural, time } from "./text";

// ---------------------------------------------------------------------------------------------------------------
// Links into the web app

export interface Urls {
  repo(fullName: string): string;
  change(fullName: string, kind: ChangeKind, number: number): string;
  commit(fullName: string, sha: string): string;
  blob(fullName: string, ref: string, path: string): string;
  tree(fullName: string, ref: string, path: string): string;
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export function urlsFor(baseUrl: string): Urls {
  const repo = (fullName: string) => `${baseUrl}/${fullName.split("/").map(encodeURIComponent).join("/")}`;
  return {
    repo,
    change: (fullName, kind, number) => `${repo(fullName)}/${kind === "merge_request" ? "merge-requests" : "pulls"}/${number}`,
    commit: (fullName, sha) => `${repo(fullName)}/commit/${sha}`,
    blob: (fullName, ref, path) => `${repo(fullName)}/blob/${encodePath(ref)}/${encodePath(path)}`,
    tree: (fullName, ref, path) => `${repo(fullName)}/tree/${encodePath(ref)}${path ? `/${encodePath(path)}` : ""}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// People

export const handleOf = (user: UserSummary | null | undefined) => (user ? `@${user.handle}` : "a deleted user");
export const personOf = (user: UserSummary | null | undefined) => (user ? `${user.name} (@${user.handle})` : "a deleted user");

export function gitPerson(person: GitPerson | null | undefined, withEmail = false): string {
  if (!person) return "unknown";
  const email = withEmail && person.email ? ` <${person.email}>` : "";
  const account = person.user ? ` (@${person.user.handle})` : "";
  return `${person.name}${email}${account}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Repositories and groups

export function repoLine(repo: RepoSummary): string {
  const flags: string[] = [repo.visibility];
  if (repo.isFork) flags.push(repo.parent ? `fork of ${repo.parent.fullName}` : "fork");
  if (repo.archived) flags.push("archived");
  if (repo.empty) flags.push("empty");
  const open: string[] = [];
  if (repo.openMergeRequests) open.push(plural(repo.openMergeRequests, "open merge request"));
  if (repo.openPullRequests) open.push(plural(repo.openPullRequests, "open pull request"));
  const description = oneLine(repo.description, 160);
  return `${repo.fullName} [${flags.join(", ")}] default branch ${repo.defaultBranch}; updated ${day(repo.updatedAt)}${open.length ? `; ${open.join(", ")}` : ""}${description ? ` — ${description}` : ""}`;
}

/** What the caller's permissions on a repository allow, in words. */
export function abilities(repo: Pick<Repository, "permissions" | "archived">): string[] {
  const p = repo.permissions;
  const out: string[] = [];
  if (p.read) out.push("browse and read");
  if (p.push) out.push("push branches (commit_files, create_branch)");
  if (p.openMergeRequest) out.push("open merge requests from its branches");
  if (p.fork) out.push("fork it and open pull requests from the fork");
  if (p.maintain) out.push("manage settings and branch protection");
  if (p.admin) out.push("administer it (collaborators, visibility, delete)");
  if (repo.archived) out.push("(archived: read-only, nothing can be changed)");
  return out;
}

export function repositoryFacts(repo: Repository, urls: Urls): string {
  const lines: string[] = [];
  const kind = [repo.visibility, repo.archived ? "archived" : null, repo.empty ? "empty (no commits yet)" : null].filter(Boolean).join(", ");
  lines.push(`${repo.fullName} — ${kind}; default branch ${repo.defaultBranch}`);
  lines.push(`URL: ${urls.repo(repo.fullName)}`);
  lines.push(`Clone: ${repo.cloneUrls.https}${repo.cloneUrls.ssh ? ` | ${repo.cloneUrls.ssh}` : ""}`);
  lines.push(`Your access: ${repo.permissions.role ?? (repo.permissions.read ? "read (visibility only, no role)" : "none")}. You can ${abilities(repo).join("; ") || "nothing"}.`);
  if (repo.isFork) lines.push(repo.parent ? `Fork of ${repo.parent.fullName}.` : "A fork whose parent is deleted or not visible to you.");
  lines.push(
    `${plural(repo.branchCount, "branch", "branches")}, ${plural(repo.tagCount, "tag")}, ${plural(repo.forkCount, "fork")}; ${plural(repo.openMergeRequests, "open merge request")}, ${plural(repo.openPullRequests, "open pull request")}.`,
  );
  lines.push(
    `Merge methods: ${repo.settings.mergeMethods.join(", ")} (default ${repo.settings.defaultMergeMethod}); source branch deleted after merge by default: ${repo.settings.deleteBranchOnMerge ? "yes" : "no"}; forking ${repo.settings.allowForking ? "allowed" : "disabled"}.`,
  );
  lines.push(`Created ${day(repo.createdAt)}; updated ${day(repo.updatedAt)}; last push ${repo.pushedAt ? day(repo.pushedAt) : "never"}.`);
  return lines.join("\n");
}

export function groupLine(group: Group): string {
  const description = oneLine(group.description, 160);
  return `${group.slug} — ${oneLine(group.name, 80)} (${group.myRole ? `your role: ${group.myRole}` : "you are not a member"}; ${plural(group.memberCount, "member")}; ${plural(group.repoCount, "repository", "repositories")} visible to you)${description ? ` — ${description}` : ""}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Refs, commits, trees

export function branchLine(branch: Branch): string {
  const flags: string[] = [];
  if (branch.isDefault) flags.push("default");
  if (branch.protected) flags.push("protected");
  if (branch.aheadBehind) flags.push(`${branch.aheadBehind.ahead} ahead, ${branch.aheadBehind.behind} behind the default branch`);
  return `${branch.name}${flags.length ? ` (${flags.join(", ")})` : ""} — ${branch.commit.shortSha} ${day(branch.commit.author.date)} ${branch.commit.author.name}: ${oneLine(branch.commit.subject, 100)}`;
}

export function tagLine(tag: Tag): string {
  const note = tag.annotation ? ` — annotated: ${oneLine(tag.annotation.message, 100)}` : "";
  return `${tag.name} → ${tag.commit.shortSha} ${day(tag.commit.author.date)} ${tag.commit.author.name}: ${oneLine(tag.commit.subject, 80)}${note}`;
}

export function commitLine(commit: Commit): string {
  const merge = commit.parents.length > 1 ? " [merge]" : "";
  return `${commit.shortSha} ${day(commit.author.date)} ${commit.author.name}: ${oneLine(commit.subject, 120)}${merge}`;
}

export function commitMessage(commit: Commit): string {
  return clipText(commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject, MAX_TEXT_CHARS).text;
}

export function commitFacts(commit: Commit, urls: Urls, repoFull: string, branches?: string[]): string {
  const lines = [`commit ${commit.sha}`, `URL: ${urls.commit(repoFull, commit.sha)}`, `Author: ${gitPerson(commit.author, true)}  ${time(commit.author.date)}`];
  if (commit.committer && (commit.committer.email !== commit.author.email || commit.committer.name !== commit.author.name || commit.committer.date !== commit.author.date))
    lines.push(`Committer: ${gitPerson(commit.committer, true)}  ${time(commit.committer.date)}`);
  lines.push(`Parents: ${commit.parents.length ? commit.parents.map((sha) => sha.slice(0, 7)).join(", ") : "none (root commit)"}`);
  if (branches?.length) lines.push(`On branches: ${branches.join(", ")}`);
  return lines.join("\n");
}

const TREE_ICON: Record<TreeEntry["type"], string> = { tree: "/", blob: "", symlink: " -> (symlink)", submodule: " (submodule)" };

/** One line per entry, directories first as the API returns them: `src/`, `app.ts  1.2 KiB`. */
export function treeLines(entries: TreeEntry[], depth = 0): string[] {
  const pad = "  ".repeat(depth);
  return entries.map((entry) => {
    if (entry.type === "tree") return `${pad}${entry.name}/`;
    const size = entry.type === "blob" ? `  ${formatBytes(entry.size)}` : "";
    return `${pad}${entry.name}${TREE_ICON[entry.type]}${size}`;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Commit statuses

/** One status: `[failure] ci/build — 3 tests failed — https://ci.example.com/run/7 (@ci-bot, 2026-01-02 10:00 UTC)`. */
export function statusLine(status: CommitStatus): string {
  const parts = [`[${status.state}] ${oneLine(status.context, 100)}`];
  if (status.description) parts.push(oneLine(status.description, 300));
  if (status.targetUrl) parts.push(oneLine(status.targetUrl, 2000));
  return `${parts.join(" — ")} (${handleOf(status.creator)}, ${time(status.createdAt)})`;
}

/** "3 contexts reported: 1 succeeded, 1 failed, 1 pending or running", or that nothing reported. */
export function combinedStatusText(status: Pick<CombinedStatus, "statuses" | "totalCount">): string {
  if (!status.totalCount) return "nothing has reported a status on this commit";
  const count = (...states: CommitStatus["state"][]) => status.statuses.filter((s) => states.includes(s.state)).length;
  const parts: string[] = [];
  const succeeded = count("success");
  const failed = count("failure", "error", "cancelled");
  const unfinished = count("pending", "running");
  if (succeeded) parts.push(`${succeeded} succeeded`);
  if (failed) parts.push(`${failed} failed, errored or cancelled`);
  if (unfinished) parts.push(`${unfinished} pending or running`);
  return `${plural(status.totalCount, "context")} reported: ${parts.join(", ")}`;
}

const HEAD_STATUS_TEXT: Record<CombinedStatusState, string> = {
  success: "success (every check that reported succeeded)",
  failure: "failure (a check failed, reported an error or was cancelled)",
  pending: "pending (checks are pending or running)",
  none: "none (nothing reported a status on the head commit)",
};

/**
 * The checks of a change's head commit, one line each, the required contexts marked; required contexts that have not
 * reported get a line of their own. Callers put the lines in an untrusted-content block (contexts and descriptions are
 * other people's text).
 */
export function checkLines(status: CombinedStatus, required: string[]): string[] {
  const lines = status.statuses.map((s) => `${statusLine(s)}${required.includes(s.context) ? " [required]" : ""}`);
  const reported = new Set(status.statuses.map((s) => s.context));
  for (const context of required) if (!reported.has(context)) lines.push(`[expected] ${oneLine(context, 100)} — required by branch protection, has not reported yet`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------
// Code search

/** Hits grouped by repository and file; a hit is `line: preview`. */
export function searchLines(hits: CodeSearchHit[], showRepo: boolean): string[] {
  const out: string[] = [];
  let repo: string | null = null;
  let file: string | null = null;
  for (const hit of hits) {
    if (showRepo && hit.repo.fullName !== repo) {
      repo = hit.repo.fullName;
      file = null;
      out.push(`${repo} (${hit.ref})`);
    }
    if (hit.path !== file || (showRepo && hit.repo.fullName !== repo)) {
      file = hit.path;
      out.push(`${showRepo ? "  " : ""}${hit.path}`);
    }
    out.push(`${showRepo ? "    " : "  "}${hit.line}: ${oneLine(hit.preview, 240)}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Diffs

const STATUS_MARK: Record<FileDiff["status"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", copied: "C", type_changed: "T" };

export function fileOverviewLine(file: FileDiff): string {
  const rename = file.status === "renamed" || file.status === "copied" ? `${file.oldPath} → ${file.path}${file.similarity !== null ? ` (${file.similarity}%)` : ""}` : file.path;
  const stats = file.binary ? "binary" : `+${file.additions} −${file.deletions}`;
  return `${STATUS_MARK[file.status] ?? "?"} ${rename} (${stats})`;
}

export function diffSummaryLine(diff: DiffResult): string {
  const { files, additions, deletions } = diff.stats;
  return `${plural(files, "file")} changed, +${additions} −${deletions}`;
}

function diffLine(line: DiffLine, width: number, numbers: boolean): string {
  if (line.type === "meta") {
    const text = line.content.startsWith("\\") ? line.content : `\\ ${line.content}`;
    return numbers ? `${" ".repeat(width)} | ${text}` : text;
  }
  const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
  if (!numbers) return prefix + line.content;
  const n = line.type === "del" ? line.oldLine : line.newLine;
  return `${String(n ?? "").padStart(width)} |${prefix}${line.content}`;
}

/**
 * One file as a unified patch (git style headers). With `lineNumbers`, every hunk line starts with the number to use for
 * an inline comment: the new file's line number for context and added lines, the old file's for removed lines (`-`).
 */
export function filePatch(file: FileDiff, lineNumbers = false): string {
  const from = file.status === "added" ? "/dev/null" : `a/${file.oldPath}`;
  const to = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
  const out = [`diff --git a/${file.oldPath} b/${file.path}`];
  if (file.status === "added") out.push(`new file mode ${file.newMode ?? "100644"}`);
  else if (file.status === "deleted") out.push(`deleted file mode ${file.oldMode ?? "100644"}`);
  else if (file.oldMode && file.newMode && file.oldMode !== file.newMode) out.push(`old mode ${file.oldMode}`, `new mode ${file.newMode}`);
  if (file.status === "renamed" || file.status === "copied") {
    const verb = file.status === "renamed" ? "rename" : "copy";
    out.push(`similarity index ${file.similarity ?? 100}%`, `${verb} from ${file.oldPath}`, `${verb} to ${file.path}`);
  }
  if (file.binary) {
    out.push(`Binary files ${from} and ${to} differ`);
    return out.join("\n");
  }
  if (file.hunks.length === 0) return out.join("\n");
  out.push(`--- ${from}`, `+++ ${to}`);
  const numbers = lineNumbers ? file.hunks.flatMap((hunk) => hunk.lines.map((line) => (line.type === "del" ? line.oldLine : line.newLine) ?? 0)) : [];
  const width = lineNumbers ? String(Math.max(1, ...numbers)).length : 0;
  for (const hunk of file.hunks) {
    out.push(hunk.header);
    for (const line of hunk.lines) out.push(diffLine(line, width, lineNumbers));
  }
  return out.join("\n");
}

export interface RenderedDiff {
  /** Header with the totals and a one-line-per-file overview. */
  overview: string;
  /** The patches that fit, separated by blank lines. */
  patch: string;
  filesShown: number;
  /** Files whose patch is not included: too large for the server, or beyond this result's size limit. */
  omitted: { file: FileDiff; reason: "server" | "size" | "binary-or-empty" }[];
  /** Notes to show to the model about what is missing and how to get it. */
  notes: string[];
}

/**
 * Renders a DiffResult: an overview of every file, then the unified patches in order until `maxChars` is reached. Files
 * left out (patch too large for the server, or no room left) are named with how to fetch them.
 */
export function renderDiff(diff: DiffResult, options: { maxChars: number; lineNumbers?: boolean; pathHint?: string }): RenderedDiff {
  const overviewLines = [diffSummaryLine(diff), ...diff.files.map(fileOverviewLine)];
  const patches: string[] = [];
  const omitted: RenderedDiff["omitted"] = [];
  let size = 0;
  for (const file of diff.files) {
    if (file.truncated) {
      omitted.push({ file, reason: "server" });
      continue;
    }
    const patch = filePatch(file, options.lineNumbers);
    if (patches.length > 0 && size + patch.length + 2 > options.maxChars) {
      omitted.push({ file, reason: "size" });
      continue;
    }
    // A single file larger than the whole budget is cut at a line boundary.
    const fitted = patch.length > options.maxChars ? cutPatch(patch, options.maxChars) : patch;
    if (fitted !== patch) omitted.push({ file, reason: "size" });
    patches.push(fitted);
    size += fitted.length + 2;
  }
  const notes: string[] = [];
  const bySize = omitted.filter((o) => o.reason === "size");
  const byServer = omitted.filter((o) => o.reason === "server");
  const named = (list: typeof omitted) => list.slice(0, 20).map((o) => o.file.path).join(", ") + (list.length > 20 ? `, … (${list.length - 20} more)` : "");
  if (byServer.length) notes.push(`The server left out the patch of ${plural(byServer.length, "file")} that changed too much (${named(byServer)}); request one at a time with path=<file>.`);
  if (bySize.length) notes.push(`${plural(bySize.length, "patch", "patches")} did not fit into this result (${named(bySize)}); request them with path=<file>.`);
  if (diff.truncated) notes.push("The diff has more files than the server returns at once; the overview above lists the files it returned (the totals count them all). Narrow it with path=<file or directory>.");
  return { overview: overviewLines.join("\n"), patch: patches.join("\n\n"), filesShown: patches.length, omitted, notes };
}

function cutPatch(patch: string, max: number): string {
  const lines = patch.split("\n");
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length + 1 > max) break;
    kept.push(line);
    size += line.length + 1;
  }
  return kept.join("\n") + "\n… [patch cut here]";
}

// ---------------------------------------------------------------------------------------------------------------
// Merge requests and pull requests

export const kindName = (kind: ChangeKind) => (kind === "merge_request" ? "merge request" : "pull request");
/** The way the web app writes a number: !12 for merge requests, #12 for pull requests. */
export const changeLabel = (kind: ChangeKind, number: number) => `${kind === "merge_request" ? "!" : "#"}${number}`;

export function changeLine(change: ChangeRequestSummary): string {
  const source = change.kind === "pull_request" ? `${change.sourceRepo?.fullName ?? "(deleted fork)"}:${change.sourceBranch}` : change.sourceBranch;
  const bits = [plural(change.commentCount, "comment")];
  if (change.approvals) bits.push(plural(change.approvals, "approval"));
  if (change.headStatus && change.headStatus !== "none") bits.push(`checks ${change.headStatus}`);
  if (change.draft) bits.push("draft");
  return `${change.kind === "merge_request" ? "MR" : "PR"} ${changeLabel(change.kind, change.number)} [${change.state}] "${oneLine(change.title, 120)}" by ${handleOf(change.author)}: ${source} → ${change.targetBranch} (${bits.join(", ")}); updated ${day(change.updatedAt)}`;
}

/** What the caller may do with a change, in words. */
export function changeAbilities(change: ChangeRequest): string[] {
  const p = change.permissions;
  const out: string[] = [];
  if (p.comment) out.push("comment (comment_on_change)");
  if (p.review) out.push("review (review_change)");
  if (p.edit) out.push("edit title, description, target branch and draft state (update_change)");
  if (p.close) out.push("close or reopen it (update_change)");
  if (p.merge) out.push("merge it (merge_change)");
  if (p.pushToSource) out.push("push more commits to the source branch (commit_files)");
  return out;
}

export function mergeabilityText(change: ChangeRequest): string {
  const m = change.mergeability;
  const status: Record<string, string> = {
    checking: "not computed yet (ask again in a moment)",
    mergeable: "merges cleanly",
    conflict: `has conflicts${m.conflicts.length ? ` in ${m.conflicts.slice(0, 20).join(", ")}${m.conflicts.length > 20 ? ", …" : ""}` : ""}`,
    up_to_date: "nothing to merge: the head is already contained in the target branch",
    source_missing: "the source branch or fork no longer exists",
    target_missing: "the target branch no longer exists",
  };
  return status[m.status] ?? m.status;
}

export function changeFacts(change: ChangeRequest, repoFull: string, urls: Urls): string {
  const kind = kindName(change.kind);
  const source = change.kind === "pull_request" ? `${change.sourceRepo?.fullName ?? "(deleted fork)"}:${change.sourceBranch}` : change.sourceBranch;
  const state = change.state === "merged" ? `merged ${time(change.mergedAt)}${change.mergedBy ? ` by ${handleOf(change.mergedBy)}` : ""}${change.mergeMethod ? ` (${change.mergeMethod})` : ""}` : change.state === "closed" ? `closed ${time(change.closedAt)}${change.closedBy ? ` by ${handleOf(change.closedBy)}` : ""}` : "open";
  const lines: string[] = [];
  lines.push(`${kind[0]!.toUpperCase()}${kind.slice(1)} ${changeLabel(change.kind, change.number)} in ${repoFull} — ${state}${change.draft ? ", draft" : ""}`);
  lines.push(`URL: ${urls.change(repoFull, change.kind, change.number)}`);
  lines.push(`From ${source} into ${repoFull}:${change.targetBranch}${change.sourceBranchExists ? "" : " (the source branch no longer exists)"}`);
  lines.push(`Author: ${handleOf(change.author)}; opened ${time(change.createdAt)}, updated ${time(change.updatedAt)}`);
  lines.push(`Head ${change.headSha}${change.baseSha ? `, merge base ${change.baseSha.slice(0, 7)}` : ""}; ${plural(change.commitCount, "commit")}, ${plural(change.changedFiles, "changed file")}`);
  if (change.state === "open") {
    lines.push(`Mergeability: ${mergeabilityText(change)}${change.mergeability.methods.length ? `; methods that work now: ${change.mergeability.methods.join(", ")}` : ""}`);
    lines.push(change.mergeability.blockers.length ? `Blockers for you: ${change.mergeability.blockers.join("; ")}` : "Blockers for you: none");
  } else if (change.mergeCommitSha) lines.push(`Merge commit: ${change.mergeCommitSha.slice(0, 7)}`);
  lines.push(`Checks on the head commit: ${HEAD_STATUS_TEXT[change.headStatus ?? "none"] ?? change.headStatus}`);
  const approved = change.reviewers.approved.map(handleOf);
  const requested = change.reviewers.changesRequested.map(handleOf);
  lines.push(`Reviews: ${approved.length ? `approved by ${approved.join(", ")}` : "no approvals"}${requested.length ? `; changes requested by ${requested.join(", ")}` : ""}`);
  if (change.protection) {
    const checks = change.protection.requiredStatusChecks ?? [];
    lines.push(
      `Branch protection on ${change.protection.pattern}: ${plural(change.protection.requiredApprovals, "approval")} required, merge needs the ${change.protection.mergeRole} role${checks.length ? `, required status checks: ${checks.map((context) => JSON.stringify(context)).join(", ")}` : ""}`,
    );
  }
  const abilities = changeAbilities(change);
  lines.push(`You can: ${abilities.length ? abilities.join("; ") : "read it only"}`);
  return lines.join("\n");
}

function commentHeader(comment: ChangeComment): string {
  const bits = [`${handleOf(comment.author)} ${time(comment.createdAt)}`, `id ${comment.id}`];
  if (comment.resolved) bits.push("resolved");
  return bits.join(", ");
}

function positionText(comment: ChangeComment): string {
  const p = comment.position;
  if (!p) return "";
  return ` on ${p.path}:${p.line} (${p.side} side${p.outdated ? ", outdated: the code changed since" : ""})`;
}

export function commentBlock(comment: ChangeComment, label: string, prefix = ""): string {
  const head = `${prefix}[${label}] ${commentHeader(comment)}${positionText(comment)}:`;
  const hunk = comment.position?.diffHunk ? `${indent(comment.position.diffHunk.split("\n").slice(-6).join("\n"), `${prefix}  | `)}\n` : "";
  return `${head}\n${hunk}${indent(clipText(comment.body || "(empty)", MAX_COMMENT_CHARS).text, `${prefix}  `)}`;
}

const EVENT_TEXT: Partial<Record<ChangeEvent["kind"], (data: Record<string, unknown>) => string>> = {
  pushed: (d) => `pushed ${typeof d.commits === "number" ? plural(d.commits, "commit") : "commits"}${d.forced ? " (force push)" : ""}${typeof d.after === "string" ? ` — head is now ${d.after.slice(0, 7)}` : ""}`,
  merged: (d) => `merged${typeof d.method === "string" ? ` by ${d.method}` : ""}${typeof d.mergeCommitSha === "string" ? ` (${d.mergeCommitSha.slice(0, 7)})` : ""}`,
  title_changed: (d) => `changed the title from "${oneLine(String(d.from ?? ""), 80)}" to "${oneLine(String(d.to ?? ""), 80)}"`,
  target_changed: (d) => `changed the target branch from ${String(d.from ?? "?")} to ${String(d.to ?? "?")}`,
  source_deleted: (d) => `the source branch${typeof d.branch === "string" ? ` ${d.branch}` : ""} was deleted`,
  draft: () => "marked it as a draft",
  ready: () => "marked it ready for review",
  closed: () => "closed it",
  reopened: () => "reopened it",
  review_dismissed: () => "an approval was dismissed by new commits",
};

export function eventLine(event: ChangeEvent): string {
  const text = EVENT_TEXT[event.kind]?.(event.data ?? {}) ?? event.kind;
  return `[${time(event.createdAt)}] ${handleOf(event.actor)}: ${text}`;
}

/** The timeline items rendered one by one (oldest first), so callers can drop the oldest ones to fit a size budget. */
export function timelineItems(items: TimelineItem[]): string[] {
  return items.map((item) => {
    if (item.type === "event") return eventLine(item.event);
    if (item.type === "comment") {
      const lines = [commentBlock(item.comment, "comment")];
      for (const reply of item.replies) lines.push(commentBlock(reply, "reply", "  "));
      return lines.join("\n");
    }
    const review = item.review;
    const state = review.state === "approved" ? "approved" : review.state === "changes_requested" ? "requested changes" : "commented";
    const lines = [`[review] ${handleOf(review.author)} ${state} on ${review.commitSha.slice(0, 7)}, ${time(review.createdAt)}, id ${review.id}${review.dismissed ? " (dismissed)" : ""}${review.body ? `:\n${indent(review.body, "  ")}` : ""}`];
    for (const comment of item.comments) lines.push(commentBlock(comment, "inline", "  "));
    return lines.join("\n");
  });
}
