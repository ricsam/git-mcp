/**
 * Reading repositories: refs, commits, trees, blobs, diffs and comparisons, as the DTOs in shared/types/git.ts.
 * Pure git (no database): callers check access first and add account links (GitPerson.user) themselves.
 * Revisions passed in must already be resolved full SHAs or validated ref names; paths go through cleanPath.
 */
import type { Commit, DiffHunk, DiffLine, DiffResult, FileDiff, FileStatus, GitPerson, ResolvedRef, TreeEntry, TreeEntryType } from "../../shared/types";
import { HEADS, refNameProblem, SHA_PATTERN, SHORT_SHA_PATTERN, TAGS } from "../../shared/refs";
import { decode, type Git } from "./exec";
import type { RepoStore } from "./store";

/** The empty tree, for diffs of root commits. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** A repository to read: the git runner and the bare repository directory. */
export interface RepoGit {
  git: Git;
  gitDir: string;
}

export function repoGit(store: RepoStore, repoId: string): RepoGit {
  return { git: store.git, gitDir: store.path(repoId) };
}

const run = (r: RepoGit, args: string[], opts: Parameters<Git["run"]>[1] = {}) => r.git.run(args, { gitDir: r.gitDir, ...opts });
const text = (r: RepoGit, args: string[], opts: Parameters<Git["text"]>[1] = {}) => r.git.text(args, { gitDir: r.gitDir, ...opts });

// ---------------------------------------------------------------------------------------------------------------
// Paths

/**
 * A repository-relative path without leading or trailing slashes ("" is the root), or null when it is not a safe
 * path: empty, "." or ".." segments, NUL or other control characters, or longer than 4096 characters.
 */
export function cleanPath(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string" || raw.length > 4096) return null;
  const path = raw.replace(/^\/+|\/+$/g, "");
  if (path === "") return "";
  if (/[\u0000-\u001f\u007f]/.test(path)) return null;
  for (const part of path.split("/")) if (part === "" || part === "." || part === "..") return null;
  return path;
}

// ---------------------------------------------------------------------------------------------------------------
// Refs

/** The commit a revision points to (peeling tags), or null. `rev` must be a validated ref or SHA. */
export async function commitOf(r: RepoGit, rev: string): Promise<string | null> {
  const result = await run(r, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], { okCodes: [0, 1, 128] });
  const sha = decode(result.stdout).trim();
  return result.code === 0 && SHA_PATTERN.test(sha) ? sha : null;
}

/**
 * Resolves what a user typed: a branch name, a tag name, a full ref (refs/heads/…, refs/tags/…, refs/pull/…), or a
 * full or abbreviated commit SHA. Branches win over tags, and both over abbreviated SHAs (as in git).
 */
export async function resolveRef(r: RepoGit, spec: string): Promise<ResolvedRef | null> {
  if (typeof spec !== "string" || !spec || spec.length > 300 || spec.startsWith("-") || /[\u0000-\u0020\u007f]/.test(spec)) return null;
  if (spec.startsWith("refs/")) {
    if (refNameProblem(spec.slice(5)) && !/^refs\/[A-Za-z0-9._/-]+$/.test(spec)) return null;
    const sha = await commitOf(r, spec);
    if (!sha) return null;
    if (spec.startsWith(HEADS)) return { spec, kind: "branch", name: spec.slice(HEADS.length), sha };
    if (spec.startsWith(TAGS)) return { spec, kind: "tag", name: spec.slice(TAGS.length), sha };
    return { spec, kind: "commit", name: sha, sha };
  }
  if (!refNameProblem(spec)) {
    const branch = await commitOf(r, HEADS + spec);
    if (branch) return { spec, kind: "branch", name: spec, sha: branch };
    const tag = await commitOf(r, TAGS + spec);
    if (tag) return { spec, kind: "tag", name: spec, sha: tag };
  }
  if (SHORT_SHA_PATTERN.test(spec)) {
    const sha = await commitOf(r, spec.toLowerCase());
    if (sha) return { spec, kind: "commit", name: sha, sha };
  }
  return null;
}

export interface RefTarget {
  name: string;
  /** The ref's own object (the tag object for annotated tags). */
  objectSha: string;
  /** The commit it points to after peeling; null when it does not point to a commit. */
  commitSha: string | null;
  annotated: boolean;
}

