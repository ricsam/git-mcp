/**
 * Commit statuses: CI/CD tools report results on commits (POST …/statuses/:sha, write); everyone who can read the
 * repository reads them for a commit (GET …/commits/:ref/statuses, GET …/commits/:ref/status) and for a list of commits
 * at once (GET …/statuses?shas=). Rows, limits and combined states are in server/statuses-core.ts.
 */
import { z } from "zod";
import { SHA_PATTERN } from "../../shared/refs";
import { COMMIT_STATUS_STATES, statusContextProblem, statusDescriptionProblem, statusTargetUrlProblem } from "../../shared/statuses";
import type { CombinedStatus, CommitStatus, CommitStatusState, CreateCommitStatusRequest, Page } from "../../shared/types";
import { commitOf } from "../git/read";
import { type App, fail, jsonBody, queryParams } from "../http";
import { combinedStatus, combinedStatuses, currentStatusPage, insertStatus, statusHistoryPage, toCommitStatuses } from "../statuses-core";
import { actingUser, auditRepo, cursorParam, decodeCursor, encodeCursor, flagParam, guarded, limitParam, loadRepo, resolveParam } from "./common";

const base = "/api/repos/:owner/:repo";

/** A full commit SHA as callers send it (either case). */
const FULL_SHA = /^[0-9a-fA-F]{40}$/;
/** Commits per GET …/statuses?shas= (a page of a commit or branch list). */
export const MAX_STATUS_BATCH = 100;

const createSchema = z
  .object({
    state: z.enum(COMMIT_STATUS_STATES),
    context: z.string().max(1000),
    description: z.string().max(10_000).nullable().optional(),
    targetUrl: z.string().max(10_000).nullable().optional(),
  })
  .strict() satisfies z.ZodType<CreateCommitStatusRequest>;

interface StatusInput {
  state: CommitStatusState;
  context: string;
  description: string | null;
  targetUrl: string | null;
}

/** The body with texts trimmed and checked (400 with the reason); empty and null descriptions and URLs are none. */
function statusInput(body: z.infer<typeof createSchema>): StatusInput {
  const context = body.context.trim();
  const description = body.description?.trim() || null;
  const targetUrl = body.targetUrl?.trim() || null;
  const problem = statusContextProblem(context) ?? (description === null ? null : statusDescriptionProblem(description)) ?? (targetUrl === null ? null : statusTargetUrlProblem(targetUrl));
  if (problem) throw fail.invalid(problem);
  return { state: body.state, context, description, targetUrl };
}

export function registerStatusRoutes(app: App) {
  // ---- report a status ------------------------------------------------------------------------------------------
  app.post(`${base}/statuses/:sha`, async (c) => {
    const rq = loadRepo(c, "write", true);
    const user = actingUser(rq);
    const raw = c.req.param("sha") ?? "";
    if (!FULL_SHA.test(raw)) throw fail.invalid("The commit must be given as its full 40-character SHA");
    const sha = raw.toLowerCase();
    const input = statusInput(await jsonBody(c, createSchema));
    return guarded(async () => {
      // The SHA must name a commit of this repository itself (not a tree, a blob or a tag pointing at a commit).
      if ((await commitOf(rq.git, sha)) !== sha) throw fail.notFound("Commit not found");
      const { db } = rq.ctx;
      const row = insertStatus(db, { repoId: rq.repo.id, sha, ...input, creatorId: user.id });
      // Never the description or the URL: they are the reporter's free text.
      auditRepo(rq, "repo.status.create", { sha, context: row.context, state: row.state });
      await rq.ctx.events.emit("commit.status", { repoId: rq.repo.id, actorId: user.id, statusId: row.id, sha, context: row.context, state: row.state });
      const status: CommitStatus = toCommitStatuses(db, [row])[0]!;
      return c.json(status, 201);
    });
  });

  // ---- the statuses of a commit ---------------------------------------------------------------------------------
  // Without history: the current status of each context, the most recently updated first; with history=1: every status
  // reported, newest first. Keyset pages; the cursor pins the commit, so a branch moving on does not mix commits.
  app.get(`${base}/commits/:ref/statuses`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ history: flagParam, cursor: cursorParam, limit: limitParam(30, 100) }));
    const cursor = decodeCursor(query.cursor);
    const mode = query.history ? 1 : 0;
    return guarded(async () => {
      let sha: string;
      let before: number | null = null;
      if (cursor) {
        if (typeof cursor.c !== "string" || !SHA_PATTERN.test(cursor.c) || cursor.h !== mode || !Number.isSafeInteger(cursor.s) || (cursor.s as number) < 1) throw fail.invalid("Invalid cursor");
        sha = cursor.c;
        before = cursor.s as number;
      } else {
        sha = (await resolveParam(rq, c.req.param("ref") ?? "")).sha;
      }
      const { db } = rq.ctx;
      const rows = mode ? statusHistoryPage(db, rq.repo.id, sha, before, query.limit + 1) : currentStatusPage(db, rq.repo.id, sha, before, query.limit + 1);
      const items = rows.slice(0, query.limit);
      const page: Page<CommitStatus> = {
        items: toCommitStatuses(db, items),
        nextCursor: rows.length > query.limit ? encodeCursor({ c: sha, h: mode, s: items[items.length - 1]!.seq }) : null,
      };
      return c.json(page);
    });
  });

  // ---- the combined status of a commit --------------------------------------------------------------------------
  app.get(`${base}/commits/:ref/status`, async (c) => {
    const rq = loadRepo(c);
    return guarded(async () => {
      const ref = await resolveParam(rq, c.req.param("ref") ?? "");
      const status: CombinedStatus = combinedStatus(rq.ctx.db, rq.repo.id, ref.sha);
      return c.json(status);
    });
  });

  // ---- the combined statuses of a list of commits (commit and branch lists) -------------------------------------
  // Only the database is asked: SHAs that are no commit of this repository simply have no statuses.
  app.get(`${base}/statuses`, (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ shas: z.string().max(MAX_STATUS_BATCH * 41 + 100) }));
    const shas = query.shas
      .split(",")
      .map((sha) => sha.trim())
      .filter(Boolean);
    if (!shas.length || shas.length > MAX_STATUS_BATCH) throw fail.invalid(`shas must list 1 to ${MAX_STATUS_BATCH} full commit SHAs, separated by commas`);
    const bad = shas.find((sha) => !FULL_SHA.test(sha));
    if (bad !== undefined) throw fail.invalid(`Not a full 40-character commit SHA: ${JSON.stringify(bad.slice(0, 60))}`);
    const statuses: CombinedStatus[] = combinedStatuses(rq.ctx.db, rq.repo.id, shas.map((sha) => sha.toLowerCase()));
    return c.json(statuses);
  });
}
