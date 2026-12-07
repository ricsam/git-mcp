/** Comments (general, replies, inline), reviews and the timeline of a change. */
import { z } from "zod";
import type { ChangeComment, ChangeEvent, ChangeReview, FileDiff, TimelineItem, UserSummary } from "../../shared/types";
import { atLeast } from "../../shared/roles";
import { audit } from "../auth/audit";
import type { DB } from "../db";
import { cleanPath, repoGit, type RepoGit } from "../git/read";
import { type App, fail, jsonBody } from "../http";
import { repoFullName } from "../repos-core";
import { userSummaries } from "../users-core";
import { type ChangeRow, type Changes, type CommentRow, type EventRow, getChange, loadChange, noun, type ReviewRow, stamp, touch } from "./core";
import { loadTarget, type Req } from "./guard";
import { type AnchorState, changeRange, fileDiffFor, hunkExcerpt, locateLine, OutdatedChecker, type Range, type Side } from "./positions";

const MAX_TEXT = 65_536;
const MAX_ANCHORS = 500;

const commentBody = z.string().trim().min(1, "The comment cannot be empty").max(MAX_TEXT, `A comment cannot be longer than ${MAX_TEXT} characters`);
const sha = z.string().regex(/^[0-9a-fA-F]{40}$/, "Expected a full commit SHA");
const side = z.enum(["old", "new"]);
const line = z.number().int().min(1).max(10_000_000);
const pathText = z.string().min(1).max(4096);

const createSchema = z.object({
  body: commentBody,
  inReplyToId: z.string().min(1).max(100).optional(),
  position: z.object({ path: pathText, side, line, commitSha: sha.optional() }).optional(),
});

const patchSchema = z
  .object({ body: commentBody.optional(), resolved: z.boolean().optional() })
  .refine((value) => value.body !== undefined || value.resolved !== undefined, "Provide body, resolved or both");

const reviewSchema = z.object({
  state: z.enum(["approved", "changes_requested", "commented"]),
  body: z.string().max(MAX_TEXT, `A review cannot be longer than ${MAX_TEXT} characters`).optional(),
  comments: z.array(z.object({ body: commentBody, path: pathText, side, line })).max(200).optional(),
  commitSha: sha.optional(),
});

const isInline = (row: CommentRow) => row.path !== null && row.side !== null && row.line !== null && row.commit_sha !== null;

// ---------------------------------------------------------------------------------------------------------------
// DTOs

function toReview(row: ReviewRow, users: Map<string, UserSummary>): ChangeReview {
  return {
    id: row.id,
    author: row.author_id ? (users.get(row.author_id) ?? null) : null,
    state: row.state,
    body: row.body,
    commitSha: row.commit_sha,
    dismissed: !!row.dismissed_at,
    createdAt: row.created_at,
  };
}

function toEvent(row: EventRow, users: Map<string, UserSummary>): ChangeEvent {
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(row.data) as Record<string, unknown>;
  } catch {}
  return { id: row.id, actor: row.actor_id ? (users.get(row.actor_id) ?? null) : null, kind: row.kind, data, createdAt: row.created_at };
}

