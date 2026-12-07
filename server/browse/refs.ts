/**
 * Branches, tags and the web URL resolver: GET/POST/DELETE /api/repos/:owner/:repo/{branches,tags} and
 * GET /api/repos/:owner/:repo/resolve.
 */
import { z } from "zod";
import { branchRef, HEADS, refNameProblem, SHORT_SHA_PATTERN, TAGS, tagRef, ZERO_SHA } from "../../shared/refs";
import type { Branch, CreateBranchRequest, CreateTagRequest, PathResolution, ResolvedRef, Tag } from "../../shared/types";
import { fail, jsonBody, type App, type AppContext, queryParams } from "../http";
import { aheadBehind, cleanPath, commitOf, entryAt, getCommits, readTagAnnotation, type RepoGit } from "../git/read";
import { RefUpdateConflict, updateRef } from "../git/write";
import { listProtections, protectionFor, refUpdateProblem } from "../protections-core";
import {
  actingUser,
  attachPersonUsers,
  auditRepo,
  attachUsers,
  callerIdentity,
  cursorOffset,
  cursorParam,
  decodeCursor,
  emitPush,
  flagParam,
  guarded,
  limitParam,
  loadRepo,
  mapLimit,
  optionalText,
  pageOf,
  pathText,
  plainParam,
  refNotFound,
  refText,
  type RepoRequest,
  resolveParam,
} from "./common";
import { mktag } from "./tag-object";

export interface RefInfo {
  name: string;
  /** The ref's own object (the tag object for annotated tags). */
  objectSha: string;
  annotated: boolean;
  /** The commit it points to after peeling. */
  commitSha: string;
  /** Committer date of that commit, unix seconds. */
  date: number;
}

const REF_FORMAT = "%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(committerdate:unix)%00%(*committerdate:unix)";

/** The refs under prefix (refs/heads/ or refs/tags/) that point to commits, optionally only those under `patterns`. */
export async function listRefInfos(git: RepoGit, prefix: string, patterns: string[] = [prefix]): Promise<RefInfo[]> {
  const out = await git.git.text(["for-each-ref", `--format=${REF_FORMAT}`, ...patterns], { gitDir: git.gitDir });
  const infos: RefInfo[] = [];
  const nested: RefInfo[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [ref, sha, type, peeled, peeledType, date, peeledDate] = line.split("\0") as [string, string, string, string, string, string, string];
    if (!ref.startsWith(prefix)) continue;
    const name = ref.slice(prefix.length);
    if (type === "commit") infos.push({ name, objectSha: sha, annotated: false, commitSha: sha, date: Number(date) || 0 });
    else if (type === "tag" && peeledType === "commit") infos.push({ name, objectSha: sha, annotated: true, commitSha: peeled, date: Number(peeledDate) || 0 });
    else if (type === "tag" && peeledType === "tag") nested.push({ name, objectSha: sha, annotated: true, commitSha: "", date: 0 });
  }
  // A tag of a tag: peel it completely (rare).
  for (const info of nested) {
    const commit = await commitOf(git, prefix + info.name);
    if (!commit) continue;
    info.commitSha = commit;
    info.date = Date.parse((await getCommits(git, [commit]))[0]?.committer.date ?? "") / 1000 || 0;
    infos.push(info);
  }
  return infos;
}

