/**
 * Shared pieces of the changes module (merge requests and pull requests): row types, the per-repository lock,
 * timestamps, events, review verdicts and the summary DTO.
 */
import type { ChangeEventKind, ChangeKind, ChangeRequestSummary, ChangeState, MergeMethod, RepoRole } from "../../shared/types";
import { MERGE_REQUEST_REFS, PULL_REQUEST_REFS } from "../../shared/refs";
import { atLeast, roleRank } from "../../shared/roles";
import { canRead, type Principal, repoRole } from "../access";
import type { DB } from "../db";
import { type AppContext, fail } from "../http";
import type { ProtectionRow } from "../protections-core";
import { getRepo, type RepoRow, toRepoRef } from "../repos-core";
import { combinedStates } from "../statuses-core";
import { getUser, userSummaries } from "../users-core";

export interface ChangeRow {
  id: string;
  repo_id: string;
  number: number;
  kind: ChangeKind;
  title: string;
  body: string;
  author_id: string | null;
  source_repo_id: string | null;
  source_branch: string;
  target_branch: string;
  head_sha: string;
  base_sha: string | null;
  state: ChangeState;
  draft: number;
  merge_commit_sha: string | null;
  merge_method: MergeMethod | null;
  merged_by: string | null;
  merged_at: string | null;
  closed_by: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReviewRow {
  id: string;
  change_id: string;
  author_id: string | null;
  state: "approved" | "changes_requested" | "commented";
  body: string;
  commit_sha: string;
  dismissed_at: string | null;
  created_at: string;
}

export interface CommentRow {
  id: string;
  change_id: string;
  author_id: string | null;
  body: string;
  in_reply_to_id: string | null;
  review_id: string | null;
  path: string | null;
  side: "old" | "new" | null;
  line: number | null;
  commit_sha: string | null;
  diff_hunk: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventRow {
  id: string;
  change_id: string;
  actor_id: string | null;
  kind: ChangeEventKind;
  data: string;
  created_at: string;
}

export const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "fast_forward", "rebase"];

/** "merge request" / "pull request", for messages. */
export const noun = (kind: ChangeKind) => (kind === "merge_request" ? "merge request" : "pull request");
/** "!12" for merge requests, "#12" for pull requests. */
export const label = (change: Pick<ChangeRow, "kind" | "number">) => `${change.kind === "merge_request" ? "!" : "#"}${change.number}`;

/** The server-managed ref holding the head of a change in the target repository. */
export function headRefOf(change: Pick<ChangeRow, "kind" | "number">): string {
  return `${change.kind === "merge_request" ? MERGE_REQUEST_REFS : PULL_REQUEST_REFS}${change.number}/head`;
}

// ---------------------------------------------------------------------------------------------------------------
// Time: strictly increasing timestamps, so rows created within one millisecond still sort in the order they happened.

let lastStamp = 0;
export function stamp(): string {
  let time = Date.now();
  if (time <= lastStamp) time = lastStamp + 1;
  lastStamp = time;
  return new Date(time).toISOString();
}

// ---------------------------------------------------------------------------------------------------------------
// Serializing work per key (the target repository): creating changes, merging, and push synchronization move refs and
// states and must not interleave. Never await events.emit() inside run(): handlers take the same lock.

export class KeyedMutex {
  private tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export interface Changes {
  ctx: AppContext;
  /** Keyed by target repository ID. */
  lock: KeyedMutex;
}

// ---------------------------------------------------------------------------------------------------------------
// Rows

export function getChange(db: DB, id: string): ChangeRow | null {
  return (db.query("SELECT * FROM change_requests WHERE id = ?").get(id) as ChangeRow | null) ?? null;
}

/** The change numbered `rawNumber` in the target repository, or 404. */
export function loadChange(db: DB, repo: RepoRow, rawNumber: string | undefined): ChangeRow {
  const number = Number(rawNumber);
  const row = Number.isSafeInteger(number) && number > 0 ? (db.query("SELECT * FROM change_requests WHERE repo_id = ? AND number = ?").get(repo.id, number) as ChangeRow | null) : null;
  if (!row) throw fail.notFound("Merge request or pull request not found");
  return row;
}

export function addEvent(db: DB, changeId: string, actorId: string | null, kind: ChangeEventKind, data: Record<string, unknown> = {}): string {
  const id = crypto.randomUUID();
  db.query("INSERT INTO change_events (id, change_id, actor_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, changeId, actorId, kind, JSON.stringify(data), stamp());
  return id;
}

/** The kind of the newest event of a change, or null. */
export function lastEventKind(db: DB, changeId: string): ChangeEventKind | null {
  const row = db.query("SELECT kind FROM change_events WHERE change_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(changeId) as { kind: ChangeEventKind } | null;
  return row?.kind ?? null;
}

/** An open change for the same source and target (the target repository's sequence numbers one per pair at a time). */
export function openDuplicate(db: DB, targetId: string, sourceId: string, sourceBranch: string, targetBranch: string, exceptId?: string): ChangeRow | null {
  return (
    (db
      .query("SELECT * FROM change_requests WHERE repo_id = ? AND source_repo_id = ? AND source_branch = ? AND target_branch = ? AND state = 'open' AND id != ?")
      .get(targetId, sourceId, sourceBranch, targetBranch, exceptId ?? "") as ChangeRow | null) ?? null
  );
}

export function duplicateError(existing: ChangeRow) {
  return fail.conflict(`There is already an open ${noun(existing.kind)} for these branches: ${label(existing)}`, { number: existing.number, kind: existing.kind });
}

export function touch(db: DB, changeId: string) {
  db.query("UPDATE change_requests SET updated_at = ? WHERE id = ?").run(stamp(), changeId);
}

/** The merge methods a repository enables (unknown values are ignored). */
export function allowedMethods(repo: RepoRow): MergeMethod[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(repo.merge_methods);
  } catch {
    parsed = [];
  }
  const methods = Array.isArray(parsed) ? (parsed.filter((m) => MERGE_METHODS.includes(m)) as MergeMethod[]) : [];
  return methods.length ? methods : [...MERGE_METHODS];
}

/** The role needed to merge into a branch: the rule's merge role, and never below write (merging writes the branch). */
export function effectiveMergeRole(rule: Pick<ProtectionRow, "merge_role"> | null): RepoRole {
  return rule && roleRank(rule.merge_role) > roleRank("write") ? rule.merge_role : "write";
}

// ---------------------------------------------------------------------------------------------------------------
// Reviews

export interface Verdicts {
  /** Reviewers whose latest decisive review is an approval that counts (write or higher, not the author, not dismissed). */
  approvedBy: string[];
  /** Reviewers whose latest decisive review requests changes. */
  changesRequestedBy: string[];
}

/** Whether a user currently has write or higher on the repository (cached per user for one computation). */
export function canApprove(db: DB, repo: RepoRow, userId: string, cache: Map<string, boolean>): boolean {
  let known = cache.get(userId);
  if (known === undefined) {
    const user = getUser(db, userId);
    known = !!user && atLeast(repoRole(db, { kind: "user", user }, repo), "write");
    cache.set(userId, known);
  }
  return known;
}

/**
 * Each reviewer's latest decisive review (approved or changes requested; plain comments never change it) decides.
 * `reviews` must be in submission order.
 */
export function verdicts(db: DB, repo: RepoRow, authorId: string | null, reviews: ReviewRow[], cache = new Map<string, boolean>()): Verdicts {
  const latest = new Map<string, ReviewRow>();
  for (const review of reviews) {
    if (!review.author_id || review.state === "commented") continue;
    latest.set(review.author_id, review);
  }
  const approvedBy: string[] = [];
  const changesRequestedBy: string[] = [];
  for (const [userId, review] of latest) {
    if (userId === authorId) continue;
    if (review.state === "approved") {
      if (!review.dismissed_at && canApprove(db, repo, userId, cache)) approvedBy.push(userId);
    } else changesRequestedBy.push(userId);
  }
  return { approvedBy, changesRequestedBy };
}

export function reviewsOf(db: DB, changeId: string): ReviewRow[] {
  return db.query("SELECT * FROM change_reviews WHERE change_id = ? ORDER BY created_at, rowid").all(changeId) as ReviewRow[];
}

// ---------------------------------------------------------------------------------------------------------------
// Summaries

/** The repository a change's source branch lives in (the target for merge requests), or null when it was deleted. */
export function sourceRepoRow(db: DB, target: RepoRow, change: ChangeRow): RepoRow | null {
  if (change.kind === "merge_request") return target;
  return change.source_repo_id ? getRepo(db, change.source_repo_id) : null;
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

/** Summaries of changes of one target repository, in the order given. */
export function summarize(db: DB, p: Principal, repo: RepoRow, rows: ChangeRow[]): ChangeRequestSummary[] {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const marks = placeholders(ids.length);
  const authors = userSummaries(db, rows.map((r) => r.author_id));
  const counts = new Map((db.query(`SELECT change_id, count(*) AS n FROM change_comments WHERE change_id IN (${marks}) GROUP BY change_id`).all(...ids) as { change_id: string; n: number }[]).map((r) => [r.change_id, r.n]));
  const reviews = new Map<string, ReviewRow[]>();
  for (const review of db.query(`SELECT * FROM change_reviews WHERE change_id IN (${marks}) ORDER BY created_at, rowid`).all(...ids) as ReviewRow[]) {
    const list = reviews.get(review.change_id) ?? [];
    list.push(review);
    reviews.set(review.change_id, list);
  }
  const roleCache = new Map<string, boolean>();
  const own = toRepoRef(db, repo);
  const sources = new Map<string, ReturnType<typeof toRepoRef> | null>();
  // Statuses reported in this (the target) repository: the head is here as refs/merge-requests|pull/<n>/head.
  const headStatuses = combinedStates(db, repo.id, rows.map((r) => r.head_sha));
  return rows.map((row) => {
    let sourceRepo: ChangeRequestSummary["sourceRepo"] = null;
    if (row.kind === "merge_request") sourceRepo = own;
    else if (row.source_repo_id) {
      if (!sources.has(row.source_repo_id)) {
        const source = getRepo(db, row.source_repo_id);
        sources.set(row.source_repo_id, source && canRead(db, p, source) ? toRepoRef(db, source) : null);
      }
      sourceRepo = sources.get(row.source_repo_id) ?? null;
    }
    return {
      id: row.id,
      number: row.number,
      kind: row.kind,
      title: row.title,
      state: row.state,
      draft: !!row.draft,
      author: row.author_id ? (authors.get(row.author_id) ?? null) : null,
      sourceRepo,
      sourceBranch: row.source_branch,
      targetBranch: row.target_branch,
      commentCount: counts.get(row.id) ?? 0,
      approvals: verdicts(db, repo, row.author_id, reviews.get(row.id) ?? [], roleCache).approvedBy.length,
      headStatus: headStatuses.get(row.head_sha) ?? "none",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      mergedAt: row.merged_at,
      closedAt: row.closed_at,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Cursors: opaque base64url JSON.

export function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function decodeCursor(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {}
  throw fail.invalid("Invalid cursor");
}
