/**
 * Push synchronization: keeps open changes in step with git.
 *  - the source branch moved: new head (and head ref), a `pushed` event, stale approvals dismissed when the target
 *    branch's protection says so; the source branch was deleted: a `source_deleted` event;
 *  - the target branch moved: when the head is now reachable from it, the change counts as merged (by the pusher);
 *  - a fork was deleted: its open pull requests are marked as having lost their source.
 * Everything runs under the target repository's lock. Handlers are idempotent: running one twice changes nothing.
 */
import { branchOf, HEADS, ZERO_SHA } from "../../shared/refs";
import type { PushEvent, RepoEvent } from "../events";
import { isAncestor, mergeBase, repoGit } from "../git/read";
import { fetchFromRepo } from "../git/write";
import { getRepo } from "../repos-core";
import { protectionFor } from "../protections-core";
import { addEvent, type ChangeRow, type Changes, getChange, headRefOf, lastEventKind, sourceRepoRow, stamp } from "./core";
import { branchTip, countNew, forceRef, headRefStates } from "./gitops";

/** Marks a change whose source branch (or fork) is gone, once per deletion. */
function markSourceDeleted(svc: Changes, change: ChangeRow, actorId: string | null) {
  const { db } = svc.ctx;
  if (lastEventKind(db, change.id) === "source_deleted") return;
  addEvent(db, change.id, actorId, "source_deleted", { branch: change.source_branch });
  db.query("UPDATE change_requests SET updated_at = ? WHERE id = ?").run(stamp(), change.id);
}

/**
 * Brings an open change up to date with its source branch (the caller holds the target repository's lock).
 * Returns the change as it is afterwards.
 */
export async function refreshHead(svc: Changes, change: ChangeRow, actorId: string | null): Promise<ChangeRow> {
  const { ctx } = svc;
  const { db } = ctx;
  const target = getRepo(db, change.repo_id);
  if (!target || !ctx.repos.exists(target.id)) return change;
  const tr = repoGit(ctx.repos, target.id);
  const source = sourceRepoRow(db, target, change);
  const sourceTip = source && ctx.repos.exists(source.id) ? await branchTip(repoGit(ctx.repos, source.id), change.source_branch) : null;
  if (!source || !sourceTip) {
    markSourceDeleted(svc, change, actorId);
    return getChange(db, change.id) ?? change;
  }
  const ref = headRefOf(change);
  let sha: string | null = sourceTip;
  if (change.kind === "pull_request") sha = await fetchFromRepo(tr, ctx.repos.path(source.id), HEADS + change.source_branch, ref);
  if (!sha) return change; // the fetch failed although the branch exists: try again on the next push
  if (sha === change.head_sha) return change;
  if (change.kind === "merge_request") await forceRef(tr, ref, sha);

  const before = change.head_sha;
  let forced = true;
  let commits = 0;
  try {
    forced = !(await isAncestor(tr, before, sha));
    commits = await countNew(tr, before, sha);
  } catch {
    // the previous head is gone from the repository: nothing to compare with
  }
  const targetSha = await branchTip(tr, change.target_branch);
  const base = targetSha ? ((await mergeBase(tr, targetSha, sha)) ?? change.base_sha) : change.base_sha;
  const dismiss = !!protectionFor(db, target.id, change.target_branch)?.dismiss_stale_approvals;
  db.transaction(() => {
    db.query("UPDATE change_requests SET head_sha = ?, base_sha = ?, updated_at = ? WHERE id = ?").run(sha, base, stamp(), change.id);
    addEvent(db, change.id, actorId, "pushed", { before, after: sha, commits, forced });
    if (dismiss) {
      const stale = db.query("SELECT id FROM change_reviews WHERE change_id = ? AND state = 'approved' AND dismissed_at IS NULL AND commit_sha != ?").all(change.id, sha) as { id: string }[];
      for (const review of stale) {
        db.query("UPDATE change_reviews SET dismissed_at = ? WHERE id = ?").run(stamp(), review.id);
        addEvent(db, change.id, actorId, "review_dismissed", { reviewId: review.id });
      }
    }
  })();
  return getChange(db, change.id) ?? change;
}

