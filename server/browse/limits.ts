/**
 * Bounds of the browse module. One mutable object so tests can lower them (everything that reads, diffs, searches or
 * streams repository content is bounded: repository content is untrusted and can be huge).
 */
const MiB = 1024 * 1024;

export const LIMITS = {
  /** Text files up to this size come back inline (blob, readme, blame); larger ones have `content: null`. */
  blobTextBytes: 1 * MiB,
  /** Raw files up to this size are read into memory and sent whole (with a Content-Length); bigger ones are streamed. */
  rawBufferBytes: 2 * MiB,
  /** Directory entries returned by the tree route. */
  treeEntries: 20_000,
  /** tree-commits: entries considered, commits scanned, and time spent walking history. */
  treeCommitsEntries: 1_000,
  treeCommitsScan: 5_000,
  treeCommitsMs: 4_000,
  /** Commit detail: branches listed that contain the commit, and the time spent finding them. */
  containingBranches: 50,
  containingMs: 8_000,
  /** Diffs of a whole commit / of one file requested with ?path= (relaxed). */
  diffFiles: 300,
  diffLines: 20_000,
  diffFileLines: 5_000,
  diffPatchBytes: 16 * MiB,
  singleFileDiffLines: 200_000,
  singleFileDiffFileLines: 200_000,
  singleFileDiffPatchBytes: 48 * MiB,
  /** Commits listed by compare (the newest ones; the rest is reported as truncated). */
  compareCommits: 250,
  /** git blame: wall-clock budget. */
  blameMs: 20_000,
  /** Archives: how long a download may make no progress before git is killed, and how many may run at once. */
  archiveMs: 5 * 60_000,
  archiveConcurrent: 4,
  /** Code search: hits per request, matches per file, preview length, wall-clock and output budgets. */
  searchHits: 200,
  searchDefaultHits: 50,
  searchPerFile: 50,
  searchPreview: 240,
  searchMs: 6_000,
  searchBytes: 8 * MiB,
  searchQuery: 200,
  /** Instance-wide search: repositories searched and total wall-clock budget. */
  searchRepos: 40,
  searchTotalMs: 12_000,
  searchConcurrent: 4,
  /** Commit API: actions per request and size of the message. */
  commitActions: 1_000,
  commitMessage: 100_000,
  /** Cross-fork compare: time allowed to fetch the head branch. */
  fetchMs: 5 * 60_000,
};
