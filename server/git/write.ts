/**
 * Writing commits and refs without a working tree: trees are built in a temporary index, commits with commit-tree,
 * and refs move with compare-and-swap update-ref (a concurrent push makes the update fail instead of being lost).
 * Used by the commit API (server/browse), README initialization, merges (server/changes) and test fixtures.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { SHA_PATTERN, ZERO_SHA } from "../../shared/refs";
import { GitError } from "./exec";
import type { RepoGit } from "./read";
import { type Identity, identityEnv } from "./store";

export class RefUpdateConflict extends Error {
  constructor(readonly ref: string) {
    super(`${ref} was updated concurrently`);
  }
}

/**
 * Moves a ref from oldSha to newSha atomically (oldSha ZERO_SHA: the ref must not exist; newSha ZERO_SHA: delete).
 * Throws RefUpdateConflict when the ref no longer has oldSha.
 */
export async function updateRef(r: RepoGit, ref: string, newSha: string, oldSha: string, reason = "git-mcp"): Promise<void> {
  if (!ref.startsWith("refs/") || ref.includes("..")) throw new Error("updateRef: full ref name required");
  for (const sha of [newSha, oldSha]) if (!SHA_PATTERN.test(sha)) throw new Error("updateRef: full SHAs required");
  const args = newSha === ZERO_SHA ? ["update-ref", "-m", reason, "-d", ref, oldSha] : ["update-ref", "-m", reason, ref, newSha, oldSha];
  try {
    await r.git.run(args, { gitDir: r.gitDir });
  } catch (error) {
    if (error instanceof GitError && error.reason === "exit") throw new RefUpdateConflict(ref);
    throw error;
  }
}

/** One change to a tree: content to write at a path (null deletes it). */
export interface TreeChange {
  path: string;
  /** null deletes the path. */
  content: Uint8Array | string | null;
  /** Default 100644; 100755 for executables, 120000 for symlinks (content = target). */
  mode?: "100644" | "100755" | "120000";
}

export async function writeBlob(r: RepoGit, content: Uint8Array | string): Promise<string> {
  return (await r.git.text(["hash-object", "-w", "--stdin"], { gitDir: r.gitDir, input: content })).trim();
}

/**
 * The tree of `baseTree` (null: empty) with the changes applied. Paths must be cleanPath'd; deleting a missing path
 * is a no-op. Writing a file where a directory is (or below a file) replaces it, as git's index does.
 */
export async function writeTree(r: RepoGit, baseTree: string | null, changes: TreeChange[]): Promise<string> {
  const index = join(r.gitDir, `git-mcp-index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await r.git.run(baseTree ? ["read-tree", "--end-of-options", baseTree] : ["read-tree", "--empty"], { gitDir: r.gitDir, env });
    const lines: string[] = [];
    for (const change of changes) {
      if (change.content === null) {
        lines.push(`0 ${ZERO_SHA}\t${change.path}`);
        continue;
      }
      const sha = await writeBlob(r, change.content);
      lines.push(`${change.mode ?? "100644"} ${sha}\t${change.path}`);
    }
    if (lines.length) {
      // --index-info reads "mode sha<TAB>path" lines (-z keeps unusual paths intact); --replace removes entries that
      // conflict with a new one (a file where a directory was, or below a former file).
      const input = lines.map((line) => line + "\0").join("");
      await r.git.run(["update-index", "--replace", "-z", "--index-info"], { gitDir: r.gitDir, env, input });
    }
    return (await r.git.text(["write-tree"], { gitDir: r.gitDir, env })).trim();
  } finally {
    await rm(index, { force: true });
  }
}

export interface CommitInput {
  tree: string;
  parents: string[];
  message: string;
  author: Identity;
  /** Default: the author. */
  committer?: Identity;
}

export async function createCommit(r: RepoGit, input: CommitInput): Promise<string> {
  const args = ["commit-tree", input.tree];
  for (const parent of input.parents) {
    if (!SHA_PATTERN.test(parent)) throw new Error("createCommit: parents must be full SHAs");
    args.push("-p", parent);
  }
  args.push("-F", "-");
  return (await r.git.text(args, { gitDir: r.gitDir, input: input.message, env: identityEnv(input.author, input.committer) })).trim();
}

/**
 * Copies a ref of another repository on this server (e.g. a fork's branch) into `intoRef` of this one, with the
 * objects it needs, and returns the commit it points to (null when the source ref does not exist). Pull requests
 * keep their head in refs/pull/<n>/head this way; cross-fork comparisons use a temporary ref.
 */
export async function fetchFromRepo(target: RepoGit, sourceGitDir: string, sourceRef: string, intoRef: string): Promise<string | null> {
  if (!sourceRef.startsWith("refs/") || !intoRef.startsWith("refs/")) throw new Error("fetchFromRepo: full ref names required");
  const result = await target.git.run(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--end-of-options", sourceGitDir, `+${sourceRef}:${intoRef}`], {
    gitDir: target.gitDir,
    okCodes: [0, 1, 128],
    timeoutMs: 10 * 60_000,
  });
  if (result.code !== 0) return null;
  const sha = (await target.git.text(["rev-parse", "--verify", "--quiet", "--end-of-options", `${intoRef}^{commit}`], { gitDir: target.gitDir, okCodes: [0, 1, 128] })).trim();
  return SHA_PATTERN.test(sha) ? sha : null;
}

/**
 * Commits changes on top of `parent` (null: a root commit) and moves `ref` from `expectedOld` (ZERO_SHA when it
 * must not exist yet) to the new commit. Returns the new commit SHA. Throws RefUpdateConflict on a race.
 */
export async function commitChanges(
  r: RepoGit,
  input: { ref: string; parent: string | null; expectedOld: string; changes: TreeChange[]; message: string; author: Identity; committer?: Identity },
): Promise<string> {
  const baseTree = input.parent ? (await r.git.text(["rev-parse", "--verify", "--end-of-options", `${input.parent}^{tree}`], { gitDir: r.gitDir })).trim() : null;
  const tree = await writeTree(r, baseTree, input.changes);
  const commit = await createCommit(r, { tree, parents: input.parent ? [input.parent] : [], message: input.message, author: input.author, committer: input.committer });
  await updateRef(r, input.ref, commit, input.expectedOld, "commit");
  return commit;
}
