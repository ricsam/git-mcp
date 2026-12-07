/**
 * Editing trees without a working tree, for the commit API: looking up what is at a set of paths, and building a new tree
 * from a base tree plus changes (in a temporary index file, like git's own plumbing). Entries are written by object ID,
 * so moving a file never reads its content.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { SHA_PATTERN, ZERO_SHA } from "../../shared/refs";
import type { RepoGit } from "../git/read";

export interface PathEntry {
  /** Octal git mode: 100644, 100755, 120000 (symlink), 160000 (submodule), 040000 (directory). */
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size: number | null;
}

const LS_TREE_LINE = /^(\d{6}) (\w+) ([0-9a-f]{40}) +(-|\d+)\t([\s\S]*)$/;
/** Paths per git invocation (argument lists have a size limit). */
const CHUNK_BYTES = 256 * 1024;

/**
 * What is at each path of a commit's tree: the entry for paths that exist, nothing for paths that do not. A directory
 * is reported when the path names one (also when another looked-up path lies below it).
 */
export async function lookupPaths(git: RepoGit, commit: string, paths: string[]): Promise<Map<string, PathEntry>> {
  const found = new Map<string, PathEntry>();
  const unique = [...new Set(paths)];
  for (let i = 0; i < unique.length; ) {
    let bytes = 0;
    const chunk: string[] = [];
    while (i < unique.length && (chunk.length === 0 || bytes + unique[i]!.length < CHUNK_BYTES)) {
      bytes += unique[i]!.length + 1;
      chunk.push(unique[i++]!);
    }
    const out = await git.git.text(["ls-tree", "-z", "--long", commit, "--", ...chunk], { gitDir: git.gitDir });
    for (const record of out.split("\0")) {
      const match = LS_TREE_LINE.exec(record);
      if (!match) continue;
      const [, mode, type, sha, size, path] = match as unknown as [string, string, string, string, string, string];
      found.set(path, { mode, type: type as PathEntry["type"], sha, size: size === "-" ? null : Number(size) });
    }
  }
  // A directory that was not listed itself because a path below it was looked up too.
  for (const path of unique) {
    if (found.has(path)) continue;
    const prefix = `${path}/`;
    for (const other of found.keys()) {
      if (other.startsWith(prefix)) {
        found.set(path, { mode: "040000", type: "tree", sha: "", size: null });
        break;
      }
    }
  }
  return found;
}

/** The object types at `<commit>:<path>` for several paths at once ("missing" when there is nothing). */
export async function typesAt(git: RepoGit, commit: string, paths: string[]): Promise<Map<string, "blob" | "tree" | "commit" | "tag" | "missing">> {
  const result = new Map<string, "blob" | "tree" | "commit" | "tag" | "missing">();
  const unique = [...new Set(paths)];
  if (!unique.length) return result;
  // Paths cannot contain line breaks (cleanPath), so one name per line is unambiguous.
  const out = await git.git.text(["cat-file", "--batch-check=%(objecttype)"], { gitDir: git.gitDir, input: unique.map((path) => `${commit}:${path}\n`).join("") });
  const lines = out.split("\n");
  for (const [index, path] of unique.entries()) {
    const line = lines[index] ?? "missing";
    result.set(path, line === "blob" || line === "tree" || line === "commit" || line === "tag" ? line : "missing");
  }
  return result;
}

export interface TreeChange {
  path: string;
  /** The entry to put at the path; null removes it. */
  entry: { mode: string; sha: string } | null;
}

/**
 * The tree of `baseTree` (null: empty) with the changes applied. Putting a file where a directory is (or below a file)
 * replaces it, as git's index does; callers refuse such conflicts first when they are not meant to happen.
 */
export async function buildTree(git: RepoGit, baseTree: string | null, changes: TreeChange[]): Promise<string> {
  const index = join(git.gitDir, `git-mcp-index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await git.git.run(baseTree ? ["read-tree", "--end-of-options", baseTree] : ["read-tree", "--empty"], { gitDir: git.gitDir, env });
    if (changes.length) {
      const input = changes
        .map((change) => {
          if (change.entry && !SHA_PATTERN.test(change.entry.sha)) throw new Error("buildTree: entries need full object IDs");
          return `${change.entry ? `${change.entry.mode} ${change.entry.sha}` : `0 ${ZERO_SHA}`}\t${change.path}\0`;
        })
        .join("");
      await git.git.run(["update-index", "--replace", "-z", "--index-info"], { gitDir: git.gitDir, env, input });
    }
    return (await git.git.text(["write-tree"], { gitDir: git.gitDir, env })).trim();
  } finally {
    await rm(index, { force: true });
  }
}

/** The tree object of a commit. */
export async function treeOf(git: RepoGit, commit: string): Promise<string> {
  return (await git.git.text(["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`], { gitDir: git.gitDir })).trim();
}