/** refreshHead under the lock, for callers that do not hold it (reads that repair a stale head). */
export function refreshChange(svc: Changes, change: ChangeRow, actorId: string | null): Promise<ChangeRow> {
  return svc.lock.run(change.repo_id, async () => {
    const fresh = getChange(svc.ctx.db, change.id);
    if (!fresh) return change;
    return fresh.state === "open" ? refreshHead(svc, fresh, actorId) : fresh;
  });
}

/** Marks an open change as merged by someone who landed its head on the target branch by other means. */
function markMergedByPush(svc: Changes, change: ChangeRow, actorId: string | null, targetTip: string) {
  const { db } = svc.ctx;
  db.transaction(() => {
    const result = db
      .query("UPDATE change_requests SET state = 'merged', merge_commit_sha = ?, merged_by = ?, merged_at = ?, updated_at = ? WHERE id = ? AND state = 'open'")
      .run(targetTip, actorId, stamp(), stamp(), change.id);
    if (result.changes) addEvent(db, change.id, actorId, "merged", { method: null, mergeCommitSha: targetTip });
  })();
}

async function syncSource(svc: Changes, repoId: string, branch: string, actorId: string | null) {
  const { db } = svc.ctx;
  const changes = db.query("SELECT * FROM change_requests WHERE source_repo_id = ? AND source_branch = ? AND state = 'open'").all(repoId, branch) as ChangeRow[];
  for (const change of changes) {
    try {
      await refreshChange(svc, change, actorId);
    } catch (error) {
      console.error(`Could not synchronize change ${change.id} with its source branch`, error);
    }
  }
}

async function syncTarget(svc: Changes, repoId: string, branch: string, actorId: string | null) {
  const { ctx } = svc;
  const { db } = ctx;
  const changes = db.query("SELECT id FROM change_requests WHERE repo_id = ? AND target_branch = ? AND state = 'open'").all(repoId, branch) as { id: string }[];
  if (!changes.length) return;
  await svc.lock.run(repoId, async () => {
    const tr = repoGit(ctx.repos, repoId);
    const tip = await branchTip(tr, branch);
    if (!tip) return; // the target branch was deleted: the changes stay open and report it
    const heads = await headRefStates(tr, tip);
    for (const { id } of changes) {
      try {
        const change = getChange(db, id);
        if (!change || change.state !== "open" || change.target_branch !== branch) continue;
        // The head ref tells at once (it is the head, unless something tampered with it); otherwise ask git about this one.
        const known = heads.get(headRefOf(change));
        const reachable = known && known.sha === change.head_sha ? known.merged : await isAncestor(tr, change.head_sha, tip);
        if (reachable) markMergedByPush(svc, change, actorId, tip);
      } catch (error) {
        console.error(`Could not synchronize change ${id} with its target branch`, error);
      }
    }
  });
}

export async function handlePush(svc: Changes, event: PushEvent) {
  const updates = event.updates.map((u) => ({ ...u, branch: branchOf(u.ref) })).filter((u): u is typeof u & { branch: string } => u.branch !== null);
  for (const update of updates) await syncSource(svc, event.repoId, update.branch, event.actorId);
  for (const update of updates) if (update.newSha !== ZERO_SHA) await syncTarget(svc, event.repoId, update.branch, event.actorId);
}

/** A repository is about to be deleted: open pull requests from it lose their source (their head ref stays). */
export async function handleRepoDeleting(svc: Changes, event: RepoEvent) {
  const { db } = svc.ctx;
  const changes = db.query("SELECT * FROM change_requests WHERE source_repo_id = ? AND repo_id != ? AND state = 'open'").all(event.repoId, event.repoId) as ChangeRow[];
  for (const change of changes) await svc.lock.run(change.repo_id, async () => markSourceDeleted(svc, change, event.actorId));
}

export function registerSync(svc: Changes) {
  svc.ctx.events.on("push", (event) => handlePush(svc, event));
  svc.ctx.events.on("repo.deleting", (event) => handleRepoDeleting(svc, event));
}