async function refsUnder(r: RepoGit, prefix: string): Promise<RefTarget[]> {
  const out = await text(r, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)", prefix]);
  const refs: RefTarget[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [ref, sha, type, peeled, peeledType] = line.split("\0") as [string, string, string, string, string];
    const commitSha = type === "commit" ? sha : type === "tag" && peeledType === "commit" ? peeled : null;
    refs.push({ name: ref.slice(prefix.length), objectSha: sha, commitSha, annotated: type === "tag" });
  }
  return refs;
}

/** Branch names and their commits (refs/heads), sorted by name. */
export async function listBranchRefs(r: RepoGit): Promise<RefTarget[]> {
  return (await refsUnder(r, HEADS)).sort((a, b) => a.name.localeCompare(b.name));
}

/** Tag names, their objects and peeled commits (refs/tags), sorted by name. */
export async function listTagRefs(r: RepoGit): Promise<RefTarget[]> {
  return (await refsUnder(r, TAGS)).sort((a, b) => a.name.localeCompare(b.name));
}

export async function countRefs(r: RepoGit): Promise<{ branches: number; tags: number }> {
  const out = await text(r, ["for-each-ref", "--format=%(refname)", HEADS, TAGS]);
  let branches = 0;
  let tags = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith(HEADS)) branches++;
    else if (line.startsWith(TAGS)) tags++;
  }
  return { branches, tags };
}