/** The object a ref points to (whatever its type), or null when the ref does not exist. `ref` is a full ref name. */
export async function refTip(git: RepoGit, ref: string): Promise<string | null> {
  const result = await git.git.run(["rev-parse", "--verify", "--quiet", "--end-of-options", ref], { gitDir: git.gitDir, okCodes: [0, 1, 128] });
  const sha = new TextDecoder().decode(result.stdout).trim();
  return result.code === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Default branch first, then the most recently committed to. */
export function sortBranches(infos: RefInfo[], defaultBranch: string): RefInfo[] {
  return [...infos].sort((a, b) => Number(b.name === defaultBranch) - Number(a.name === defaultBranch) || b.date - a.date || byName(a, b));
}

/** Newest commit first; tags on the same commit come in descending natural order (v1.10 before v1.9). */
export function sortTags(infos: RefInfo[]): RefInfo[] {
  const natural = new Intl.Collator("en", { numeric: true });
  return [...infos].sort((a, b) => b.date - a.date || natural.compare(b.name, a.name));
}

async function branchDtos(rq: RepoRequest, infos: RefInfo[], withAheadBehind: boolean): Promise<Branch[]> {
  const { db } = rq.ctx;
  const commits = new Map((await getCommits(rq.git, infos.map((info) => info.commitSha))).map((commit) => [commit.sha, commit]));
  attachUsers(db, [...commits.values()]);
  const rules = listProtections(db, rq.repo.id);
  const defaultSha = withAheadBehind ? await commitOf(rq.git, branchRef(rq.repo.default_branch)) : null;
  const counts = await mapLimit(infos, 8, async (info) => {
    if (!defaultSha || info.name === rq.repo.default_branch) return null;
    return aheadBehind(rq.git, defaultSha, info.commitSha);
  });
  const branches: Branch[] = [];
  for (const [index, info] of infos.entries()) {
    const commit = commits.get(info.commitSha);
    if (!commit) continue;
    branches.push({ name: info.name, commit, isDefault: info.name === rq.repo.default_branch, protected: !!protectionFor(db, rq.repo.id, info.name, rules), aheadBehind: counts[index] ?? null });
  }
  return branches;
}

async function tagDtos(rq: RepoRequest, infos: RefInfo[]): Promise<Tag[]> {
  const { db } = rq.ctx;
  const commits = new Map((await getCommits(rq.git, infos.map((info) => info.commitSha))).map((commit) => [commit.sha, commit]));
  attachUsers(db, [...commits.values()]);
  const annotations = await mapLimit(infos, 8, (info) => (info.annotated ? readTagAnnotation(rq.git, info.objectSha) : Promise.resolve(null)));
  attachPersonUsers(db, annotations.map((annotation) => annotation?.tagger));
  const tags: Tag[] = [];
  for (const [index, info] of infos.entries()) {
    const commit = commits.get(info.commitSha);
    if (commit) tags.push({ name: info.name, commit, annotation: annotations[index] ?? null });
  }
  return tags;
}

const branchBody = z.object({ name: z.string().max(400), from: refText.optional() }) satisfies z.ZodType<CreateBranchRequest>;
const tagBody = z.object({
  name: z.string().max(400),
  from: refText.optional(),
  message: z
    .string()
    .max(100_000)
    .refine((text) => !text.includes("\0"), "Cannot contain NUL characters")
    .optional(),
}) satisfies z.ZodType<CreateTagRequest>;

/** A ref name that cannot exist (control characters, spaces, ..): such deletions are simply "not found". */
const plausibleRefName = (name: string) => name.length > 0 && name.length <= 400 && !/[\u0000-\u0020\u007f~^:?*[\\]/.test(name) && !name.includes("..");

/** Creates refs/<heads|tags>/<name> at `newSha` (compare-and-swap from "does not exist"); 409 when it exists or conflicts. */
async function createRef(rq: RepoRequest, ref: string, newSha: string, label: string): Promise<void> {
  if (await refTip(rq.git, ref)) throw fail.conflict(`${label} already exists`);
  const problem = refUpdateProblem(rq.ctx.db, rq.repo, rq.access.level, { ref, oldSha: ZERO_SHA, newSha, forced: false });
  if (problem) throw fail.precondition(problem);
  try {
    await updateRef(rq.git, ref, newSha, ZERO_SHA, `${label.toLowerCase()}: created through the API`);
  } catch (error) {
    if (!(error instanceof RefUpdateConflict)) throw error;
    // Created concurrently, or a ref above or below this name is in the way (refs/heads/a and refs/heads/a/b cannot both exist).
    throw fail.conflict(`${label} already exists or conflicts with an existing ref`);
  }
}

async function deleteRef(rq: RepoRequest, ref: string, label: string): Promise<string> {
  const tip = await refTip(rq.git, ref);
  if (!tip) throw fail.notFound(`${label} not found`);
  const problem = refUpdateProblem(rq.ctx.db, rq.repo, rq.access.level, { ref, oldSha: tip, newSha: ZERO_SHA, forced: false });
  if (problem) throw fail.precondition(problem);
  try {
    await updateRef(rq.git, ref, ZERO_SHA, tip, `${label.toLowerCase()}: deleted through the API`);
  } catch (error) {
    if (error instanceof RefUpdateConflict) throw fail.conflict(`${label} was updated concurrently; try again`);
    throw error;
  }
  return tip;
}

export function registerRefRoutes(app: App, ctx: AppContext) {
  const base = "/api/repos/:owner/:repo";

  // ---- branches -------------------------------------------------------------------------------------------------
  app.get(`${base}/branches`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ q: optionalText(200), cursor: cursorParam, limit: limitParam(30, 100), aheadBehind: flagParam }));
    const offset = cursorOffset(decodeCursor(query.cursor));
    return guarded(async () => {
      const needle = query.q?.toLowerCase();
      const infos = (await listRefInfos(rq.git, HEADS)).filter((info) => !needle || info.name.toLowerCase().includes(needle));
      const page = pageOf(sortBranches(infos, rq.repo.default_branch), offset, query.limit);
      return c.json({ items: await branchDtos(rq, page.items, query.aheadBehind), nextCursor: page.nextCursor });
    });
  });

  app.post(`${base}/branches`, async (c) => {
    const rq = loadRepo(c, "write", true);
    const user = actingUser(rq);
    const body = await jsonBody(c, branchBody);
    const problem = refNameProblem(body.name);
    if (problem) throw fail.invalid(`Invalid branch name: ${problem}`);
    return guarded(async () => {
      const from = await resolveParam(rq, body.from);
      const ref = branchRef(body.name);
      await createRef(rq, ref, from.sha, `Branch ${body.name}`);
      auditRepo(rq, "repo.branch.create", { branch: body.name, sha: from.sha, from: from.spec });
      await emitPush(rq, user.id, [{ ref, oldSha: ZERO_SHA, newSha: from.sha }]);
      const [branch] = await branchDtos(rq, [{ name: body.name, objectSha: from.sha, annotated: false, commitSha: from.sha, date: 0 }], false);
      return c.json(branch, 201);
    });
  });

  app.delete(`${base}/branches/:branch{.+}`, async (c) => {
    const rq = loadRepo(c, "write", true);
    const user = actingUser(rq);
    const name = plainParam("The branch name", c.req.param("branch") ?? "");
    if (!plausibleRefName(name)) throw fail.notFound("Branch not found");
    return guarded(async () => {
      const ref = branchRef(name);
      const tip = await deleteRef(rq, ref, `Branch ${name}`);
      auditRepo(rq, "repo.branch.delete", { branch: name, sha: tip });
      await emitPush(rq, user.id, [{ ref, oldSha: tip, newSha: ZERO_SHA }]);
      return c.body(null, 204);
    });
  });

  // ---- tags -----------------------------------------------------------------------------------------------------
  app.get(`${base}/tags`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ cursor: cursorParam, limit: limitParam(30, 100) }));
    const offset = cursorOffset(decodeCursor(query.cursor));
    return guarded(async () => {
      const page = pageOf(sortTags(await listRefInfos(rq.git, TAGS)), offset, query.limit);
      return c.json({ items: await tagDtos(rq, page.items), nextCursor: page.nextCursor });
    });
  });

  app.post(`${base}/tags`, async (c) => {
    const rq = loadRepo(c, "write", true);
    const user = actingUser(rq);
    const body = await jsonBody(c, tagBody);
    const problem = refNameProblem(body.name);
    if (problem) throw fail.invalid(`Invalid tag name: ${problem}`);
    return guarded(async () => {
      const target = await resolveParam(rq, body.from);
      const ref = tagRef(body.name);
      const annotated = body.message !== undefined && body.message.trim() !== "";
      // Annotated tags get their own object, tagged by the caller; lightweight tags point at the commit.
      const objectSha = annotated ? await mktag(rq.git, { object: target.sha, name: body.name, tagger: callerIdentity(rq.ctx.config, user), message: body.message! }) : target.sha;
      await createRef(rq, ref, objectSha, `Tag ${body.name}`);
      auditRepo(rq, "repo.tag.create", { tag: body.name, sha: objectSha, commit: target.sha, annotated });
      await emitPush(rq, user.id, [{ ref, oldSha: ZERO_SHA, newSha: objectSha }]);
      const [tag] = await tagDtos(rq, [{ name: body.name, objectSha, annotated, commitSha: target.sha, date: 0 }]);
      return c.json(tag, 201);
    });
  });

  app.delete(`${base}/tags/:tag{.+}`, async (c) => {
    const rq = loadRepo(c, "maintain", true);
    const user = actingUser(rq);
    const name = plainParam("The tag name", c.req.param("tag") ?? "");
    if (!plausibleRefName(name)) throw fail.notFound("Tag not found");
    return guarded(async () => {
      const ref = tagRef(name);
      const tip = await deleteRef(rq, ref, `Tag ${name}`);
      auditRepo(rq, "repo.tag.delete", { tag: name, sha: tip });
      await emitPush(rq, user.id, [{ ref, oldSha: tip, newSha: ZERO_SHA }]);
      return c.body(null, 204);
    });
  });

  // ---- web URL resolver -----------------------------------------------------------------------------------------
  app.get(`${base}/resolve`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ spec: pathText }));
    return guarded(async () => {
      const resolved = await resolveSpec(rq, query.spec ?? "");
      if (!resolved) throw await refNotFound(rq);
      const path = cleanPath(resolved.path);
      if (path === null) throw fail.invalid("Invalid path");
      const entry = await entryAt(rq.git, resolved.ref.sha, path);
      const result: PathResolution = { ref: resolved.ref, path, type: entry?.type ?? null };
      return c.json(result);
    });
  });
}

