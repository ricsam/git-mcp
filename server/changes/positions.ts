/**
 * Inline comments: finding the commented line in a diff, capturing a few lines of context, and deciding whether a
 * comment still maps onto the current diff ("outdated").
 */
import type { DiffHunk, FileDiff } from "../../shared/types";
import { diff, type DiffOptions, mergeBase, type RepoGit } from "../git/read";
import type { AppContext } from "../http";
import { repoGit } from "../git/read";
import type { RepoRow } from "../repos-core";
import type { ChangeRow } from "./core";
import { branchTip } from "./gitops";

export type Side = "old" | "new";

const RELAXED = { maxFiles: 100_000, maxLines: 500_000, maxFileLines: 200_000, maxPatchBytes: 32 * 1024 * 1024 };

/** What a change currently adds up to: the diff goes from `base` (the merge base) to `head`. */
export interface Range {
  /** The target branch's current commit; null for merged changes and when the branch is gone. */
  targetSha: string | null;
  /** The merge base: where the diff starts. */
  base: string | null;
  head: string;
  /** Commits reachable from `head` but not from this one are the change's commits (the target tip, or the merge base). */
  exclude: string | null;
}

/**
 * Merged changes keep the diff they were merged with (stored merge base to head); open and closed ones are compared
 * with the target branch as it is now.
 */
export async function changeRange(ctx: AppContext, repo: RepoRow, change: ChangeRow): Promise<Range> {
  if (change.state === "merged") return { targetSha: null, base: change.base_sha, head: change.head_sha, exclude: change.base_sha };
  const r = repoGit(ctx.repos, repo.id);
  const targetSha = await branchTip(r, change.target_branch);
  const base = (targetSha ? await mergeBase(r, targetSha, change.head_sha) : null) ?? change.base_sha;
  return { targetSha, base, head: change.head_sha, exclude: targetSha ?? base };
}

/**
 * The diff of one file of base..head with its hunks. Renames are followed: the file is found by its new or old path
 * first, then diffed together with its counterpart. null when the file is not part of the change.
 */
export async function fileDiffFor(r: RepoGit, base: string | null, head: string, path: string, opts: Pick<DiffOptions, "ignoreWhitespace" | "context"> = {}): Promise<FileDiff | null> {
  const listing = await diff(r, base, head, { limits: { maxFiles: RELAXED.maxFiles, maxLines: 0 } });
  const entry = listing.files.find((f) => f.path === path || f.oldPath === path);
  if (!entry) return null;
  const paths = entry.oldPath !== entry.path ? [entry.oldPath, entry.path] : [entry.path];
  const result = await diff(r, base, head, { paths, limits: RELAXED, ...opts });
  return result.files.find((f) => f.path === entry.path) ?? null;
}

/** The hunk and line index of a line number on one side of a file's diff (context lines exist on both sides). */
export function locateLine(file: FileDiff, side: Side, line: number): { hunk: DiffHunk; index: number } | null {
  for (const hunk of file.hunks) {
    for (let index = 0; index < hunk.lines.length; index++) {
      const entry = hunk.lines[index]!;
      if (entry.type === "meta") continue;
      if ((side === "new" ? entry.newLine : entry.oldLine) === line) return { hunk, index };
    }
  }
  return null;
}

const PREFIX = { add: "+", del: "-", context: " ", meta: "" } as const;

/** The hunk header and up to `context` diff lines before the commented line, ending with it. */
export function hunkExcerpt(hunk: DiffHunk, index: number, context = 3): string {
  const lines = hunk.lines.slice(Math.max(0, index - context), index + 1).map((l) => (l.type === "meta" ? l.content : PREFIX[l.type] + l.content));
  return [hunk.header, ...lines].join("\n");
}

/** The content of the commented line (the last line of a captured excerpt, without its +/-/space prefix). */
export function excerptLine(excerpt: string | null): string | null {
  if (!excerpt) return null;
  const last = excerpt.split("\n").pop();
  return last === undefined ? null : last.slice(1);
}

/**
 * Where a line of the old version of a file is in the new version, or null when the change removed or rewrote it.
 * `hunks` must come from a diff without context lines (-U0).
 */