/** Message and tagger of an annotated tag object. */
export async function readTagAnnotation(r: RepoGit, tagObjectSha: string): Promise<{ message: string; tagger: GitPerson | null } | null> {
  if (!SHA_PATTERN.test(tagObjectSha)) return null;
  // Tag messages are read up to a limit: a tag object can be as big as its author likes.
  const raw = await text(r, ["cat-file", "tag", tagObjectSha], { okCodes: [0, 128], maxOutputBytes: 128 * 1024, truncate: true });
  const split = raw.indexOf("\n\n");
  if (split < 0) return null;
  const header = raw.slice(0, split);
  const tagger = /^tagger (.*) <([^>]*)> (\d+) ([+-]\d{4})$/m.exec(header);
  return {
    message: raw.slice(split + 2).replace(/\n-----BEGIN (PGP|SSH) SIGNATURE-----[\s\S]*$/, "").trimEnd(),
    tagger: tagger ? { name: tagger[1]!, email: tagger[2]!, date: new Date(Number(tagger[3]) * 1000).toISOString() } : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Commits

const COMMIT_FORMAT = "%H%x00%T%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B";
const COMMIT_FIELDS = 10;
/** Longest subject and body (in characters) of a Commit; longer messages are cut. */
export const MAX_SUBJECT_LENGTH = 2_000;
export const MAX_BODY_LENGTH = 64 * 1024;

function isoDate(value: string): string {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toISOString();
}

/** Parses `git log -z --format=COMMIT_FORMAT` output. */
export function parseCommits(out: string): Commit[] {
  const tokens = out.split("\0");
  if (tokens.length % COMMIT_FIELDS === 1 && tokens[tokens.length - 1] === "") tokens.pop();
  const commits: Commit[] = [];
  for (let i = 0; i + COMMIT_FIELDS <= tokens.length; i += COMMIT_FIELDS) {
    const [sha, tree, parents, an, ae, ad, cn, ce, cd, message] = tokens.slice(i, i + COMMIT_FIELDS) as string[];
    const msg = message!.replace(/\n+$/, "");
    const newline = msg.indexOf("\n");
    // A commit message can be megabytes long; what the API returns is bounded.
    const subject = (newline < 0 ? msg : msg.slice(0, newline)).slice(0, MAX_SUBJECT_LENGTH);
    const body = (newline < 0 ? "" : msg.slice(newline + 1).replace(/^\n+/, "")).slice(0, MAX_BODY_LENGTH);
    commits.push({
      sha: sha!,
      shortSha: sha!.slice(0, 7),
      parents: parents ? parents.split(" ") : [],
      tree: tree!,
      author: { name: an!, email: ae!, date: isoDate(ad!) },
      committer: { name: cn!, email: ce!, date: isoDate(cd!) },
      subject,
      body,
    });
  }
  return commits;
}

/** Commits by SHA (in the given order; unknown SHAs are skipped). */
export async function getCommits(r: RepoGit, shas: string[]): Promise<Commit[]> {
  const unique = [...new Set(shas.filter((s) => SHA_PATTERN.test(s)))];
  if (!unique.length) return [];
  const out = await text(r, ["log", "--no-walk=unsorted", "-z", `--format=${COMMIT_FORMAT}`, "--stdin"], { input: unique.join("\n") + "\n", okCodes: [0, 128] });
  const byId = new Map(parseCommits(out).map((c) => [c.sha, c]));
  return unique.map((s) => byId.get(s)).filter((c): c is Commit => !!c);
}

export async function getCommit(r: RepoGit, sha: string): Promise<Commit | null> {
  return (await getCommits(r, [sha]))[0] ?? null;
}

export interface LogOptions {
  /** Full commit SHA to start from. */
  from: string;
  /** Only commits touching this path (cleanPath'd; "" for all). */
  path?: string;
  skip?: number;
  limit: number;
  /** Fixed-string, case-insensitive match on author name or email. */
  author?: string;
  since?: string;
  until?: string;
  firstParent?: boolean;
}

/** History from a commit, newest first; hasMore tells whether another page exists. */
export async function log(r: RepoGit, opts: LogOptions): Promise<{ commits: Commit[]; hasMore: boolean }> {
  if (!SHA_PATTERN.test(opts.from)) throw new Error("log: from must be a full SHA");
  const args = ["log", "-z", `--format=${COMMIT_FORMAT}`, `--skip=${Math.max(0, opts.skip ?? 0)}`, `--max-count=${opts.limit + 1}`];
  if (opts.firstParent) args.push("--first-parent");
  if (opts.author) args.push("--fixed-strings", "--regexp-ignore-case", `--author=${opts.author}`);
  if (opts.since) args.push(`--since=${opts.since}`);
  if (opts.until) args.push(`--until=${opts.until}`);
  args.push("--end-of-options", opts.from);
  if (opts.path) args.push("--", opts.path);
  const commits = parseCommits(await text(r, args));
  return { commits: commits.slice(0, opts.limit), hasMore: commits.length > opts.limit };
}

/** Commits reachable from head but not from base (base..head), oldest first, at most `limit` (the newest ones). */
export async function commitsBetween(r: RepoGit, base: string | null, head: string, limit = 250): Promise<{ commits: Commit[]; total: number }> {
  const range = base ? [`^${base}`, head] : [head];
  for (const rev of [base, head]) if (rev && !SHA_PATTERN.test(rev)) throw new Error("commitsBetween: full SHAs required");
  const total = Number((await text(r, ["rev-list", "--count", "--end-of-options", ...range])).trim()) || 0;
  const commits = parseCommits(await text(r, ["log", "-z", `--format=${COMMIT_FORMAT}`, `--max-count=${limit}`, "--end-of-options", ...range])).reverse();
  return { commits, total };
}

export async function mergeBase(r: RepoGit, a: string, b: string): Promise<string | null> {
  const result = await run(r, ["merge-base", "--end-of-options", a, b], { okCodes: [0, 1] });
  const sha = decode(result.stdout).trim();
  return result.code === 0 && SHA_PATTERN.test(sha) ? sha : null;
}

/** Whether `ancestor` is reachable from `descendant` (equal commits count). */
export async function isAncestor(r: RepoGit, ancestor: string, descendant: string): Promise<boolean> {
  return r.git.test(["merge-base", "--is-ancestor", "--end-of-options", ancestor, descendant], { gitDir: r.gitDir });
}

/** Commits on head not on base (ahead) and on base not on head (behind). */
export async function aheadBehind(r: RepoGit, base: string, head: string): Promise<{ ahead: number; behind: number }> {
  const out = await text(r, ["rev-list", "--left-right", "--count", "--end-of-options", `${base}...${head}`]);
  const [behind, ahead] = out.trim().split(/\s+/).map(Number);
  return { ahead: ahead ?? 0, behind: behind ?? 0 };
}

// ---------------------------------------------------------------------------------------------------------------
// Trees and blobs

function entryType(mode: string, type: string): TreeEntryType {
  if (type === "tree") return "tree";
  if (type === "commit" || mode === "160000") return "submodule";
  if (mode === "120000") return "symlink";
  return "blob";
}

const LS_TREE_LINE = /^(\d{6}) (\w+) ([0-9a-f]{40}) +(-|\d+)\t([\s\S]*)$/;

function parseLsTree(out: string, dir: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of out.split("\0")) {
    if (!record) continue;
    const match = LS_TREE_LINE.exec(record);
    if (!match) continue;
    const [, mode, type, sha, size, name] = match as unknown as [string, string, string, string, string, string];
    const base = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
    entries.push({
      name: base,
      path: dir ? `${dir}/${base}` : base,
      type: entryType(mode, type),
      mode,
      sha,
      size: size === "-" ? null : Number(size),
    });
  }
  return entries;
}

/** Sorts directories first, then by name. */
export function sortEntries(entries: TreeEntry[]): TreeEntry[] {
  return entries.sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The entries of a directory at a commit, directories first; null when the path is not a directory there. */
export async function listTree(r: RepoGit, commitSha: string, path: string): Promise<TreeEntry[] | null> {
  if (!SHA_PATTERN.test(commitSha)) throw new Error("listTree: full SHA required");
  // ls-tree fails (128) when the path does not exist or is not a tree.
  const result = await run(r, ["ls-tree", "-z", "--long", `${commitSha}:${path}`], { okCodes: [0, 128] });
  if (result.code !== 0) return null;
  return sortEntries(parseLsTree(decode(result.stdout), path));
}

/** The tree entry at a path (the root tree for ""), or null when the path does not exist at that commit. */
export async function entryAt(r: RepoGit, commitSha: string, path: string): Promise<TreeEntry | null> {
  if (!SHA_PATTERN.test(commitSha)) throw new Error("entryAt: full SHA required");
  if (path === "") {
    const tree = (await text(r, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${commitSha}^{tree}`], { okCodes: [0, 1, 128] })).trim();
    return SHA_PATTERN.test(tree) ? { name: "", path: "", type: "tree", mode: "040000", sha: tree, size: null } : null;
  }
  const out = await text(r, ["ls-tree", "-z", "--long", commitSha, "--", path], { okCodes: [0, 128] });
  const entry = parseLsTree(out, path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "").find((e) => e.path === path);
  return entry ?? null;
}

export async function blobSize(r: RepoGit, blobSha: string): Promise<number | null> {
  const out = await text(r, ["cat-file", "-s", blobSha], { okCodes: [0, 128] });
  return /^\d+$/.test(out.trim()) ? Number(out.trim()) : null;
}

/** A blob's bytes, at most maxBytes of them (truncated tells whether there was more). */
export async function readBlob(r: RepoGit, blobSha: string, maxBytes = 10 * 1024 * 1024): Promise<{ data: Uint8Array; size: number; truncated: boolean } | null> {
  if (!SHA_PATTERN.test(blobSha)) return null;
  const size = await blobSize(r, blobSha);
  if (size === null) return null;
  const result = await run(r, ["cat-file", "blob", blobSha], { maxOutputBytes: maxBytes, truncate: true, okCodes: [0] });
  return { data: result.stdout, size, truncated: result.truncated || result.stdout.length < size };
}

/** Binary: a NUL byte in the first 8000 bytes, or not valid UTF-8 (a sequence cut off at the end is fine). */
export function isBinary(data: Uint8Array): boolean {
  const head = data.subarray(0, 8000);
  if (head.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: true });
    return false;
  } catch {
    return true;
  }
}

/** Git LFS pointer files: "version https://git-lfs.github.com/spec/v1\noid sha256:…\nsize …\n". */
export function parseLfsPointer(content: string): { oid: string; size: number } | null {
  if (content.length > 1024 || !content.startsWith("version https://git-lfs.github.com/spec/")) return null;
  const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(content);
  const size = /^size (\d+)$/m.exec(content);
  return oid && size ? { oid: oid[1]!, size: Number(size[1]) } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Diffs

export interface DiffLimits {
  /** Files beyond this are left out of `files` (DiffResult.truncated). */
  maxFiles: number;
  /** Total patch lines (additions + deletions) across files before further patches are omitted. */
  maxLines: number;
  /** A file with more changed lines than this gets no patch (FileDiff.truncated). */
  maxFileLines: number;
  /** Cap on the raw patch output. */
  maxPatchBytes: number;
}

export const DEFAULT_DIFF_LIMITS: DiffLimits = { maxFiles: 300, maxLines: 20_000, maxFileLines: 5_000, maxPatchBytes: 16 * 1024 * 1024 };

export interface DiffOptions {
  /** Restrict to these paths (cleanPath'd). */
  paths?: string[];
  limits?: Partial<DiffLimits>;
  /** Context lines around changes; default 3. */
  context?: number;
  ignoreWhitespace?: boolean;
}

interface RawEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: FileStatus;
  similarity: number | null;
  oldPath: string;
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

const ZERO = /^0+$/;
const STATUS: Record<string, FileStatus> = { A: "added", C: "copied", D: "deleted", M: "modified", R: "renamed", T: "type_changed", U: "modified", X: "modified" };

/** Parses `git diff -z --raw --numstat` output (raw records first, then numstat records, matched to them by path). */
export function parseRawNumstat(out: string): RawEntry[] {
  const tokens = out.split("\0");
  const entries: RawEntry[] = [];
  let i = 0;
  while (i < tokens.length && tokens[i]!.startsWith(":")) {
    const [oldMode, newMode, oldSha, newSha, statusField] = tokens[i]!.slice(1).split(" ") as [string, string, string, string, string];
    const letter = statusField[0]!;
    const score = statusField.length > 1 ? Number(statusField.slice(1)) : null;
    const twoPaths = letter === "R" || letter === "C";
    const first = tokens[i + 1] ?? "";
    const second = twoPaths ? (tokens[i + 2] ?? "") : first;
    i += twoPaths ? 3 : 2;
    entries.push({
      oldMode: ZERO.test(oldMode) ? "" : oldMode,
      newMode: ZERO.test(newMode) ? "" : newMode,
      oldSha: ZERO.test(oldSha) ? "" : oldSha,
      newSha: ZERO.test(newSha) ? "" : newSha,
      status: STATUS[letter] ?? "modified",
      similarity: twoPaths ? score : null,
      oldPath: first,
      path: second,
      additions: 0,
      deletions: 0,
      binary: false,
    });
  }
  // numstat: "<add>\t<del>\t<path>" or, for renames/copies, "<add>\t<del>\t" followed by two path tokens. Records are
  // matched to raw entries by path: with whitespace options (-w) git leaves files whose changes are only whitespace out of
  // the numstat but not out of the raw list, so the two lists can differ.
  applyNumstat(entries, tokens, i);
  return entries;
}

/** Applies `--numstat -z` records (from tokens[start]) to raw entries, matched by (new) path. */
function applyNumstat(entries: RawEntry[], tokens: string[], start: number) {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  let i = start;
  while (i < tokens.length) {
    const record = tokens[i]!;
    if (!record) {
      i++;
      continue;
    }
    const firstTab = record.indexOf("\t");
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) break;
    const add = record.slice(0, firstTab);
    const del = record.slice(firstTab + 1, secondTab);
    const rest = record.slice(secondTab + 1);
    const entry = byPath.get(rest === "" ? (tokens[i + 2] ?? "") : rest);
    i += rest === "" ? 3 : 1;
    if (!entry) continue;
    if (add === "-" || del === "-") entry.binary = true;
    else {
      entry.additions = Number(add) || 0;
      entry.deletions = Number(del) || 0;
    }
  }
}

/** Undoes git's C-style quoting of unusual paths ("a\tb" with escapes and octal UTF-8 bytes). */
export function unquotePath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"') || value.length < 2) return value;
  const bytes: number[] = [];
  const body = value.slice(1, -1);
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") {
      for (const byte of new TextEncoder().encode(ch)) bytes.push(byte);
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The path in a "--- a/x" / "+++ b/x" line: null for /dev/null; git appends a TAB when the path contains a space. */
function patchLinePath(rest: string, prefix: "a/" | "b/"): string | null {
  let value = rest.replace(/\t$/, "");
  if (value === "/dev/null") return null;
  value = unquotePath(value);
  return value.startsWith(prefix) ? value.slice(2) : value;
}

/** Best-effort (oldPath, newPath) of a patch section, for matching sections to raw entries. */
function sectionPaths(lines: string[]): { oldPath: string | null; newPath: string | null } {
  let oldPath: string | null = null;
  let newPath: string | null = null;
  for (const line of lines) {
    if (line.startsWith("@@")) break;
    if (line.startsWith("rename from ") || line.startsWith("copy from ")) oldPath = unquotePath(line.slice(line.indexOf(" from ") + 6));
    else if (line.startsWith("rename to ") || line.startsWith("copy to ")) newPath = unquotePath(line.slice(line.indexOf(" to ") + 4));
    else if (line.startsWith("--- ")) oldPath ??= patchLinePath(line.slice(4), "a/");
    else if (line.startsWith("+++ ")) newPath ??= patchLinePath(line.slice(4), "b/");
  }
  if (oldPath === null && newPath === null) {
    const header = lines[0]!.slice("diff --git ".length);
    if (header.startsWith('"')) {
      const match = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(header);
      if (match) {
        oldPath = unquotePath(match[1]!).slice(2);
        newPath = unquotePath(match[2]!).slice(2);
      }
    } else {
      const half = (header.length - 5) / 2;
      const candidate = header.slice(2, 2 + half);
      if (Number.isInteger(half) && header === `a/${candidate} b/${candidate}`) oldPath = newPath = candidate;
    }
  }
  return { oldPath, newPath };
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses the hunks of one file section of a unified patch. */
export function parseHunks(lines: string[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of lines) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      hunk = {
        header: line,
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      hunks.push(hunk);
      oldLine = hunk.oldStart;
      newLine = hunk.newStart;
      continue;
    }
    if (!hunk) continue;
    const marker = line[0];
    const content = line.slice(1);
    let entry: DiffLine;
    if (marker === "+") entry = { type: "add", oldLine: null, newLine: newLine++, content };
    else if (marker === "-") entry = { type: "del", oldLine: oldLine++, newLine: null, content };
    else if (marker === "\\") entry = { type: "meta", oldLine: null, newLine: null, content: line };
    else if (marker === " " || line === "") entry = { type: "context", oldLine: oldLine++, newLine: newLine++, content };
    else continue;
    hunk.lines.push(entry);
  }
  return hunks;
}

/** Splits a unified patch into per-file sections (each starting with its "diff --git" line). */
export function splitPatch(patch: string): string[][] {
  const sections: string[][] = [];
  let current: string[] | null = null;
  const lines = patch.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      current = [line];
      sections.push(current);
    } else current?.push(line);
  }
  return sections;
}

function diffFlags(opts: DiffOptions): string[] {
  const flags = ["--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/"];
  if (opts.ignoreWhitespace) flags.push("--ignore-all-space");
  return flags;
}

/**
 * The diff between two commits (from null = the empty tree), with per-file patches within the limits. Files beyond
 * maxFiles are omitted (truncated); files whose patch is too large come without hunks (FileDiff.truncated).
 */
export async function diff(r: RepoGit, from: string | null, to: string, opts: DiffOptions = {}): Promise<DiffResult> {
  const limits = { ...DEFAULT_DIFF_LIMITS, ...opts.limits };
  const base = from ?? EMPTY_TREE;
  for (const rev of [base, to]) if (!SHA_PATTERN.test(rev)) throw new Error("diff: full SHAs required");
  const pathspec = opts.paths?.length ? ["--", ...opts.paths] : [];
  // The file list always comes from a diff without whitespace options: git 2.5x and later leave files whose changes are
  // only whitespace out of `--raw -w`, older versions keep them. Listing without -w and counting lines with it gives the
  // same result on every version: such files are listed with 0 additions and deletions and no hunks.
  const listFlags = diffFlags({ ...opts, ignoreWhitespace: false });
  const rawOut = await text(r, ["diff", "-z", "--raw", "--numstat", "--no-abbrev", ...listFlags, "--end-of-options", base, to, ...pathspec], { maxOutputBytes: 64 * 1024 * 1024 });
  const entries = parseRawNumstat(rawOut);
  if (opts.ignoreWhitespace && entries.length) {
    for (const e of entries) if (!e.binary) e.additions = e.deletions = 0;
    const counted = await text(r, ["diff", "-z", "--numstat", ...diffFlags(opts), "--end-of-options", base, to, ...pathspec], { maxOutputBytes: 64 * 1024 * 1024 });
    applyNumstat(entries, counted.split("\0"), 0);
  }
  const stats = { files: entries.length, additions: 0, deletions: 0 };
  for (const e of entries) {
    stats.additions += e.additions;
    stats.deletions += e.deletions;
  }
  const kept = entries.slice(0, limits.maxFiles);
  // Decide which files get a patch.
  let budget = limits.maxLines;
  const wanted: RawEntry[] = [];
  const files: FileDiff[] = kept.map((e) => {
    const lines = e.additions + e.deletions;
    const patch = !e.binary && lines > 0 && lines <= limits.maxFileLines && lines <= budget;
    if (patch) {
      budget -= lines;
      wanted.push(e);
    }
    return {
      path: e.path,
      oldPath: e.oldPath,
      status: e.status,
      oldMode: e.oldMode || null,
      newMode: e.newMode || null,
      oldSha: e.oldSha || null,
      newSha: e.newSha || null,
      binary: e.binary,
      additions: e.additions,
      deletions: e.deletions,
      similarity: e.similarity,
      hunks: [],
      truncated: !e.binary && lines > 0 && !patch,
    };
  });
  if (wanted.length) {
    const paths = [...new Set(wanted.flatMap((e) => (e.oldPath !== e.path ? [e.oldPath, e.path] : [e.path])))];
    const result = await run(r, ["diff", `-U${Math.max(0, Math.min(opts.context ?? 3, 100))}`, ...diffFlags(opts), "--end-of-options", base, to, "--", ...paths], {
      maxOutputBytes: limits.maxPatchBytes,
      truncate: true,
    });
    const sections = splitPatch(decode(result.stdout));
    if (result.truncated) sections.pop(); // the last section may be cut off
    const byPaths = new Map(files.map((f, index) => [`${f.oldPath}\0${f.path}`, index]));
    const wantedIndexes = wanted.map((e) => byPaths.get(`${e.oldPath}\0${e.path}`)!);
    const matched = new Set<number>();
    let cursor = 0;
    for (const section of sections) {
      const { oldPath, newPath } = sectionPaths(section);
      let index: number | undefined;
      const key = `${oldPath ?? newPath}\0${newPath ?? oldPath}`;
      if (byPaths.has(key) && !matched.has(byPaths.get(key)!)) index = byPaths.get(key);
      while (index === undefined && cursor < wantedIndexes.length) {
        const candidate = wantedIndexes[cursor++]!;
        if (!matched.has(candidate)) index = candidate;
      }
      if (index === undefined) break;
      matched.add(index);
      files[index]!.hunks = parseHunks(section);
    }
    for (const index of wantedIndexes) if (!matched.has(index)) files[index]!.truncated = true;
  }
  return { files, stats, truncated: entries.length > kept.length };
}

/** The changes a commit introduced (against its first parent; root commits against the empty tree). */
export async function commitDiff(r: RepoGit, commit: Commit, opts: DiffOptions = {}): Promise<DiffResult> {
  return diff(r, commit.parents[0] ?? null, commit.sha, opts);
}

export interface Comparison {
  /** null when the histories are unrelated (the diff is then base..head directly). */
  mergeBase: string | null;
  aheadBy: number;
  behindBy: number;
  /** base..head, oldest first, at most commitLimit (the newest ones). */
  commits: Commit[];
  commitsTotal: number;
  /** merge base -> head: what merging head into base would bring (git diff base...head). */
  diff: DiffResult;
}

/** Compares two commits as a merge/pull request does. */
export async function compareCommits(r: RepoGit, baseSha: string, headSha: string, opts: DiffOptions & { commitLimit?: number } = {}): Promise<Comparison> {
  const base = await mergeBase(r, baseSha, headSha);
  const { ahead, behind } = await aheadBehind(r, baseSha, headSha);
  const { commits, total } = await commitsBetween(r, baseSha, headSha, opts.commitLimit ?? 250);
  return { mergeBase: base, aheadBy: ahead, behindBy: behind, commits, commitsTotal: total, diff: await diff(r, base ?? baseSha, headSha, opts) };
}
