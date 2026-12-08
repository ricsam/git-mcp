import type { UserSummary } from "./auth";
import type { Timestamp } from "./common";
import type { RepoRef } from "./repos";
import type { CombinedStatusState } from "./statuses";

/**
 * Two models, one numbered sequence per target repository:
 * - merge_request: from a branch of the same repository, opened by people who can push to it (write);
 * - pull_request: from a branch of a fork, opened by anyone who can read the target (every signed-in user for public
 *   repositories). The kind follows from the source: same repository → merge request, a fork → pull request.
 * Refs: refs/merge-requests/<n>/head and refs/pull/<n>/head in the target repository track the source head.
 */
export type ChangeKind = "merge_request" | "pull_request";
export type ChangeState = "open" | "closed" | "merged";
/** merge: merge commit; squash: one new commit; fast_forward: move the target (only when possible); rebase: replay commits linearly. */
export type MergeMethod = "merge" | "squash" | "fast_forward" | "rebase";

/**
 * An entry of GET /api/repos/:owner/:repo/changes: `state` (default open), `kind`, `author`, `q`, `sourceBranch` and
 * `number` (`12,15,40`: 1 to 100 numbers) filter the list; `sort` is created (the default: the newest first) or
 * updated (the most recently updated first). See internal-docs/api.md.
 */
export interface ChangeRequestSummary {
  id: string;
  number: number;
  kind: ChangeKind;
  title: string;
  state: ChangeState;
  draft: boolean;
  author: UserSummary | null;
  /**
   * The repository the source branch lives in (this repository for merge requests). null when the fork was deleted,
   * and for callers who cannot read it (a private fork is never named to people without access).
   */
  sourceRepo: RepoRef | null;
  sourceBranch: string;
  targetBranch: string;
  commentCount: number;
  /** Current approvals that count (write or higher, not the author, not dismissed). */
  approvals: number;
  /**
   * The combined state of the commit statuses reported on the head commit in this repository (statuses reported to a
   * fork do not count): failure, pending, success, or none when nothing reported.
   */
  headStatus: CombinedStatusState;
  createdAt: Timestamp;
  /**
   * Moves forward whenever the change does (state, draft flag, title, description, target branch, head, comments,
   * reviews); never earlier than mergedAt or closedAt. The list's sort=updated orders by it.
   */
  updatedAt: Timestamp;
  mergedAt: Timestamp | null;
  closedAt: Timestamp | null;
}

export type MergeabilityStatus =
  | "checking" // not computed yet
  | "mergeable" // merges cleanly
  | "conflict" // the merge has conflicts (see conflicts)
  | "up_to_date" // nothing to merge: the head is already contained in the target
  | "source_missing" // the source branch or fork is gone
  | "target_missing"; // the target branch is gone

export interface Mergeability {
  status: MergeabilityStatus;
  /** Conflicting paths when status is conflict (bounded). */
  conflicts: string[];
  /** Methods that would work now, among the repository's allowed methods (fast_forward only when possible). */
  methods: MergeMethod[];
  /** Why the caller cannot merge right now, in plain language (empty when they can). */
  blockers: string[];
  /** The target and head commits the computation used. */
  targetSha: string | null;
  headSha: string | null;
}

export interface ChangePermissions {
  merge: boolean;
  /** Edit title, description, target branch, draft state. */
  edit: boolean;
  close: boolean;
  comment: boolean;
  review: boolean;
  /** Push to the source branch (write on the source repository). */
  pushToSource: boolean;
}

/** GET /api/repos/:owner/:repo/changes/:number */
export interface ChangeRequest extends ChangeRequestSummary {
  body: string;
  /** Latest source commit known to the server. */
  headSha: string;
  /** Merge base of target and head: as it is now for open and closed changes; merged ones keep the one they were merged with. */
  baseSha: string | null;
  mergeCommitSha: string | null;
  mergeMethod: MergeMethod | null;
  mergedBy: UserSummary | null;
  closedBy: UserSummary | null;
  /** The source branch still exists in the source repository. */
  sourceBranchExists: boolean;
  /** Commits and changed files between merge base and head. */
  commitCount: number;
  changedFiles: number;
  reviewers: { approved: UserSummary[]; changesRequested: UserSummary[] };
  /** Rules of the branch protection that applies to the target branch, if any. */
  protection: { pattern: string; requiredApprovals: number; mergeRole: string; requiredStatusChecks: string[] } | null;
  mergeability: Mergeability;
  permissions: ChangePermissions;
  /** The server-managed ref holding the head, e.g. refs/pull/12/head. */
  headRef: string;
}

