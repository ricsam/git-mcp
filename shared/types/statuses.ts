import type { UserSummary } from "./auth";
import type { Timestamp } from "./common";

/**
 * Commit statuses: results that CI/CD tools report on commits (builds, tests, deployments, review apps). Each report
 * names a `context` (what reported, e.g. "ci/build" or "cd/review-app"); the newest report of a context is its
 * current status, earlier ones stay as its history.
 *
 * pending: queued, not started; running: in progress; success; failure: the check ran and failed; error: the check
 * could not run; cancelled: stopped before it finished.
 */
export type CommitStatusState = "pending" | "running" | "success" | "failure" | "error" | "cancelled";

/**
 * The combined state of a commit's current statuses: failure when any is failure, error or cancelled; else pending when
 * any is pending or running; else success when there is at least one; none when nothing reported on the commit.
 */
export type CombinedStatusState = "success" | "failure" | "pending" | "none";

export interface CommitStatus {
  id: string;
  /** The commit (full SHA). */
  sha: string;
  context: string;
  state: CommitStatusState;
  /** One line of text, at most 300 characters. */
  description: string | null;
  /** Where the details are (an http or https URL). */
  targetUrl: string | null;
  /** Who reported it; null when the account no longer exists. */
  creator: UserSummary | null;
  createdAt: Timestamp;
}

/** GET /api/repos/:owner/:repo/commits/:ref/status, and the entries of GET /api/repos/:owner/:repo/statuses?shas= */
export interface CombinedStatus {
  /** The commit (full SHA). */
  sha: string;
  state: CombinedStatusState;
  /** The number of contexts that reported on the commit (statuses.length). */
  totalCount: number;
  /** The current status of every context, the most recently updated first. */
  statuses: CommitStatus[];
}

/** POST /api/repos/:owner/:repo/statuses/:sha */
export interface CreateCommitStatusRequest {
  state: CommitStatusState;
  /** 1–100 printable characters on one line, e.g. "ci/build". Leading and trailing spaces are removed. */
  context: string;
  /** At most 300 characters on one line; empty or null: none. */
  description?: string | null;
  /** An absolute http or https URL of at most 2000 characters, without credentials; empty or null: none. */
  targetUrl?: string | null;
}
