/** The ChangeRequest DTO: summary plus git facts, review state, mergeability and the caller's permissions. */
import type { ChangePermissions, ChangeRequest, Commit } from "../../shared/types";
import { atLeast } from "../../shared/roles";
import { repoAccess } from "../access";
import type { DB } from "../db";
import { diff, repoGit } from "../git/read";
import { requiredChecksOf } from "../protections-core";
import { usersByEmails, userSummaries } from "../users-core";
import { type ChangeRow, type Changes, effectiveMergeRole, headRefOf, summarize } from "./core";
import { countNew } from "./gitops";
import type { Req } from "./guard";
import { analyze, type Analysis } from "./mergeability";
import { changeRange } from "./positions";

type Who = Pick<Req, "p" | "repo" | "access" | "user">;

export function permissionsFor(db: DB, who: Who, change: ChangeRow, analysis: Analysis): ChangePermissions {
  const { p, repo, access, user } = who;
  const level = access.level;
  const signedIn = !!user;
  const writable = !repo.archived_at;
  const isAuthor = signedIn && change.author_id === user.id;
  const open = change.state === "open";
  let pushToSource = false;
  if (signedIn && analysis.sourceRepo && !analysis.sourceRepo.archived_at) {
    pushToSource = change.kind === "merge_request" ? atLeast(level, "write") : atLeast(repoAccess(db, p, analysis.sourceRepo).level, "write");
  }
  return {
    merge: signedIn && writable && open && atLeast(level, effectiveMergeRole(analysis.protection)),
    edit: signedIn && writable && (isAuthor || atLeast(level, "maintain")),
    close: signedIn && writable && change.state !== "merged" && (isAuthor || atLeast(level, "write")),
    comment: signedIn && writable && level !== null,
    review: signedIn && writable && open && level !== null,
    pushToSource,
  };
}

/** Links commit authors and committers to accounts by email (GitPerson.user). */
export function linkPeople(db: DB, commits: Commit[]): Commit[] {
  const users = usersByEmails(db, commits.flatMap((c) => [c.author.email, c.committer.email]));
  return commits.map((c) => ({
    ...c,
    author: { ...c.author, user: users.get(c.author.email.toLowerCase()) ?? null },
    committer: { ...c.committer, user: users.get(c.committer.email.toLowerCase()) ?? null },
  }));
}

export async function presentChange(svc: Changes, who: Who, change: ChangeRow, known?: Analysis): Promise<ChangeRequest> {
  const { ctx } = svc;
  const { db } = ctx;
  const { p, repo, access, user } = who;
  const summary = summarize(db, p, repo, [change])[0]!;
  const analysis = known ?? (await analyze(ctx, repo, change, { level: access.level, signedIn: !!user }));
  const range = await changeRange(ctx, repo, change);
  const r = repoGit(ctx.repos, repo.id);
  let commitCount = 0;
  let changedFiles = 0;
  try {
    commitCount = await countNew(r, range.exclude, range.head);
    changedFiles = (await diff(r, range.base, range.head, { limits: { maxFiles: 0, maxLines: 0 } })).stats.files;
  } catch (error) {
    console.warn(`Could not measure change ${change.id}`, error);
  }
  const people = userSummaries(db, [...analysis.verdicts.approvedBy, ...analysis.verdicts.changesRequestedBy, change.merged_by, change.closed_by]);
  const summaries = (ids: string[]) => ids.map((id) => people.get(id)).filter((u): u is NonNullable<typeof u> => !!u);
  return {
    ...summary,
    body: change.body,
    headSha: change.head_sha,
    // The merge base as it is now (merged changes keep the one they were merged with).
    baseSha: range.base ?? change.base_sha,
    mergeCommitSha: change.merge_commit_sha,
    mergeMethod: change.merge_method,
    mergedBy: change.merged_by ? (people.get(change.merged_by) ?? null) : null,
    closedBy: change.closed_by ? (people.get(change.closed_by) ?? null) : null,
    sourceBranchExists: !!analysis.sourceSha,
    commitCount,
    changedFiles,
    reviewers: { approved: summaries(analysis.verdicts.approvedBy), changesRequested: summaries(analysis.verdicts.changesRequestedBy) },
    protection: analysis.protection
      ? { pattern: analysis.protection.pattern, requiredApprovals: analysis.protection.required_approvals, mergeRole: analysis.protection.merge_role, requiredStatusChecks: requiredChecksOf(analysis.protection) }
      : null,
    mergeability: analysis.mergeability,
    permissions: permissionsFor(db, who, change, analysis),
    headRef: headRefOf(change),
  };
}