export function mapLine(hunks: DiffHunk[], line: number): number | null {
  let delta = 0;
  for (const hunk of hunks) {
    const start = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    const end = start + hunk.oldLines;
    if (line < start) break;
    if (line < end) return null;
    delta += hunk.newLines - hunk.oldLines;
  }
  return line + delta;
}

export interface StoredAnchor {
  path: string;
  side: Side;
  line: number;
  commitSha: string;
  diffHunk: string | null;
}

export interface AnchorState {
  outdated: boolean;
  /** The line in the current diff while the comment still maps onto it, otherwise the line it was written on. */
  line: number;
}

/**
 * What was worked out about an anchor never changes (it depends on commits only), so verdicts are remembered, up to a
 * bound. Results that came from a git failure are not remembered.
 */
const VERDICTS = new Map<string, AnchorState>();
const VERDICTS_MAX = 20_000;

function remember(key: string, state: AnchorState) {
  if (VERDICTS.size >= VERDICTS_MAX) VERDICTS.delete(VERDICTS.keys().next().value!);
  VERDICTS.set(key, state);
}

/** A git result that is either known, or could not be determined because git failed. */
type Known<T> = { value: T; failed: false } | { value: null; failed: true };

/** Decides for a batch of inline comments whether they still map onto the current diff, sharing the git work. */
export class OutdatedChecker {
  private files = new Map<string, Promise<Known<FileDiff | null>>>();
  private moves = new Map<string, Promise<Known<DiffHunk[]>>>();

  constructor(
    private r: RepoGit,
    private base: string | null,
    private head: string,
  ) {}

  private file(path: string): Promise<Known<FileDiff | null>> {
    let entry = this.files.get(path);
    if (!entry)
      this.files.set(
        path,
        (entry = fileDiffFor(this.r, this.base, this.head, path).then(
          (value): Known<FileDiff | null> => ({ value, failed: false }),
          (): Known<FileDiff | null> => ({ value: null, failed: true }),
        )),
      );
    return entry;
  }

  /** The changes a file went through between a commit and the head (no context lines). */
  private moved(commitSha: string, path: string): Promise<Known<DiffHunk[]>> {
    const key = `${commitSha}\0${path}`;
    let entry = this.moves.get(key);
    if (!entry)
      this.moves.set(
        key,
        (entry = diff(this.r, commitSha, this.head, { paths: [path], context: 0, limits: RELAXED }).then(
          (result): Known<DiffHunk[]> => ({ value: result.files.find((f) => f.path === path)?.hunks ?? [], failed: false }),
          (): Known<DiffHunk[]> => ({ value: null, failed: true }),
        )),
      );
    return entry;
  }

  async check(anchor: StoredAnchor): Promise<AnchorState> {
    if (anchor.commitSha === this.head) return { outdated: false, line: anchor.line };
    const key = [this.base ?? "", this.head, anchor.commitSha, anchor.path, anchor.side, anchor.line, anchor.diffHunk ?? ""].join("\0");
    const known = VERDICTS.get(key);
    if (known) return known;
    const { state, certain } = await this.compute(anchor);
    if (certain) remember(key, state);
    return state;
  }

  private async compute(anchor: StoredAnchor): Promise<{ state: AnchorState; certain: boolean }> {
    const stale = (certain: boolean) => ({ state: { outdated: true, line: anchor.line }, certain });
    const file = await this.file(anchor.path);
    if (file.failed) return stale(false);
    if (!file.value) return stale(true);
    if (anchor.side === "old") {
      // Old-side lines belong to the merge base, which does not move with the head: the line must still be shown, unchanged.
      const spot = locateLine(file.value, "old", anchor.line);
      if (!spot) return stale(true);
      const expected = excerptLine(anchor.diffHunk);
      if (expected !== null && spot.hunk.lines[spot.index]!.content !== expected) return stale(true);
      return { state: { outdated: false, line: anchor.line }, certain: true };
    }
    const moved = await this.moved(anchor.commitSha, anchor.path);
    if (moved.failed) return stale(false);
    const mapped = mapLine(moved.value, anchor.line);
    if (mapped === null || !locateLine(file.value, "new", mapped)) return stale(true);
    return { state: { outdated: false, line: mapped }, certain: true };
  }
}