/**
 * Splits the tail of a web URL (`feature/x/src/app.ts`) into a ref and a path: the longest prefix that is an existing
 * branch or tag (branch names may contain slashes), else a leading (abbreviated) commit SHA. `refs/heads/…` and
 * `refs/tags/…` name the namespace explicitly; `HEAD` is the default branch; an empty spec is the default branch.
 */
export async function resolveSpec(rq: RepoRequest, rawSpec: string): Promise<{ ref: ResolvedRef; path: string } | null> {
  const spec = rawSpec.replace(/^\/+/, "");
  if (spec === "") {
    const sha = await commitOf(rq.git, branchRef(rq.repo.default_branch));
    return sha ? { ref: { spec: rq.repo.default_branch, kind: "branch", name: rq.repo.default_branch, sha }, path: "" } : null;
  }
  const segments = spec.split("/");
  if (segments.length > 400) return null;
  let namespaces: { prefix: string; kind: "branch" | "tag" }[] = [{ prefix: HEADS, kind: "branch" }, { prefix: TAGS, kind: "tag" }];
  let skip = 0;
  if (spec.startsWith(HEADS)) {
    namespaces = [namespaces[0]!];
    skip = 2;
  } else if (spec.startsWith(TAGS)) {
    namespaces = [namespaces[1]!];
    skip = 2;
  }
  const names = segments.slice(skip);
  const head = names[0] ?? "";
  const known = new Map<string, { kind: "branch" | "tag"; sha: string }>();
  if (head && !refNameProblem(head)) {
    // One listing of the refs whose first path component is `head` (a pattern matches the ref itself and everything below it).
    for (const ns of namespaces) for (const info of await listRefInfos(rq.git, ns.prefix, [ns.prefix + head])) known.set(`${ns.kind}:${info.name}`, { kind: ns.kind, sha: info.commitSha });
  }
  for (let i = names.length; i >= 1; i--) {
    const name = names.slice(0, i).join("/");
    for (const ns of namespaces) {
      const hit = known.get(`${ns.kind}:${name}`);
      if (hit) return { ref: { spec: (skip ? ns.prefix : "") + name, kind: hit.kind, name, sha: hit.sha }, path: names.slice(i).join("/") };
    }
  }
  if (skip) return null;
  if (head === "HEAD") {
    const sha = await commitOf(rq.git, branchRef(rq.repo.default_branch));
    return sha ? { ref: { spec: "HEAD", kind: "branch", name: rq.repo.default_branch, sha }, path: names.slice(1).join("/") } : null;
  }
  if (SHORT_SHA_PATTERN.test(head)) {
    const sha = await commitOf(rq.git, head.toLowerCase());
    if (sha) return { ref: { spec: head, kind: "commit", name: sha, sha }, path: names.slice(1).join("/") };
  }
  return null;
}
