import type { UserSummary } from "./auth";
import type { Timestamp } from "./common";

export interface GitPerson {
  name: string;
  email: string;
  date: Timestamp;
  /** The account whose (verified) email matches, when there is one. */
  user?: UserSummary | null;
}

export interface Commit {
  sha: string;
  shortSha: string;
  parents: string[];
  tree: string;
  author: GitPerson;
  committer: GitPerson;
  /** First line of the message. */
  subject: string;
  /** The message after the first line (and the blank line after it). */
  body: string;
}

export interface Branch {
  name: string;
  commit: Commit;
  isDefault: boolean;
  /** Whether a branch protection rule matches it. */
  protected: boolean;
  /** Commits ahead of / behind the default branch; null for the default branch or when not computed. */
  aheadBehind: { ahead: number; behind: number } | null;
}

export interface Tag {
  name: string;
  /** The commit the tag points to (after peeling annotated tags). */
  commit: Commit;
  /** Annotated tags only. */
  annotation: { message: string; tagger: GitPerson | null } | null;
}

export type TreeEntryType = "tree" | "blob" | "symlink" | "submodule";

export interface TreeEntry {
  name: string;
  /** Path from the repository root, without a leading slash. */
  path: string;
  type: TreeEntryType;
  /** Octal git mode, e.g. "100644", "100755", "120000", "040000", "160000". */
  mode: string;
  sha: string;
  /** Blobs only. */
  size: number | null;
}

/** How a ref/commit spec was resolved. */
export interface ResolvedRef {
  /** What the caller asked for (branch, tag, full ref or commit SHA). */
  spec: string;
  kind: "branch" | "tag" | "commit";
  /** Branch or tag name; for commits the full SHA. */
  name: string;
  /** The commit SHA. */
  sha: string;
}

/** GET /api/repos/:owner/:repo/tree */
export interface TreeResponse {
  ref: ResolvedRef;
  path: string;
  entries: TreeEntry[];
  /** README.md (or README, README.txt, …) in this directory, when present. */
  readme: { path: string; name: string } | null;
  /** The directory has more entries than the server returns (only the first ones are listed). */
  truncated?: boolean;
}

/** GET /api/repos/:owner/:repo/blob */
export interface BlobResponse {
  ref: ResolvedRef;
  path: string;
  sha: string;
  mode: string;
  size: number;
  /** Contains NUL bytes in the first 8000 bytes, or is not valid UTF-8. */
  binary: boolean;
  /** The text content (UTF-8), null for binary files and files over the size limit. */
  content: string | null;
  /** content was cut at the size limit. */
  truncated: boolean;
  /** Git LFS pointer files: the object they point to (content is the pointer text). */
  lfs: { oid: string; size: number } | null;
  /** Symlink target, for symlinks. */
  symlinkTarget: string | null;
}

/** GET /api/repos/:owner/:repo/resolve?spec=feature/x/src/app.ts — splits a web URL tail into ref and path. */
export interface PathResolution {
  ref: ResolvedRef;
  path: string;
  /** What the path points to; null when it does not exist at that ref. */
  type: TreeEntryType | null;
}

export type FileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed";

export interface DiffLine {
  /** meta: "\ No newline at end of file". */
  type: "context" | "add" | "del" | "meta";
  oldLine: number | null;
  newLine: number | null;
  /** The line without its +/-/space prefix. */
  content: string;
}

export interface DiffHunk {
  /** The full "@@ -a,b +c,d @@ section" line. */
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  /** Path after the change (the old path for deletions). */
  path: string;
  /** Path before the change; differs from path for renames and copies. */
  oldPath: string;
  status: FileStatus;
  oldMode: string | null;
  newMode: string | null;
  oldSha: string | null;
  newSha: string | null;
  binary: boolean;
  additions: number;
  deletions: number;
  /** Similarity percentage for renames and copies. */
  similarity: number | null;
  hunks: DiffHunk[];
  /** The patch was omitted (too many lines, or the whole diff hit its limits); fetch it with ?path= to see it. */
  truncated: boolean;
}

export interface DiffStats {
  files: number;
  additions: number;
  deletions: number;
}

export interface DiffResult {
  files: FileDiff[];
  stats: DiffStats;
  /** Files were left out because the diff has more files than the limit (stats still count everything). */
  truncated: boolean;
}

/** GET /api/repos/:owner/:repo/commits/:sha */
export interface CommitDetail {
  commit: Commit;
  diff: DiffResult;
  /** Branches containing the commit (bounded). */
  branches: string[];
}

/** GET /api/repos/:owner/:repo/compare?base=&head= */
export interface CompareResult {
  base: ResolvedRef;
  head: ResolvedRef;
  mergeBase: string | null;
  /** Commits on head that are not on base. */
  aheadBy: number;
  /** Commits on base that are not on head. */
  behindBy: number;
  /** Commits base..head, oldest first, bounded (see truncated). */
  commits: Commit[];
  commitsTruncated: boolean;
  /** Changes from the merge base to head (what merging head would bring), like `git diff base...head`. */
  diff: DiffResult;
}

export interface BlameRange {
  commit: Pick<Commit, "sha" | "shortSha" | "subject" | "author">;
  /** First line (1-based) and number of lines in the file at the blamed revision. */
  startLine: number;
  lineCount: number;
}

/** GET /api/repos/:owner/:repo/blame */
export interface BlameResponse {
  ref: ResolvedRef;
  path: string;
  ranges: BlameRange[];
  lines: string[];
}

export interface CodeSearchHit {
  repo: { id: string; fullName: string };
  ref: string;
  path: string;
  /** 1-based line number. */
  line: number;
  /** The matching line (trimmed to a bounded length). */
  preview: string;
}

/** GET /api/search/code and /api/repos/:owner/:repo/search */
export interface CodeSearchResult {
  hits: CodeSearchHit[];
  /** More hits exist than were returned. */
  truncated: boolean;
}

/** One file change of POST /api/repos/:owner/:repo/commits (a commit made through the API or MCP, no clone needed). */
export type FileAction =
  | { action: "create" | "update" | "upsert"; path: string; content: string; encoding?: "utf8" | "base64"; executable?: boolean }
  | { action: "delete"; path: string }
  | { action: "move"; path: string; previousPath: string };

export interface CommitFilesRequest {
  /** Branch to commit to. Created from startFrom (default: the default branch) when it does not exist. */
  branch: string;
  /** Branch, tag or SHA to start a new branch from. */
  startFrom?: string;
  message: string;
  actions: FileAction[];
  /** Refuse (409) when the branch has moved on since this commit. */
  expectedHeadSha?: string;
}

export interface CommitFilesResponse {
  commit: Commit;
  branch: string;
  created: boolean;
}

export interface CreateBranchRequest {
  name: string;
  /** Branch, tag or commit SHA. Default: the default branch. */
  from?: string;
}

export interface CreateTagRequest {
  name: string;
  /** Branch, tag or commit SHA. Default: the default branch. */
  from?: string;
  /** An annotated tag with this message; lightweight when omitted. */
  message?: string;
}
