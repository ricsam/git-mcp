/**
 * Commit statuses: the results that CI/CD tools report on commits (POST /api/repos/:owner/:repo/statuses/:sha). Rows,
 * current and combined states, limits and DTOs, shared by the browse routes (the API), the changes module (the head
 * status of merge and pull requests, required status checks) and the repos module.
 *
 * One row per report. The newest row (highest `seq`) of a (repository, commit, context) is that context's current
 * status; the older rows are its history. Rows belong to their repository and are deleted with it.
 */
import type { CombinedStatus, CombinedStatusState, CommitStatus, CommitStatusState } from "../shared/types";
import { combineStatusStates, MAX_CONTEXTS_PER_COMMIT, MAX_STATUSES_PER_COMMIT } from "../shared/statuses";
import { type DB, now } from "./db";
import { fail } from "./http";
import { userSummaries } from "./users-core";

export interface StatusRow {
  /** Order of the reports: the newest row of a context is its current status. */
  seq: number;
  id: string;
  repo_id: string;
  /** Full commit SHA, lowercase. */
  sha: string;
  context: string;
  state: CommitStatusState;
  description: string | null;
  target_url: string | null;
  creator_id: string | null;
  created_at: string;
}

const COLUMNS = "id, repo_id, sha, context, state, description, target_url, creator_id, created_at";
const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");
/** SHAs per query (SQLite allows 32766 variables; lists here are far shorter). */
const CHUNK = 500;

type LatestRow = Omit<StatusRow, "seq"> & { latest: number };
const fromLatest = ({ latest, ...row }: LatestRow): StatusRow => ({ ...row, seq: latest });

/**
 * The current status of every context that reported on these commits: sha -> rows, the most recently updated first.
 * Commits without statuses are missing from the map.
 */
export function currentStatuses(db: DB, repoId: string, shas: readonly string[]): Map<string, StatusRow[]> {
  const result = new Map<string, StatusRow[]>();
  const unique = [...new Set(shas)];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    // With a single max() SQLite takes the other columns of each group from the row that holds the maximum: the newest
    // report of each context.
    const rows = db
      .query(`SELECT max(seq) AS latest, ${COLUMNS} FROM commit_statuses WHERE repo_id = ? AND sha IN (${marks(chunk.length)}) GROUP BY sha, context ORDER BY latest DESC`)
      .all(repoId, ...chunk) as LatestRow[];
    for (const row of rows) {
      const list = result.get(row.sha) ?? [];
      list.push(fromLatest(row));
      result.set(row.sha, list);
    }
  }
  return result;
}

/** One page of a commit's current statuses (one per context, the most recently updated first), after `before` (a seq). */
export function currentStatusPage(db: DB, repoId: string, sha: string, before: number | null, limit: number): StatusRow[] {
  const rows = db
    .query(`SELECT max(seq) AS latest, ${COLUMNS} FROM commit_statuses WHERE repo_id = ? AND sha = ? GROUP BY context HAVING max(seq) < ? ORDER BY latest DESC LIMIT ?`)
    .all(repoId, sha, before ?? Number.MAX_SAFE_INTEGER, limit) as LatestRow[];
  return rows.map(fromLatest);
}

