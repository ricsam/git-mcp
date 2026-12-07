/**
 * The diff viewer shared by commit, compare and merge/pull request pages.
 * Exports: DiffViewer({ diff, loadFile?, whitespace?, onWhitespace?, lineExtras?, onLineComment?, fileHref? }),
 * DiffSide, useDiffPrefs.
 * lineExtras(path, side, line) renders below a diff line (comment threads, composers); onLineComment adds a "+" button.
 */
import { BidiWarning, hasBidi, SafeText } from "../lib/unicode";
import { ChevronDown, ChevronRight, FileDiff as FileDiffIcon, Plus, Columns2, Rows3, FileText } from "lucide-react";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { DiffLine, DiffResult, FileDiff } from "../../shared/types";
import { cn, pluralize } from "../lib/format";
import { Button, Checkbox, Spinner } from "../components/ui";

export type DiffSide = "old" | "new";

const LS_KEY = "gm.diff.mode";
export function useDiffPrefs() {
  const [mode, setModeState] = useState<"unified" | "split">(() => (localStorage.getItem(LS_KEY) === "split" ? "split" : "unified"));
  const setMode = (m: "unified" | "split") => { localStorage.setItem(LS_KEY, m); setModeState(m); };
  return { mode, setMode };
}

export interface DiffViewerProps {
  diff: DiffResult;
  /** Fetch a truncated file's full diff (?path=). */
  loadFile?: (path: string) => Promise<FileDiff | undefined>;
  whitespace?: boolean;
  onWhitespace?: (ignore: boolean) => void;
  lineExtras?: (path: string, side: DiffSide, line: number) => ReactNode;
  onLineComment?: (path: string, side: DiffSide, line: number) => void;
  /** Link to view a file at the head ("View file"). */
  fileHref?: (f: FileDiff) => string | null;
  /** Per-file count badge (e.g. comments). */
  fileBadge?: (path: string) => ReactNode;
}

const sideOf = (l: DiffLine): { side: DiffSide; line: number } | null =>
  l.type === "del" ? { side: "old", line: l.oldLine! } : l.type === "add" || l.type === "context" ? { side: "new", line: l.newLine! } : null;

const STATUS: Record<FileDiff["status"], string> = { added: "Added", modified: "Modified", deleted: "Deleted", renamed: "Renamed", copied: "Copied", type_changed: "Type changed" };

