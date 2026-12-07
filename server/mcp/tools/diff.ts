/** Renders a DiffResult for a tool result: totals, overview and patches inside an untrusted block, and notes about what is missing. */
import type { DiffResult } from "../../../shared/types";
import { diffSummaryLine, fileOverviewLine, renderDiff } from "../render";
import { untrusted } from "../text";

/** At most this many characters of patches in one result. */
export const DIFF_CHARS = 60_000;

/** A rendered diff section: the totals, the overview and patches in an untrusted block, and the notes about what is missing. */
export function diffSection(diff: DiffResult, options: { lineNumbers?: boolean; patch?: boolean }): { lines: string[]; data: Record<string, unknown> } {
  const lines: string[] = [];
  const data = {
    stats: diff.stats,
    truncated: diff.truncated || diff.files.some((file) => file.truncated),
    files: diff.files.map((file) => ({ path: file.path, oldPath: file.oldPath !== file.path ? file.oldPath : undefined, status: file.status, additions: file.additions, deletions: file.deletions, binary: file.binary || undefined })),
  };
  if (diff.files.length === 0) return { lines: [`No file changes (${diffSummaryLine(diff)}).`], data };
  if (options.patch === false) {
    lines.push(diffSummaryLine(diff), untrusted(diff.files.map(fileOverviewLine).join("\n")));
    if (diff.truncated) lines.push("The server returns at most a limited number of files at once; the totals above count all of them. Narrow with path=<file or directory>.");
    return { lines, data };
  }
  const rendered = renderDiff(diff, { maxChars: DIFF_CHARS, lineNumbers: options.lineNumbers });
  lines.push(diffSummaryLine(diff));
  lines.push(untrusted(`${diff.files.map(fileOverviewLine).join("\n")}\n\n${rendered.patch}`.trimEnd()));
  if (options.lineNumbers)
    lines.push("Line numbers in the patch are for inline comments: on context and + lines they are line numbers in the new file (side=new); on - lines they are line numbers in the old file (side=old).");
  lines.push(...rendered.notes);
  return { lines, data };
}