/** One page of every status reported on a commit, newest first, after `before` (a seq). */
export function statusHistoryPage(db: DB, repoId: string, sha: string, before: number | null, limit: number): StatusRow[] {
  return db.query(`SELECT seq, ${COLUMNS} FROM commit_statuses WHERE repo_id = ? AND sha = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(repoId, sha, before ?? Number.MAX_SAFE_INTEGER, limit) as StatusRow[];
}

/** The combined state of each commit (commits nothing reported on are "none"). Cheaper than the full statuses. */
export function combinedStates(db: DB, repoId: string, shas: readonly string[]): Map<string, CombinedStatusState> {
  const states = new Map<string, CommitStatusState[]>();
  const unique = [...new Set(shas)];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const rows = db
      .query(`SELECT max(seq) AS latest, sha, state FROM commit_statuses WHERE repo_id = ? AND sha IN (${marks(chunk.length)}) GROUP BY sha, context`)
      .all(repoId, ...chunk) as { latest: number; sha: string; state: CommitStatusState }[];
    for (const row of rows) states.set(row.sha, [...(states.get(row.sha) ?? []), row.state]);
  }
  return new Map(unique.map((sha) => [sha, combineStatusStates(states.get(sha) ?? [])]));
}

/** The current state of each context that reported on a commit (context -> state). */
export function currentStates(db: DB, repoId: string, sha: string): Map<string, CommitStatusState> {
  return new Map((currentStatuses(db, repoId, [sha]).get(sha) ?? []).map((row) => [row.context, row.state]));
}

export function toCommitStatuses(db: DB, rows: StatusRow[]): CommitStatus[] {
  const creators = userSummaries(db, rows.map((row) => row.creator_id));
  return rows.map((row) => ({
    id: row.id,
    sha: row.sha,
    context: row.context,
    state: row.state,
    description: row.description,
    targetUrl: row.target_url,
    creator: row.creator_id ? (creators.get(row.creator_id) ?? null) : null,
    createdAt: row.created_at,
  }));
}

/** The combined status of each commit, in the order given (duplicates once). */
export function combinedStatuses(db: DB, repoId: string, shas: readonly string[]): CombinedStatus[] {
  const unique = [...new Set(shas)];
  const current = currentStatuses(db, repoId, unique);
  const all = toCommitStatuses(db, unique.flatMap((sha) => current.get(sha) ?? []));
  const bySha = new Map<string, CommitStatus[]>();
  for (const status of all) bySha.set(status.sha, [...(bySha.get(status.sha) ?? []), status]);
  return unique.map((sha) => {
    const statuses = bySha.get(sha) ?? [];
    return { sha, state: combineStatusStates(statuses.map((status) => status.state)), totalCount: statuses.length, statuses };
  });
}

export function combinedStatus(db: DB, repoId: string, sha: string): CombinedStatus {
  return combinedStatuses(db, repoId, [sha])[0]!;
}

export interface NewStatus {
  repoId: string;
  /** Full commit SHA, lowercase; the caller checked that the commit exists. */
  sha: string;
  context: string;
  state: CommitStatusState;
  description: string | null;
  targetUrl: string | null;
  creatorId: string | null;
}

/**
 * Records a status (validated by the caller). A commit collects at most MAX_STATUSES_PER_COMMIT statuses and
 * MAX_CONTEXTS_PER_COMMIT contexts per repository: beyond that 409 conflict, and nothing is recorded.
 */
export function insertStatus(db: DB, input: NewStatus): StatusRow {
  return db.transaction(() => {
    const counts = db
      .query("SELECT count(*) AS total, count(DISTINCT context) AS contexts, coalesce(max(context = ?), 0) AS known FROM commit_statuses WHERE repo_id = ? AND sha = ?")
      .get(input.context, input.repoId, input.sha) as { total: number; contexts: number; known: number };
    if (counts.total >= MAX_STATUSES_PER_COMMIT)
      throw fail.conflict(`This commit has ${MAX_STATUSES_PER_COMMIT} statuses already, the most one commit can collect`, { reason: "too_many_statuses", limit: MAX_STATUSES_PER_COMMIT });
    if (!counts.known && counts.contexts >= MAX_CONTEXTS_PER_COMMIT)
      throw fail.conflict(`${MAX_CONTEXTS_PER_COMMIT} contexts have reported on this commit already, the most one commit can have; report under one of them`, {
        reason: "too_many_contexts",
        limit: MAX_CONTEXTS_PER_COMMIT,
      });
    return db
      .query(`INSERT INTO commit_statuses (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq, ${COLUMNS}`)
      .get(crypto.randomUUID(), input.repoId, input.sha, input.context, input.state, input.description, input.targetUrl, input.creatorId, now()) as StatusRow;
  }).immediate();
}