export function DiffViewer(props: DiffViewerProps) {
  const { diff, whitespace, onWhitespace } = props;
  const { mode, setMode } = useDiffPrefs();
  const [showList, setShowList] = useState(diff.files.length > 1);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <button className="flex items-center gap-1 text-fg2 hover:text-fg" onClick={() => setShowList(!showList)}>
          {showList ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
          {pluralize(diff.stats.files, "file")} changed
        </button>
        <span className="text-success">+{diff.stats.additions}</span>
        <span className="text-danger">−{diff.stats.deletions}</span>
        <div className="ml-auto flex items-center gap-3">
          {onWhitespace && <Checkbox checked={!!whitespace} onChange={onWhitespace} label={<span className="text-xs">Hide whitespace</span>} />}
          <div className="flex rounded-lg border border-line text-xs">
            <button aria-pressed={mode === "unified"} className={cn("flex items-center gap-1 px-2 py-1", mode === "unified" && "bg-selected text-accent")} onClick={() => setMode("unified")}><Rows3 className="size-3.5" />Unified</button>
            <button aria-pressed={mode === "split"} className={cn("flex items-center gap-1 px-2 py-1", mode === "split" && "bg-selected text-accent")} onClick={() => setMode("split")}><Columns2 className="size-3.5" />Split</button>
          </div>
        </div>
      </div>
      {showList && (
        <ul className="rounded-xl border border-line bg-panel py-1 text-sm">
          {diff.files.map((f) => (
            <li key={f.path}>
              <a href={`#diff-${encodeURIComponent(f.path)}`} className="flex items-center gap-2 px-3 py-1 hover:bg-hover">
                <FileText className="size-3.5 text-muted" />
                <span className="truncate font-mono text-xs">{f.oldPath !== f.path ? <><SafeText text={f.oldPath} /> → <SafeText text={f.path} /></> : <SafeText text={f.path} />}</span>
                <span className="ml-auto text-xs text-success">+{f.additions}</span>
                <span className="text-xs text-danger">−{f.deletions}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {diff.truncated && <p className="rounded-lg bg-warn-surface px-3 py-2 text-xs text-warn">This diff has more files than can be shown; {pluralize(diff.stats.files - diff.files.length, "file")} left out.</p>}
      {diff.files.map((f) => <FileBlock key={`${f.oldPath}:${f.path}`} file={f} mode={mode} {...props} />)}
      {!diff.files.length && <p className="rounded-xl border border-line bg-panel p-6 text-center text-sm text-muted">No changes.</p>}
    </div>
  );
}

function FileBlock({ file: initial, mode, loadFile, lineExtras, onLineComment, fileHref, fileBadge }: DiffViewerProps & { file: FileDiff; mode: "unified" | "split" }) {
  const [file, setFile] = useState(initial);
  const [open, setOpen] = useState(!(initial.status === "deleted" && initial.deletions > 400));
  const [loading, setLoading] = useState(false);
  useEffect(() => setFile(initial), [initial]);
  const href = fileHref?.(file);
  const fileHasBidi = useMemo(() => file.hunks.some((h) => h.lines.some((l) => hasBidi(l.content))), [file]);
  const modeChange = file.oldMode && file.newMode && file.oldMode !== file.newMode ? `${file.oldMode} → ${file.newMode}` : null;
  return (
    <section id={`diff-${encodeURIComponent(file.path)}`} className="scroll-mt-16 overflow-hidden rounded-xl border border-line bg-panel" aria-label={file.path}>
      <header className="sticky top-0 z-[1] flex flex-wrap items-center gap-2 border-b border-line bg-subtle px-3 py-2 text-sm">
        <button aria-label={open ? "Collapse file" : "Expand file"} onClick={() => setOpen(!open)} className="text-muted hover:text-fg">{open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</button>
        <span className="font-mono text-xs break-all">{file.oldPath !== file.path ? <><SafeText text={file.oldPath} /> <span className="text-muted">→</span> <SafeText text={file.path} /></> : <SafeText text={file.path} />}</span>
        {file.status !== "modified" && <span className="rounded-full border border-line px-1.5 text-[10px] text-muted">{STATUS[file.status]}{file.similarity !== null && file.status === "renamed" ? ` ${file.similarity}%` : ""}</span>}
        {modeChange && <span className="rounded-full border border-line px-1.5 font-mono text-[10px] text-muted" title="File mode changed">{modeChange}</span>}
        {fileBadge?.(file.path)}
        <span className="ml-auto text-xs text-success">+{file.additions}</span>
        <span className="text-xs text-danger">−{file.deletions}</span>
        {href && <Link to={href} className="text-xs text-accent hover:underline">View file</Link>}
      </header>
      {open && fileHasBidi && <BidiWarning />}
      {open && (
        file.binary ? <p className="p-4 text-sm text-muted">Binary file not shown.</p>
        : file.truncated ? (
          <div className="flex items-center gap-3 p-4 text-sm text-muted">
            This diff is large and was not loaded.
            {loadFile && <Button size="sm" loading={loading} onClick={async () => { setLoading(true); try { const f = await loadFile(file.path); if (f) setFile(f); } finally { setLoading(false); } }}>Load diff</Button>}
          </div>
        ) : !file.hunks.length ? <p className="p-4 text-sm text-muted">{file.oldPath !== file.path ? "File renamed without changes." : modeChange ? "Only the file mode changed." : "Empty file."}</p>
        : mode === "split" ? <SplitTable file={file} lineExtras={lineExtras} onLineComment={onLineComment} />
        : <UnifiedTable file={file} lineExtras={lineExtras} onLineComment={onLineComment} />
      )}
    </section>
  );
}

const rowTone = (t: DiffLine["type"] | undefined) => (t === "add" ? "bg-success-surface" : t === "del" ? "bg-danger-surface" : "");
const prefix = (t: DiffLine["type"]) => (t === "add" ? "+" : t === "del" ? "-" : t === "meta" ? "" : " ");

/** The button that last opened a line comment form, so cancelling can return focus to it. */
let lastTrigger: HTMLButtonElement | null = null;
export function restoreCommentFocus() {
  const b = lastTrigger;
  lastTrigger = null;
  if (b?.isConnected) requestAnimationFrame(() => b.focus());
}

function CommentButton({ onClick, path, side, line }: { onClick: () => void; path: string; side: DiffSide; line: number }) {
  return (
    <button
      type="button"
      aria-label={`Comment on ${side === "old" ? "old " : ""}line ${line} of ${path}`}
      onClick={(e) => { lastTrigger = e.currentTarget; onClick(); }}
      className="absolute top-0 -left-0.5 flex size-5 items-center justify-center rounded bg-accent-solid text-white opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent [@media(hover:none)]:opacity-60"
    >
      <Plus className="size-3.5" />
    </button>
  );
}

type Extras = Pick<DiffViewerProps, "lineExtras" | "onLineComment">;

function UnifiedTable({ file, lineExtras, onLineComment }: Extras & { file: FileDiff }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full font-mono text-[12.5px] leading-5">
        <tbody>
          {file.hunks.map((h, hi) => (
            <Fragment key={hi}>
              <tr className="bg-selected/40 text-muted"><td colSpan={3} className="px-3 py-1 text-xs">{h.header}</td></tr>
              {h.lines.map((l, li) => {
                const pos = sideOf(l);
                const extras = pos && lineExtras?.(file.path, pos.side, pos.line);
                return (
                  <Fragment key={li}>
                    <tr className={cn("group", rowTone(l.type))} data-side={pos?.side} data-line={pos?.line}>
                      <td className="w-1 px-2 text-right text-muted select-none">{l.oldLine ?? ""}</td>
                      <td className="relative w-1 px-2 text-right text-muted select-none">
                        {pos && onLineComment && <CommentButton path={file.path} side={pos.side} line={pos.line} onClick={() => onLineComment(file.path, pos.side, pos.line)} />}
                        {l.newLine ?? ""}
                      </td>
                      <td className={cn("pr-4 whitespace-pre", l.type === "meta" && "text-muted italic")}>{prefix(l.type)}<SafeText text={l.content} /></td>
                    </tr>
                    {extras && <tr><td colSpan={3} className="border-y border-line bg-page p-2 font-sans">{extras}</td></tr>}
                  </Fragment>
                );
              })}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface SplitRow { left: DiffLine | null; right: DiffLine | null }

function splitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.type === "del") { if (adds.length) flush(); dels.push(l); }
    else if (l.type === "add") adds.push(l);
    else { flush(); rows.push({ left: l, right: l }); }
  }
  flush();
  return rows;
}

function SplitTable({ file, lineExtras, onLineComment }: Extras & { file: FileDiff }) {
  const hunks = useMemo(() => file.hunks.map((h) => ({ header: h.header, rows: splitRows(h.lines) })), [file]);
  const cell = (l: DiffLine | null, which: "left" | "right") => {
    if (!l) return <><td className="w-1 bg-subtle" /><td className="bg-subtle" /></>;
    const num = which === "left" ? l.oldLine : l.newLine;
    const pos: { side: DiffSide; line: number } | null = l.type === "meta" ? null : which === "left" ? (l.type === "context" ? { side: "new", line: l.newLine! } : { side: "old", line: l.oldLine! }) : { side: "new", line: l.newLine! };
    const tone = l.type === "context" ? "" : rowTone(l.type);
    return (
      <>
        <td className={cn("relative w-1 px-2 text-right text-muted select-none", tone)}>
          {pos && onLineComment && (which === "right" || l.type === "del") && <CommentButton path={file.path} side={pos.side} line={pos.line} onClick={() => onLineComment(file.path, pos.side, pos.line)} />}
          {num ?? ""}
        </td>
        <td className={cn("w-1/2 max-w-0 pr-3 whitespace-pre-wrap break-all", tone, l.type === "meta" && "text-muted italic")}><SafeText text={l.content} /></td>
      </>
    );
  };
  return (
    <div className="overflow-x-auto">
      <table className="w-full table-fixed font-mono text-[12.5px] leading-5">
        <colgroup><col className="w-12" /><col /><col className="w-12" /><col /></colgroup>
        <tbody>
          {hunks.map((h, hi) => (
            <Fragment key={hi}>
              <tr className="bg-selected/40 text-muted"><td colSpan={4} className="px-3 py-1 text-xs">{h.header}</td></tr>
              {h.rows.map((r, ri) => {
                const keys: { side: DiffSide; line: number }[] = [];
                if (r.left && r.left.type === "del") keys.push({ side: "old", line: r.left.oldLine! });
                if (r.right && r.right.type !== "meta") keys.push({ side: "new", line: r.right.newLine! });
                const extras = lineExtras ? keys.map((k) => lineExtras(file.path, k.side, k.line)).filter(Boolean) : [];
                return (
                  <Fragment key={ri}>
                    <tr className="group">{cell(r.left, "left")}{cell(r.right, "right")}</tr>
                    {extras.length > 0 && <tr><td colSpan={4} className="border-y border-line bg-page p-2 font-sans">{extras}</td></tr>}
                  </Fragment>
                );
              })}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DiffLoading() {
  return <div className="flex items-center gap-2 rounded-xl border border-line bg-panel p-6 text-sm text-muted"><Spinner className="size-4" />Loading diff…<FileDiffIcon className="hidden" /></div>;
}
