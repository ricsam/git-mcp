/**
 * Namespaces and repository listings. Every listing filters with readableReposSql (server/access.ts): a repository the
 * caller cannot read is never listed, counted or hinted at. Pages are keyset-paginated, so they stay stable while
 * repositories are created or pushed to; cursors are opaque to clients.
 */
import { z } from "zod";
import type { NamespaceDetail, Page, RepoSummary, Visibility } from "../../shared/types";
import { canCreateIn, memberReposSql, type Principal, principal, readableReposSql } from "../access";
import { getGroup, toGroup } from "../groups-core";
import { type App, type AppC, type AppContext, fail, requireScope, requireUser } from "../http";
import { getNamespaceByPath, type NamespaceRow, namespaceOfUser, toNamespaceSummary } from "../namespaces-core";
import { type RepoRow, toRepoSummaries } from "../repos-core";
import { getUser, toUserSummary } from "../users-core";
import { limitParam, readQuery, visibilityField } from "./util";

export type RepoSort = "updated" | "name" | "created" | "pushed";

export interface RepoListQuery {
  /** Only repositories of this namespace. */
  namespaceId?: string;
  /** Only direct forks of this repository. */
  forkOfId?: string;
  /** Only repositories where the caller has a role (owner, group member, collaborator, group share). */
  member?: boolean;
  /** Matches the name, the full name ("owner/name") and the description, ignoring case. */
  q?: string;
  visibility?: Visibility;
  sort: RepoSort;
  cursor?: string;
  limit: number;
}

/** The sort key (an SQL expression over `r` and `ns`) and direction of each sort; ties are broken by repository ID. */
const SORTS: Record<RepoSort, { key: string; dir: "ASC" | "DESC"; value(row: RepoRow & { ns_path: string }): string }> = {
  updated: { key: "r.updated_at", dir: "DESC", value: (row) => row.updated_at },
  created: { key: "r.created_at", dir: "DESC", value: (row) => row.created_at },
  // Repositories never pushed to sort last ('' is smaller than every timestamp).
  pushed: { key: "coalesce(r.pushed_at, '')", dir: "DESC", value: (row) => row.pushed_at ?? "" },
  name: { key: "(ns.path || '/' || r.name_key)", dir: "ASC", value: (row) => `${row.ns_path}/${row.name_key}` },
};

interface Cursor {
  s: RepoSort;
  k: string;
  i: string;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(raw: string, sort: RepoSort): Cursor {
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Cursor> | null;
    if (value && value.s === sort && typeof value.k === "string" && typeof value.i === "string") return { s: sort, k: value.k, i: value.i };
  } catch {
    /* fall through */
  }
  throw fail.invalid("Invalid cursor");
}

/** Escapes LIKE wildcards so that a search for "100%" or "a_b" matches literally. */
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

/** One page of the repositories the principal can read, matching the query. */
export function listRepos(ctx: AppContext, p: Principal, query: RepoListQuery): Page<RepoSummary> {
  const { db } = ctx;
  const readable = readableReposSql(db, p, "r");
  const where: string[] = [readable.sql];
  const params: (string | number)[] = [...readable.params];
  if (query.namespaceId) {
    where.push("r.namespace_id = ?");
    params.push(query.namespaceId);
  }
  if (query.forkOfId) {
    where.push("r.fork_of_id = ?");
    params.push(query.forkOfId);
  }
  if (query.member) {
    const member = memberReposSql(p, "r");
    where.push(member.sql);
    params.push(...member.params);
  }
  if (query.visibility) {
    where.push("r.visibility = ?");
    params.push(query.visibility);
  }
  if (query.q) {
    const like = likePattern(query.q);
    where.push(`(r.name LIKE ? ESCAPE '\\' OR r.description LIKE ? ESCAPE '\\' OR (ns.path || '/' || r.name) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }
  const sort = SORTS[query.sort];
  if (query.cursor) {
    const cursor = decodeCursor(query.cursor, query.sort);
    const op = sort.dir === "ASC" ? ">" : "<";
    where.push(`(${sort.key} ${op} ? OR (${sort.key} = ? AND r.id ${op} ?))`);
    params.push(cursor.k, cursor.k, cursor.i);
  }
  const rows = db
    .query(
      `SELECT r.*, ns.path AS ns_path FROM repositories r JOIN namespaces ns ON ns.id = r.namespace_id
       WHERE ${where.join(" AND ")} ORDER BY ${sort.key} ${sort.dir}, r.id ${sort.dir} LIMIT ?`,
    )
    .all(...params, query.limit + 1) as (RepoRow & { ns_path: string })[];
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: toRepoSummaries(db, p, page),
    nextCursor: rows.length > query.limit && last ? encodeCursor({ s: query.sort, k: sort.value(last), i: last.id }) : null,
  };
}

const listFields = {
  q: z.string().max(200).optional(),
  visibility: visibilityField.optional(),
  sort: z.enum(["updated", "name", "created", "pushed"]).default("updated"),
  cursor: z.string().max(1000).optional(),
  limit: limitParam,
};

const repoListSchema = z.object({ ...listFields, scope: z.enum(["explore", "mine", "member"]).default("explore") });
const namespaceListSchema = z.object(listFields);

/**
 * A namespace by path (any case). Users who were provisioned but have not signed in yet (status `invited`) are only
 * known to signed-in callers, like in the people directory; everything else is public, as it is the first segment of
 * repository URLs.
 */
function visibleNamespace(c: AppC, ctx: AppContext, path: string): NamespaceRow {
  const ns = getNamespaceByPath(ctx.db, path);
  if (!ns) throw fail.notFound("Namespace not found");
  if (ns.kind === "user" && c.get("actor")?.kind !== "user") {
    const user = getUser(ctx.db, ns.user_id!);
    if (!user || user.status === "invited") throw fail.notFound("Namespace not found");
  }
  return ns;
}

export function registerListingRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.get("/api/namespaces/:path", (c) => {
    requireScope(c, "read");
    const ns = visibleNamespace(c, ctx, c.req.param("path"));
    const p = principal(c);
    const user = ns.kind === "user" ? getUser(db, ns.user_id!) : null;
    const group = ns.kind === "group" ? getGroup(db, ns.group_id!) : null;
    const detail: NamespaceDetail = {
      namespace: toNamespaceSummary(db, ns),
      user: user ? toUserSummary(user) : null,
      group: group ? toGroup(db, p, group) : null,
      canCreateRepos: canCreateIn(db, p, ns),
    };
    return c.json(detail);
  });

  app.get("/api/namespaces/:path/repos", (c) => {
    requireScope(c, "read");
    const ns = visibleNamespace(c, ctx, c.req.param("path"));
    const query = readQuery(c, namespaceListSchema);
    return c.json(listRepos(ctx, principal(c), { ...query, namespaceId: ns.id }));
  });

  app.get("/api/repos", (c) => {
    requireScope(c, "read");
    const { scope, ...query } = readQuery(c, repoListSchema);
    const p = principal(c);
    if (scope === "explore") return c.json(listRepos(ctx, p, query));
    // "mine" and "member" are about the caller: anonymous callers are asked to sign in.
    const current = requireUser(c, "read");
    if (scope === "mine") return c.json(listRepos(ctx, p, { ...query, namespaceId: namespaceOfUser(db, current.user.id).id }));
    return c.json(listRepos(ctx, p, { ...query, member: true }));
  });
}
