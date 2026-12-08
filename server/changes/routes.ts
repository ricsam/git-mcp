/** Listing, opening, reading and editing merge requests and pull requests; their commits and diff. */
import { z } from "zod";
import { HEADS, MERGE_REQUEST_REFS, PULL_REQUEST_REFS, refNameProblem } from "../../shared/refs";
import type { ChangeKind, ChangeRequest, DiffResult, Page } from "../../shared/types";
import { atLeast } from "../../shared/roles";
import { assertRepoLevel } from "../access";
import { audit } from "../auth/audit";
import type { DB, Migration } from "../db";
import { commitsBetween, cleanPath, diff, mergeBase, repoGit } from "../git/read";
import { fetchFromRepo } from "../git/write";
import { type App, fail, jsonBody } from "../http";
import { findRepo, getRepo, type RepoRow, repoFullName } from "../repos-core";
import { getUser, getUserByHandle } from "../users-core";
import {
  addEvent,
  type ChangeRow,
  type Changes,
  decodeCursor,
  duplicateError,
  encodeCursor,
  getChange,
  lastEventKind,
  loadChange,
  noun,
  openDuplicate,
  sourceRepoRow,
  stamp,
  summarize,
} from "./core";
import { branchTip, countNew, dropRef, forceRef } from "./gitops";
import { loadTarget, type Req } from "./guard";
import { linkPeople, presentChange } from "./present";
import { changeRange, fileDiffFor } from "./positions";
import { refreshChange, refreshHead } from "./sync";

const MAX_TITLE = 255;
const MAX_TEXT = 65_536;
/** Numbers per `GET …/changes?number=` (the changes linked from somewhere, refreshed in one request). */
export const MAX_LIST_NUMBERS = 100;

/** The list's migrations (append-only: they follow the module's first one, see index.ts). */
export const listMigrations: Migration[] = [
  {
    name: "changes:002-list-by-update",
    up(db) {
      db.exec(`
        -- GET …/changes?sort=updated: a repository's changes, the most recently updated first (ties: the highest number
        -- first), read in index order whatever the state and kind filters, so no page sorts the whole repository.
        CREATE INDEX change_requests_updated ON change_requests(repo_id, updated_at, number);
      `);
    },
  },
];

const title = z.string().trim().min(1, "The title cannot be empty").max(MAX_TITLE, `The title cannot be longer than ${MAX_TITLE} characters`);
const text = z.string().max(MAX_TEXT, `Text cannot be longer than ${MAX_TEXT} characters`);

const createSchema = z.object({
  title,
  body: text.optional(),
  sourceRepo: z.string().trim().min(1).max(300).optional(),
  sourceBranch: z.string().min(1).max(300),
  targetBranch: z.string().min(1).max(300).optional(),
  draft: z.boolean().optional(),
});

const patchSchema = z.object({
  title: title.optional(),
  body: text.optional(),
  targetBranch: z.string().min(1).max(300).optional(),
  draft: z.boolean().optional(),
  state: z.enum(["open", "closed"]).optional(),
});