/** An inline comment's anchor: a line of the diff between merge base and the head it was written on. */
export interface CommentPosition {
  path: string;
  /** new: a line of the head version (added or context); old: a line of the base version (deleted or context). */
  side: "old" | "new";
  /** The line in the current diff while the comment is not outdated (lines that moved are followed); else as written. */
  line: number;
  /** The head commit the comment was written against. */
  commitSha: string;
  /** The current head changed this part of the file since; the comment no longer maps onto the current diff. */
  outdated: boolean;
  /** A few diff lines ending at the commented line, as they were when commented. */
  diffHunk: string | null;
}

export interface ChangeComment {
  id: string;
  author: UserSummary | null;
  body: string;
  /** Replies point at the first comment of their thread. */
  inReplyToId: string | null;
  /** Set when the comment was submitted as part of a review. */
  reviewId: string | null;
  /** Inline comments only (the first comment of a thread; replies have none). */
  position: CommentPosition | null;
  /** A thread is resolved or not as a whole: every comment of it reports the state of its first comment. */
  resolved: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type ReviewState = "approved" | "changes_requested" | "commented";

export interface ChangeReview {
  id: string;
  author: UserSummary | null;
  state: ReviewState;
  body: string;
  /** The head the review was submitted on. */
  commitSha: string;
  /** Approvals are dismissed by new commits when the branch protection says so. */
  dismissed: boolean;
  createdAt: Timestamp;
}

export type ChangeEventKind =
  | "pushed" // data: { before, after, commits, forced }
  | "closed"
  | "reopened"
  | "merged" // data: { method, mergeCommitSha, sourceBranchDeleted? }; method is null when the head was landed by a push
  | "title_changed" // data: { from, to }
  | "target_changed" // data: { from, to }
  | "draft" // marked as draft
  | "ready" // marked ready for review
  | "review_dismissed" // data: { reviewId }
  | "source_deleted"; // data: { branch }

export interface ChangeEvent {
  id: string;
  actor: UserSummary | null;
  kind: ChangeEventKind;
  data: Record<string, unknown>;
  createdAt: Timestamp;
}

/**
 * GET /api/repos/:owner/:repo/changes/:number/timeline: oldest first. A comment item carries the replies of its thread;
 * review comments are nested in their review item, together with the replies to them.
 */
export type TimelineItem =
  | { type: "comment"; at: Timestamp; comment: ChangeComment; replies: ChangeComment[] }
  | { type: "review"; at: Timestamp; review: ChangeReview; comments: ChangeComment[] }
  | { type: "event"; at: Timestamp; event: ChangeEvent };

// Request bodies

/** POST /api/repos/:owner/:repo/changes (the target repository). */
export interface CreateChangeRequest {
  title: string;
  body?: string;
  /** "<owner>/<name>" of the fork holding the source branch; omit for a branch of this repository (a merge request). */
  sourceRepo?: string;
  sourceBranch: string;
  /** Default: the target repository's default branch. */
  targetBranch?: string;
  draft?: boolean;
}

export interface UpdateChangeRequest {
  title?: string;
  body?: string;
  targetBranch?: string;
  draft?: boolean;
  /** Close or reopen. Merged change requests cannot change state. */
  state?: "open" | "closed";
}

export interface MergeChangeRequest {
  /** Default: the repository's default merge method. */
  method?: MergeMethod;
  /** Merge or squash commit subject; a default is generated. */
  commitTitle?: string;
  commitMessage?: string;
  /** Refuse (409) when the head moved on since the caller looked. */
  expectedHeadSha?: string;
  /** Delete the source branch after merging (merge requests only, and only with write on the source). */
  deleteSourceBranch?: boolean;
}

export interface CreateCommentRequest {
  body: string;
  /** Reply to a thread (the first comment's ID, or any comment in it). */
  inReplyToId?: string;
  /** Inline comment on the current diff; commitSha defaults to the current head. */
  position?: { path: string; side: "old" | "new"; line: number; commitSha?: string };
}

export interface SubmitReviewRequest {
  state: ReviewState;
  body?: string;
  /** Inline comments submitted with the review. */
  comments?: { body: string; path: string; side: "old" | "new"; line: number }[];
  /** Refuse (409) when the head moved on since the reviewer looked. */
  commitSha?: string;
}