function toComment(row: CommentRow, users: Map<string, UserSummary>, roots: Map<string, CommentRow>, anchors: Map<string, AnchorState>): ChangeComment {
  const root = row.in_reply_to_id ? (roots.get(row.in_reply_to_id) ?? row) : row;
  const state = anchors.get(row.id);
  return {
    id: row.id,
    author: row.author_id ? (users.get(row.author_id) ?? null) : null,
    body: row.body,
    inReplyToId: row.in_reply_to_id,
    reviewId: row.review_id,
    position: isInline(row)
      ? { path: row.path!, side: row.side!, line: state?.line ?? row.line!, commitSha: row.commit_sha!, outdated: state?.outdated ?? false, diffHunk: row.diff_hunk }
      : null,
    resolved: !!root.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function commentsOf(db: DB, changeId: string): CommentRow[] {
  return db.query("SELECT * FROM change_comments WHERE change_id = ? ORDER BY created_at, rowid").all(changeId) as CommentRow[];
}

/** For every inline root comment: does it still map onto the current diff, and where? */
async function anchorStates(svc: Changes, req: Pick<Req, "repo">, change: ChangeRow, rows: CommentRow[]): Promise<Map<string, AnchorState>> {
  const result = new Map<string, AnchorState>();
  const inline = rows.filter((row) => !row.in_reply_to_id && isInline(row));
  if (!inline.length) return result;
  const range = await changeRange(svc.ctx, req.repo, change);
  const checker = new OutdatedChecker(repoGit(svc.ctx.repos, req.repo.id), range.base, range.head);
  for (const row of inline.slice(0, MAX_ANCHORS)) result.set(row.id, await checker.check({ path: row.path!, side: row.side!, line: row.line!, commitSha: row.commit_sha!, diffHunk: row.diff_hunk }));
  return result;
}

/** Checks an inline position against the diff of the range and captures its hunk excerpt. */
async function resolveAnchor(r: RepoGit, range: Range, input: { path: string; side: Side; line: number }, cache: Map<string, FileDiff | null>): Promise<{ path: string; side: Side; line: number; diffHunk: string }> {
  const path = cleanPath(input.path);
  if (!path) throw fail.invalid(`Invalid path ${JSON.stringify(input.path)}`);
  if (!cache.has(path)) cache.set(path, await fileDiffFor(r, range.base, range.head, path));
  const file = cache.get(path);
  if (!file) throw fail.invalid(`${path} is not part of this change`);
  const spot = locateLine(file, input.side, input.line);
  if (!spot) throw fail.invalid(`Line ${input.line} of ${file.path} (${input.side} side) is not part of the diff, so it cannot be commented on`);
  return { path: file.path, side: input.side, line: input.line, diffHunk: hunkExcerpt(spot.hunk, spot.index) };
}

export function registerConversationRoutes(app: App, svc: Changes) {
  const { ctx } = svc;
  const { db } = ctx;

  // ---- Timeline -----------------------------------------------------------------------------------------------

  app.get("/api/repos/:owner/:repo/changes/:number{[0-9]+}/timeline", async (c) => {
    const req = loadTarget(c);
    const change = loadChange(db, req.repo, c.req.param("number"));
    const comments = commentsOf(db, change.id);
    const reviews = db.query("SELECT * FROM change_reviews WHERE change_id = ? ORDER BY created_at, rowid").all(change.id) as ReviewRow[];
    const events = db.query("SELECT * FROM change_events WHERE change_id = ? ORDER BY created_at, rowid").all(change.id) as EventRow[];
    const users = userSummaries(db, [...comments.map((r) => r.author_id), ...reviews.map((r) => r.author_id), ...events.map((r) => r.actor_id)]);
    const anchors = await anchorStates(svc, req, change, comments);
    const roots = new Map(comments.filter((r) => !r.in_reply_to_id).map((r) => [r.id, r]));
    const repliesOf = new Map<string, CommentRow[]>();
    for (const row of comments) if (row.in_reply_to_id) repliesOf.set(row.in_reply_to_id, [...(repliesOf.get(row.in_reply_to_id) ?? []), row]);
    const dto = (row: CommentRow) => toComment(row, users, roots, anchors);

    const items: TimelineItem[] = [];
    for (const row of comments) {
      if (row.in_reply_to_id || row.review_id) continue;
      items.push({ type: "comment", at: row.created_at, comment: dto(row), replies: (repliesOf.get(row.id) ?? []).map(dto) });
    }
    for (const review of reviews) {
      const own = comments.filter((row) => row.review_id === review.id && !row.in_reply_to_id);
      const thread = own.flatMap((row) => [row, ...(repliesOf.get(row.id) ?? [])]);
      items.push({ type: "review", at: review.created_at, review: toReview(review, users), comments: thread.map(dto) });
    }
    for (const event of events) items.push({ type: "event", at: event.created_at, event: toEvent(event, users) });
    items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    return c.json(items);
  });

  // ---- Inline comments ----------------------------------------------------------------------------------------

  app.get("/api/repos/:owner/:repo/changes/:number{[0-9]+}/comments", async (c) => {
    const req = loadTarget(c);
    const change = loadChange(db, req.repo, c.req.param("number"));
    const path = c.req.query("path") ? cleanPath(c.req.query("path")) : "";
    if (path === null) throw fail.invalid("Invalid path");
    const all = commentsOf(db, change.id);
    const roots = all.filter((row) => !row.in_reply_to_id && isInline(row) && (!path || row.path === path));
    const ids = new Set(roots.map((row) => row.id));
    const replies = all.filter((row) => row.in_reply_to_id && ids.has(row.in_reply_to_id));
    const rows = [...roots, ...replies].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
    const users = userSummaries(db, rows.map((row) => row.author_id));
    const anchors = await anchorStates(svc, req, change, roots);
    return c.json(rows.map((row) => toComment(row, users, new Map(roots.map((r) => [r.id, r])), anchors)));
  });

  app.post("/api/repos/:owner/:repo/changes/:number{[0-9]+}/comments", async (c) => {
    const req = loadTarget(c, { mutation: true });
    const user = req.user!;
    const input = await jsonBody(c, createSchema);
    const initial = loadChange(db, req.repo, c.req.param("number"));
    const created = await svc.lock.run(req.repo.id, async () => {
      const change = getChange(db, initial.id);
      if (!change) throw fail.notFound("Merge request or pull request not found");
      if (input.inReplyToId !== undefined && input.position) throw fail.invalid("A reply belongs to the position of its thread and cannot have a position of its own");
      let replyTo: string | null = null;
      if (input.inReplyToId !== undefined) {
        const parent = db.query("SELECT * FROM change_comments WHERE id = ? AND change_id = ?").get(input.inReplyToId, change.id) as CommentRow | null;
        if (!parent) throw fail.notFound("The comment to reply to was not found");
        replyTo = parent.in_reply_to_id ?? parent.id;
      }
      let anchor: Awaited<ReturnType<typeof resolveAnchor>> | null = null;
      if (input.position) {
        if (input.position.commitSha && input.position.commitSha.toLowerCase() !== change.head_sha)
          throw fail.conflict(`This ${noun(change.kind)} has new commits; reload it to comment on the latest version`, { headSha: change.head_sha });
        anchor = await resolveAnchor(repoGit(ctx.repos, req.repo.id), await changeRange(ctx, req.repo, change), input.position, new Map());
      }
      const id = crypto.randomUUID();
      const at = stamp();
      db.query(
        `INSERT INTO change_comments (id, change_id, author_id, body, in_reply_to_id, path, side, line, commit_sha, diff_hunk, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, change.id, user.id, input.body, replyTo, anchor?.path ?? null, anchor?.side ?? null, anchor?.line ?? null, anchor ? change.head_sha : null, anchor?.diffHunk ?? null, at, at);
      touch(db, change.id);
      return db.query("SELECT * FROM change_comments WHERE id = ?").get(id) as CommentRow;
    });
    const rows = created.in_reply_to_id ? [db.query("SELECT * FROM change_comments WHERE id = ?").get(created.in_reply_to_id) as CommentRow] : [];
    return c.json(toComment(created, userSummaries(db, [created.author_id]), new Map(rows.map((r) => [r.id, r])), new Map()), 201);
  });

  /** A comment of this change by ID, 404 otherwise (the ID of another change's comment is not revealed). */
  function loadComment(change: ChangeRow, id: string): CommentRow {
    const row = db.query("SELECT * FROM change_comments WHERE id = ? AND change_id = ?").get(id, change.id) as CommentRow | null;
    if (!row) throw fail.notFound("Comment not found");
    return row;
  }

  function presentOne(change: ChangeRow, row: CommentRow, req: Req) {
    const root = row.in_reply_to_id ? (db.query("SELECT * FROM change_comments WHERE id = ?").get(row.in_reply_to_id) as CommentRow | null) : null;
    const users = userSummaries(db, [row.author_id]);
    return anchorStates(svc, req, change, root ? [] : [row]).then((anchors) => toComment(row, users, new Map(root ? [[root.id, root]] : []), anchors));
  }

  app.patch("/api/repos/:owner/:repo/changes/:number{[0-9]+}/comments/:id", async (c) => {
    const req = loadTarget(c, { mutation: true });
    const user = req.user!;
    const input = await jsonBody(c, patchSchema);
    const change = loadChange(db, req.repo, c.req.param("number"));
    const row = loadComment(change, c.req.param("id") ?? "");
    const root = row.in_reply_to_id ? loadComment(change, row.in_reply_to_id) : row;
    if (input.body !== undefined && row.author_id !== user.id) throw fail.forbidden("Only the author of a comment can edit it");
    if (input.resolved !== undefined && ![change.author_id, row.author_id, root.author_id].includes(user.id) && !atLeast(req.access.level, "write"))
      throw fail.forbidden("Only the author of the change, the author of the comment, or people with write access can resolve it");
    if (input.body !== undefined && input.body !== row.body) db.query("UPDATE change_comments SET body = ?, updated_at = ? WHERE id = ?").run(input.body, stamp(), row.id);
    if (input.resolved !== undefined && input.resolved !== !!root.resolved_at) {
      if (input.resolved) db.query("UPDATE change_comments SET resolved_at = ?, resolved_by = ? WHERE id = ?").run(stamp(), user.id, root.id);
      else db.query("UPDATE change_comments SET resolved_at = NULL, resolved_by = NULL WHERE id = ?").run(root.id);
    }
    touch(db, change.id);
    return c.json(await presentOne(change, loadComment(change, row.id), req));
  });

  app.delete("/api/repos/:owner/:repo/changes/:number{[0-9]+}/comments/:id", (c) => {
    const req = loadTarget(c, { mutation: true });
    const user = req.user!;
    const change = loadChange(db, req.repo, c.req.param("number"));
    const row = loadComment(change, c.req.param("id") ?? "");
    if (row.author_id !== user.id && !atLeast(req.access.level, "maintain")) throw fail.forbidden("Only the author of a comment and maintainers can delete it");
    // Deleting the first comment of a thread deletes the thread.
    db.transaction(() => {
      db.query("DELETE FROM change_comments WHERE in_reply_to_id = ?").run(row.id);
      db.query("DELETE FROM change_comments WHERE id = ?").run(row.id);
    })();
    if (row.author_id !== user.id) audit(c, "change.comment.delete", { type: "change", id: change.id }, { repo: repoFullName(db, req.repo), number: change.number, commentId: row.id });
    touch(db, change.id);
    return c.body(null, 204);
  });

  // ---- Reviews ------------------------------------------------------------------------------------------------

  app.post("/api/repos/:owner/:repo/changes/:number{[0-9]+}/reviews", async (c) => {
    const req = loadTarget(c, { mutation: true });
    const user = req.user!;
    const input = await jsonBody(c, reviewSchema);
    const initial = loadChange(db, req.repo, c.req.param("number"));
    const review = await svc.lock.run(req.repo.id, async () => {
      const change = getChange(db, initial.id);
      if (!change) throw fail.notFound("Merge request or pull request not found");
      const name = noun(change.kind);
      if (change.state !== "open") throw fail.conflict(`This ${name} is ${change.state}; only open ones can be reviewed`);
      if (input.state !== "commented" && change.author_id === user.id) throw fail.forbidden(`You cannot ${input.state === "approved" ? "approve" : "request changes on"} your own ${name}`);
      if (input.commitSha && input.commitSha.toLowerCase() !== change.head_sha) throw fail.conflict(`This ${name} has new commits since you looked at it; reload it and review again`, { headSha: change.head_sha });
      const body = (input.body ?? "").trim();
      if (input.state === "commented" && !body && !input.comments?.length) throw fail.invalid("A review that only comments needs a text or at least one inline comment");
      const r = repoGit(ctx.repos, req.repo.id);
      const range = await changeRange(ctx, req.repo, change);
      const files = new Map<string, FileDiff | null>();
      const anchors: (Awaited<ReturnType<typeof resolveAnchor>> & { body: string })[] = [];
      for (const comment of input.comments ?? []) anchors.push({ body: comment.body, ...(await resolveAnchor(r, range, comment, files)) });
      const id = crypto.randomUUID();
      db.transaction(() => {
        db.query("INSERT INTO change_reviews (id, change_id, author_id, state, body, commit_sha, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, change.id, user.id, input.state, body, change.head_sha, stamp());
        for (const anchor of anchors) {
          const at = stamp();
          db.query(
            `INSERT INTO change_comments (id, change_id, author_id, body, review_id, path, side, line, commit_sha, diff_hunk, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(crypto.randomUUID(), change.id, user.id, anchor.body, id, anchor.path, anchor.side, anchor.line, change.head_sha, anchor.diffHunk, at, at);
        }
        touch(db, change.id);
      })();
      return db.query("SELECT * FROM change_reviews WHERE id = ?").get(id) as ReviewRow;
    });
    audit(c, "change.review", { type: "change", id: initial.id }, { repo: repoFullName(db, req.repo), number: initial.number, state: review.state });
    return c.json(toReview(review, userSummaries(db, [review.author_id])), 201);
  });
}