const listSchema = z.object({
  kind: z.enum(["merge_request", "pull_request"]).optional(),
  state: z.enum(["open", "closed", "merged", "all"]).default("open"),
  author: z.string().max(100).optional(),
  q: z.string().max(200).optional(),
  /** Exactly this source branch (of this repository or of a fork). */
  sourceBranch: z
    .string()
    .max(300)
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "sourceBranch cannot contain control characters")
    .optional(),
  /** created: the newest (highest number) first; updated: the most recently updated first, ties by number. */
  sort: z.enum(["created", "updated"]).default("created"),
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/**
 * `number=12,15,40`: only the changes with these numbers. 1 to MAX_LIST_NUMBERS positive numbers separated by commas
 * (the parameter may also be repeated; spaces around a number are ignored, duplicates count once); anything else, an
 * empty list or item included, is a 400. undefined when the parameter is absent.
 */
function parseNumbers(values: string[] | undefined): number[] | undefined {
  if (values === undefined) return undefined;
  const raw = values.join(",");
  // 20 characters a number leave room for 16 digits, a comma and spaces; anything longer is refused before splitting.
  const items = raw.length <= MAX_LIST_NUMBERS * 20 ? raw.split(",").map((item) => item.trim()) : [];
  if (!items.length || items.length > MAX_LIST_NUMBERS || items.includes(""))
    throw fail.invalid(`number must list 1 to ${MAX_LIST_NUMBERS} merge or pull request numbers, separated by commas`);
  const bad = items.find((item) => !/^[0-9]+$/.test(item) || !Number.isSafeInteger(Number(item)) || Number(item) < 1);
  if (bad !== undefined) throw fail.invalid(`Not a merge or pull request number: ${JSON.stringify(bad.slice(0, 40))}`);
  return [...new Set(items.map(Number))];
}

/** "owner/name" (a leading or trailing slash is tolerated). */
function parseFullName(value: string): { owner: string; name: string } | null {
  const parts = value.trim().replace(/^\/+|\/+$/g, "").split("/");
  return parts.length === 2 && parts[0] && parts[1] ? { owner: parts[0], name: parts[1] } : null;
}

/** The root of a repository's fork network: follow fork_of_id upwards. */
function networkRoot(db: DB, repo: RepoRow): string {
  let current = repo;
  for (let depth = 0; current.fork_of_id && depth < 100; depth++) {
    const parent = getRepo(db, current.fork_of_id);
    if (!parent) break;
    current = parent;
  }
  return current.id;
}

/** Brings an open change up to date when its source branch moved without us noticing (a lost event). */
async function repairHead(svc: Changes, change: ChangeRow): Promise<ChangeRow> {
  if (change.state !== "open") return change;
  const { ctx } = svc;
  const target = getRepo(ctx.db, change.repo_id);
  if (!target) return change;
  const source = sourceRepoRow(ctx.db, target, change);
  const tip = source && ctx.repos.exists(source.id) ? await branchTip(repoGit(ctx.repos, source.id), change.source_branch) : null;
  if (tip === change.head_sha) return change;
  if (tip === null && lastEventKind(ctx.db, change.id) === "source_deleted") return change;
  return refreshChange(svc, change, null);
}

export function registerChangeRoutes(app: App, svc: Changes) {
  const { ctx } = svc;
  const { db } = ctx;

  // ---- List ---------------------------------------------------------------------------------------------------

  app.get("/api/repos/:owner/:repo/changes", (c) => {
    const req = loadTarget(c);
    const raw = Object.fromEntries(Object.entries(c.req.query()).filter(([, value]) => value !== ""));
    const parsed = listSchema.safeParse(raw);
    if (!parsed.success) throw fail.invalid(z.prettifyError(parsed.error), parsed.error.issues);
    const q = parsed.data;
    const numbers = parseNumbers(c.req.queries("number"));
    let from = "change_requests c";
    const fromParams: string[] = [];
    const where = ["c.repo_id = ?"];
    const params: (string | number)[] = [req.repo.id];
    if (q.state !== "all") {
      where.push("c.state = ?");
      params.push(q.state);
    }
    if (q.kind) {
      where.push("c.kind = ?");
      params.push(q.kind);
    }
    if (q.author) {
      const author = getUser(db, q.author.toLowerCase()) ?? getUserByHandle(db, q.author);
      where.push("c.author_id = ?");
      params.push(author?.id ?? "");
    }
    if (q.sourceBranch) {
      where.push("c.source_branch = ?");
      params.push(q.sourceBranch);
    }
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, "\\$&")}%`;
      const number = /^[!#]?(\d{1,9})$/.exec(q.q.trim());
      where.push(number ? "(c.title LIKE ? ESCAPE '\\' OR c.body LIKE ? ESCAPE '\\' OR c.number = ?)" : "(c.title LIKE ? ESCAPE '\\' OR c.body LIKE ? ESCAPE '\\')");
      params.push(like, like);
      if (number) params.push(Number(number[1]));
    }
    if (numbers) {
      // At most 100 rows qualify: start from the numbers (CROSS JOIN keeps them the outer loop), so that SQLite looks
      // each up in the unique (repo_id, number) index and sorts the few it finds, whatever the other filters and the
      // sort, instead of walking a whole repository in index order. The numbers are distinct (parseNumbers).
      from = "json_each(?) AS picked CROSS JOIN change_requests c";
      fromParams.push(JSON.stringify(numbers));
      where.push("c.number = picked.value");
    }
    // Keyset pages. A cursor belongs to its sort (400 with the other): created ones are { n }, as before sorts
    // existed; updated ones { s: "updated", u: updated_at, n }.
    let order = "c.number DESC";
    const cursor = decodeCursor(q.cursor);
    if (q.sort === "updated") {
      order = "c.updated_at DESC, c.number DESC";
      if (cursor) {
        if (cursor.s !== "updated" || typeof cursor.u !== "string" || !Number.isSafeInteger(cursor.n)) throw fail.invalid("Invalid cursor");
        where.push("(c.updated_at, c.number) < (?, ?)");
        params.push(cursor.u, cursor.n as number);
      }
    } else if (cursor) {
      if (cursor.s !== undefined || !Number.isSafeInteger(cursor.n)) throw fail.invalid("Invalid cursor");
      where.push("c.number < ?");
      params.push(cursor.n as number);
    }
    const rows = db.query(`SELECT c.* FROM ${from} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`).all(...fromParams, ...params, q.limit + 1) as ChangeRow[];
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const result: Page<ReturnType<typeof summarize>[number]> = {
      items: summarize(db, req.p, req.repo, page),
      nextCursor: rows.length > q.limit && last ? encodeCursor(q.sort === "updated" ? { s: "updated", u: last.updated_at, n: last.number } : { n: last.number }) : null,
    };
    return c.json(result);
  });

  // ---- Open ---------------------------------------------------------------------------------------------------

  app.post("/api/repos/:owner/:repo/changes", async (c) => {
    const req = loadTarget(c, { mutation: true });
    const body = await jsonBody(c, createSchema);
    const created = await svc.lock.run(req.repo.id, () => createChange(req, body));
    audit(c, "change.create", { type: "change", id: created.id }, { repo: repoFullName(db, req.repo), number: created.number, kind: created.kind });
    return c.json(await presentChange(svc, req, created), 201);
  });

  async function createChange(req: Req, body: z.infer<typeof createSchema>): Promise<ChangeRow> {
    const { repo, p } = req;
    const user = req.user!;
    const sourceBranch = body.sourceBranch;
    const targetBranch = body.targetBranch ?? repo.default_branch;
    for (const [what, name] of [["source", sourceBranch], ["target", targetBranch]] as const) {
      const problem = refNameProblem(name);
      if (problem) throw fail.invalid(`Invalid ${what} branch name ${JSON.stringify(name)}: ${problem}`);
    }

    // The kind follows from the source: this repository, or a fork in the same network.
    let source = repo;
    if (body.sourceRepo !== undefined) {
      const name = parseFullName(body.sourceRepo);
      if (!name) throw fail.invalid('sourceRepo must be "<owner>/<name>"');
      const found = findRepo(db, name.owner, name.name);
      try {
        if (!found) throw fail.notFound();
        assertRepoLevel(db, p, found, "read");
      } catch {
        throw fail.notFound("Source repository not found");
      }
      source = found;
    }
    const kind: ChangeKind = source.id === repo.id ? "merge_request" : "pull_request";
    if (kind === "merge_request") {
      if (!atLeast(req.access.level, "write"))
        throw fail.forbidden("Opening a merge request needs the write role on this repository. Fork the repository and open a pull request from your fork instead.");
      if (sourceBranch === targetBranch) throw fail.invalid("The source and target branches are the same");
    } else if (networkRoot(db, source) !== networkRoot(db, repo)) {
      throw fail.invalid("The source repository must be a fork of this repository, or belong to the same fork network");
    }

    const tr = repoGit(ctx.repos, repo.id);
    const targetSha = await branchTip(tr, targetBranch);
    if (!targetSha) throw fail.invalid(`The target branch ${targetBranch} does not exist`);
    const sourceTip = await branchTip(repoGit(ctx.repos, source.id), sourceBranch);
    if (!sourceTip) throw fail.invalid(`The source branch ${sourceBranch} does not exist${kind === "pull_request" ? ` in ${repoFullName(db, source)}` : ""}`);
    const existing = openDuplicate(db, repo.id, source.id, sourceBranch, targetBranch);
    if (existing) throw duplicateError(existing);

    // The head ref comes first (its name needs the number), the row second: a failure leaves nothing behind.
    const number = (db.query("SELECT next_change_number AS n FROM repositories WHERE id = ?").get(repo.id) as { n: number }).n;
    const ref = `${kind === "merge_request" ? MERGE_REQUEST_REFS : PULL_REQUEST_REFS}${number}/head`;
    let head: string | null = sourceTip;
    if (kind === "merge_request") await forceRef(tr, ref, sourceTip);
    else head = await fetchFromRepo(tr, ctx.repos.path(source.id), HEADS + sourceBranch, ref);
    try {
      if (!head) throw fail.conflict("The source branch could not be read; try again");
      if ((await countNew(tr, targetSha, head)) === 0) throw fail.invalid(`There is nothing to merge: ${targetBranch} already contains every commit of ${sourceBranch}`);
      const base = await mergeBase(tr, targetSha, head);
      if (!base) throw fail.invalid("The branches have no common history");
      const id = crypto.randomUUID();
      const at = stamp();
      db.transaction(() => {
        const duplicate = openDuplicate(db, repo.id, source.id, sourceBranch, targetBranch);
        if (duplicate) throw duplicateError(duplicate);
        const next = (db.query("SELECT next_change_number AS n FROM repositories WHERE id = ?").get(repo.id) as { n: number }).n;
        if (next !== number) throw fail.conflict("Another merge or pull request was opened at the same time; try again");
        db.query("UPDATE repositories SET next_change_number = next_change_number + 1 WHERE id = ?").run(repo.id);
        db.query(
          `INSERT INTO change_requests (id, repo_id, number, kind, title, body, author_id, source_repo_id, source_branch, target_branch, head_sha, base_sha, state, draft, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        ).run(id, repo.id, number, kind, body.title, body.body ?? "", user.id, source.id, sourceBranch, targetBranch, head, base, body.draft ? 1 : 0, at, at);
      }).immediate();
      return getChange(db, id)!;
    } catch (error) {
      await dropRef(tr, ref);
      throw error;
    }
  }

  // ---- Read ---------------------------------------------------------------------------------------------------

  app.get("/api/repos/:owner/:repo/changes/:number{[0-9]+}", async (c) => {
    const req = loadTarget(c);
    const change = await repairHead(svc, loadChange(db, req.repo, c.req.param("number")));
    return c.json(await presentChange(svc, req, change));
  });

  app.get("/api/repos/:owner/:repo/changes/:number{[0-9]+}/commits", async (c) => {
    const req = loadTarget(c);
    const change = loadChange(db, req.repo, c.req.param("number"));
    const range = await changeRange(ctx, req.repo, change);
    const { commits } = await commitsBetween(repoGit(ctx.repos, req.repo.id), range.exclude, range.head, 500);
    return c.json(linkPeople(db, commits));
  });

  app.get("/api/repos/:owner/:repo/changes/:number{[0-9]+}/diff", async (c) => {
    const req = loadTarget(c);
    const change = loadChange(db, req.repo, c.req.param("number"));
    const path = cleanPath(c.req.query("path"));
    if (path === null) throw fail.invalid("Invalid path");
    const ignoreWhitespace = c.req.query("w") === "1";
    const range = await changeRange(ctx, req.repo, change);
    const r = repoGit(ctx.repos, req.repo.id);
    if (!path) return c.json(await diff(r, range.base, range.head, { ignoreWhitespace }));
    const file = await fileDiffFor(r, range.base, range.head, path, { ignoreWhitespace });
    if (!file) throw fail.notFound(`${path} is not part of this change`);
    const result: DiffResult = { files: [file], stats: { files: 1, additions: file.additions, deletions: file.deletions }, truncated: false };
    return c.json(result);
  });

  // ---- Edit, close, reopen ------------------------------------------------------------------------------------

  app.patch("/api/repos/:owner/:repo/changes/:number{[0-9]+}", async (c) => {
    const req = loadTarget(c, { mutation: true });
    const user = req.user!;
    const body = await jsonBody(c, patchSchema);
    const level = req.access.level;
    const initial = loadChange(db, req.repo, c.req.param("number"));
    const isAuthor = initial.author_id === user.id;
    const editing = body.title !== undefined || body.body !== undefined || body.targetBranch !== undefined || body.draft !== undefined;
    if (editing && !isAuthor && !atLeast(level, "maintain")) throw fail.forbidden("Only the author and maintainers can edit this " + noun(initial.kind));
    if (body.state !== undefined && !isAuthor && !atLeast(level, "write")) throw fail.forbidden(`Only the author and people with write access can close or reopen this ${noun(initial.kind)}`);

    const updated = await svc.lock.run(req.repo.id, async () => {
      let change = getChange(db, initial.id);
      if (!change) throw fail.notFound("Merge request or pull request not found");
      const name = noun(change.kind);
      if (change.state === "merged" && (body.state !== undefined || body.targetBranch !== undefined || body.draft !== undefined)) throw fail.conflict(`This ${name} was merged; only its title and description can change`);
      if (change.state === "closed" && (body.targetBranch !== undefined || body.draft !== undefined)) throw fail.conflict(`This ${name} is closed; reopen it to change its target branch or draft state`);
      const tr = repoGit(ctx.repos, req.repo.id);

      // Every write moves updated_at with it, so that whatever this request leaves behind (also when a later step is
      // refused) is newer than before: listing with sort=updated relies on it.
      if (body.title !== undefined && body.title !== change.title) {
        db.query("UPDATE change_requests SET title = ?, updated_at = ? WHERE id = ?").run(body.title, stamp(), change.id);
        addEvent(db, change.id, user.id, "title_changed", { from: change.title, to: body.title });
      }
      if (body.body !== undefined && body.body !== change.body) db.query("UPDATE change_requests SET body = ?, updated_at = ? WHERE id = ?").run(body.body, stamp(), change.id);

      if (body.targetBranch !== undefined && body.targetBranch !== change.target_branch) {
        const problem = refNameProblem(body.targetBranch);
        if (problem) throw fail.invalid(`Invalid target branch name ${JSON.stringify(body.targetBranch)}: ${problem}`);
        if (change.kind === "merge_request" && body.targetBranch === change.source_branch) throw fail.invalid("The source and target branches are the same");
        const tip = await branchTip(tr, body.targetBranch);
        if (!tip) throw fail.invalid(`The target branch ${body.targetBranch} does not exist`);
        const duplicate = change.source_repo_id ? openDuplicate(db, change.repo_id, change.source_repo_id, change.source_branch, body.targetBranch, change.id) : null;
        if (duplicate) throw duplicateError(duplicate);
        const base = await mergeBase(tr, tip, change.head_sha);
        if (!base) throw fail.invalid("The branches have no common history");
        db.query("UPDATE change_requests SET target_branch = ?, base_sha = ?, updated_at = ? WHERE id = ?").run(body.targetBranch, base, stamp(), change.id);
        addEvent(db, change.id, user.id, "target_changed", { from: change.target_branch, to: body.targetBranch });
      }

      if (body.draft !== undefined && body.draft !== !!change.draft) {
        db.query("UPDATE change_requests SET draft = ?, updated_at = ? WHERE id = ?").run(body.draft ? 1 : 0, stamp(), change.id);
        addEvent(db, change.id, user.id, body.draft ? "draft" : "ready");
      }

      if (body.state !== undefined && body.state !== change.state) {
        if (body.state === "closed") {
          const at = stamp();
          db.query("UPDATE change_requests SET state = 'closed', closed_by = ?, closed_at = ?, updated_at = ? WHERE id = ?").run(user.id, at, at, change.id);
          addEvent(db, change.id, user.id, "closed");
        } else {
          const duplicate = change.source_repo_id ? openDuplicate(db, change.repo_id, change.source_repo_id, change.source_branch, getChange(db, change.id)!.target_branch, change.id) : null;
          if (duplicate) throw duplicateError(duplicate);
          db.query("UPDATE change_requests SET state = 'open', closed_by = NULL, closed_at = NULL, updated_at = ? WHERE id = ?").run(stamp(), change.id);
          addEvent(db, change.id, user.id, "reopened");
          // The source branch may have moved while the change was closed.
          await refreshHead(svc, getChange(db, change.id)!, user.id);
        }
      }
      db.query("UPDATE change_requests SET updated_at = ? WHERE id = ?").run(stamp(), change.id);
      change = getChange(db, change.id)!;
      return change;
    });
    if (body.state !== undefined && body.state !== initial.state) audit(c, body.state === "closed" ? "change.close" : "change.reopen", { type: "change", id: updated.id }, { repo: repoFullName(db, req.repo), number: updated.number });
    return c.json((await presentChange(svc, req, updated)) satisfies ChangeRequest);
  });
}
