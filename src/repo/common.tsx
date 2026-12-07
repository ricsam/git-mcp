/**
 * Shared pieces of the repository pages.
 * Exports: RepoContext/useRepo (the loaded Repository + URL/API bases), encPath, webUrl helpers (treeUrl, blobUrl…),
 * useRefs (branches + tags for pickers), RefPicker, BranchPicker, PersonLine, CommitRow, CommitList, useResolve
 * (split a URL tail into ref + path), HighlightedLine, useHighlight, MarkdownEditor, Breadcrumbs, ShaLink.
 */
import { SafeText } from "../lib/unicode";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, GitBranch, Tag as TagIcon, Copy } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Branch, CombinedStatus, Commit, Page, PathResolution, Repository, Tag, GitPerson } from "../../shared/types";
import { api, repoPath } from "../lib/api";
import { cn, pluralize } from "../lib/format";
import { Avatar, Button, copyText, Input, RelativeTime, Skeleton, Textarea } from "../components/ui";
import { Markdown } from "../components/Markdown";
import { highlightLines, type HlToken } from "./highlight";
import { CommitStatusIcon, useCombinedStatuses } from "./statuses";

export interface RepoCtx {
  repo: Repository;
  /** "/owner/name" web base. */
  base: string;
  /** "/api/repos/owner/name" */
  apiBase: string;
}

export const RepoContext = createContext<RepoCtx | null>(null);
export function useRepo(): RepoCtx {
  const c = useContext(RepoContext);
  if (!c) throw new Error("useRepo outside RepoApp");
  return c;
}
export const makeCtx = (repo: Repository, owner: string, name: string): RepoCtx => ({ repo, base: `/${repo.fullName}`, apiBase: repoPath(owner, name) });

/** Encode each path segment, keep the slashes. */
export const encPath = (s: string) => s.split("/").map(encodeURIComponent).join("/");
const tail = (ref: string, path?: string) => encPath(ref) + (path ? `/${encPath(path)}` : "");
export const treeUrl = (base: string, ref: string, path = "") => `${base}/tree/${tail(ref, path)}`;
export const blobUrl = (base: string, ref: string, path: string) => `${base}/blob/${tail(ref, path)}`;
export const blameUrl = (base: string, ref: string, path: string) => `${base}/blame/${tail(ref, path)}`;
export const commitsUrl = (base: string, ref: string, path = "") => `${base}/commits/${tail(ref, path)}`;
export const commitUrl = (base: string, sha: string) => `${base}/commit/${sha}`;
export const rawUrl = (apiBase: string, ref: string, path: string, download = false) =>
  `${apiBase}/raw?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;

/** Split a URL tail ("feature/x/src/app.ts") into ref and path with GET /resolve. Empty tail: the default branch. */
export function useResolve(spec: string) {
  const { apiBase, repo } = useRepo();
  return useQuery({
    queryKey: ["resolve", apiBase, spec],
    queryFn: () => api.get<PathResolution>(`${apiBase}/resolve`, { query: { spec }, noAuthRedirect: true }),
    enabled: spec !== "" && !repo.empty,
    staleTime: 30_000,
  });
}

export function useBranches(apiBase: string, q = "", enabled = true) {
  return useQuery({
    queryKey: ["branches", apiBase, "picker", q],
    queryFn: () => api.get<Page<Branch>>(`${apiBase}/branches`, { query: { q, limit: 100 }, noAuthRedirect: true }),
    enabled,
    staleTime: 15_000,
  });
}
export function useTags(apiBase: string, enabled = true) {
  return useQuery({
    queryKey: ["tags", apiBase, "picker"],
    queryFn: () => api.get<Page<Tag>>(`${apiBase}/tags`, { query: { limit: 100 }, noAuthRedirect: true }),
    enabled,
    staleTime: 15_000,
  });
}

/** Branch/tag switcher popover with a filter. `onPick` gets the ref name. */
export function RefPicker({ current, onPick, apiBase, tags = true, label, className }: { current: string; onPick: (ref: string) => void; apiBase?: string; tags?: boolean; label?: string; className?: string }) {
  const ctx = useRepo();
  const base = apiBase ?? ctx.apiBase;
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"branches" | "tags">("branches");
  const [q, setQ] = useState("");
  const branches = useBranches(base, "", open);
  const tagList = useTags(base, open && tags);
  const items = (tab === "branches" ? branches.data?.items.map((b) => ({ name: b.name, isDefault: b.isDefault })) : tagList.data?.items.map((t) => ({ name: t.name, isDefault: false }))) ?? [];
  const filtered = items.filter((i) => i.name.toLowerCase().includes(q.toLowerCase()));
  const isSha = /^[0-9a-f]{40}$/.test(current);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button size="sm" className={cn("max-w-64", className)} aria-label={label ?? "Switch branch or tag"}>
          {tab === "tags" && !isSha ? <TagIcon /> : <GitBranch />}
          {label && <span className="text-muted">{label}</span>}
          <span className="truncate font-mono text-xs">{isSha ? current.slice(0, 7) : <SafeText text={current} />}</span>
          <ChevronDown className="text-muted" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={4} className="z-50 w-72 rounded-xl border border-line bg-panel p-2 shadow-pop">
          <Input autoFocus placeholder={tab === "branches" ? "Filter branches" : "Filter tags"} value={q} onChange={(e) => setQ(e.target.value)} className="h-8"
            onKeyDown={(e) => { if (e.key === "Enter" && filtered[0]) { onPick(filtered[0].name); setOpen(false); } }} />
          {tags && (
            <div className="mt-2 flex gap-1 border-b border-line text-xs">
              {(["branches", "tags"] as const).map((t) => (
                <button key={t} className={cn("-mb-px border-b-2 px-2 py-1 capitalize", tab === t ? "border-accent font-medium" : "border-transparent text-muted")} onClick={() => setTab(t)}>{t}</button>
              ))}
            </div>
          )}
          <ul className="mt-1 max-h-72 overflow-y-auto" role="listbox" aria-label={tab}>
            {(tab === "branches" ? branches.isLoading : tagList.isLoading) && <li className="p-2"><Skeleton className="h-4" /></li>}
            {filtered.map((i) => (
              <li key={i.name}>
                <button role="option" aria-selected={i.name === current} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-hover" onClick={() => { onPick(i.name); setOpen(false); }}>
                  <Check className={cn("size-3.5 shrink-0", i.name === current ? "opacity-100" : "opacity-0")} />
                  <span className="truncate font-mono text-xs"><SafeText text={i.name} /></span>
                  {i.isDefault && <span className="ml-auto rounded-full border border-line px-1.5 text-[10px] text-muted">default</span>}
                </button>
              </li>
            ))}
            {!filtered.length && !(branches.isLoading || tagList.isLoading) && <li className="px-2 py-2 text-xs text-muted">Nothing found</li>}
          </ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function PersonLine({ person, verb, className }: { person: GitPerson; verb?: string; className?: string }) {
  const label = person.user ? person.user.handle : person.name;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <Avatar name={person.user?.name ?? person.name} className="size-5 text-[9px]" />
      {person.user ? <Link to={`/${person.user.handle}`} className="font-medium hover:underline">{label}</Link> : <span className="font-medium" title={person.email}>{label}</span>}
      {verb && <span className="text-muted">{verb}</span>}
      <RelativeTime at={person.date} className="text-muted" />
    </span>
  );
}

export function ShaLink({ sha, className }: { sha: string; className?: string }) {
  const { base } = useRepo();
  return <Link to={commitUrl(base, sha)} className={cn("font-mono text-xs text-fg2 hover:text-accent hover:underline", className)}>{sha.slice(0, 7)}</Link>;
}

/** `webBase` links commits to another repository (e.g. the head fork of a cross-repository compare). `status`: its checks. */
export function CommitRow({ commit, browse = true, webBase, status }: { commit: Commit; browse?: boolean; webBase?: string; status?: CombinedStatus }) {
  const ctx = useRepo();
  const base = webBase ?? ctx.base;
  const [open, setOpen] = useState(false);
  return (
    <li className="flex items-start gap-3 px-4 py-3 hover:bg-subtle/60">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <Link to={commitUrl(base, commit.sha)} className="truncate text-sm font-medium hover:text-accent hover:underline">{commit.subject ? <SafeText text={commit.subject} /> : "(no message)"}</Link>
          {commit.body && <button className="rounded border border-line px-1 text-[10px] text-muted" aria-label="Show message" onClick={() => setOpen(!open)}>…</button>}
          <CommitStatusIcon status={status} />
        </div>
        {open && <pre className="mt-1 font-sans text-xs whitespace-pre-wrap text-fg2"><SafeText text={commit.body} /></pre>}
        <div className="mt-1 text-xs"><PersonLine person={commit.author} verb="committed" /></div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button className="rounded-md border border-line px-2 py-0.5 font-mono text-xs hover:bg-hover" title="Copy full SHA" onClick={() => copyText(commit.sha, "SHA copied")}>{commit.shortSha}<Copy className="ml-1 inline size-3 text-muted" /></button>
        {browse && <Link to={treeUrl(base, commit.sha)} className="rounded-md border border-line px-2 py-0.5 text-xs hover:bg-hover" title="Browse files at this commit">Browse</Link>}
      </div>
    </li>
  );
}

/** Commits grouped by day, each with its checks (statuses reported in this repository). */
export function CommitList({ commits, browse, webBase }: { commits: Commit[]; browse?: boolean; webBase?: string }) {
  const { apiBase } = useRepo();
  const statuses = useCombinedStatuses(apiBase, commits.map((c) => c.sha));
  const groups = useMemo(() => {
    const out: { day: string; items: Commit[] }[] = [];
    for (const c of commits) {
      const day = new Date(c.committer.date).toLocaleDateString(undefined, { dateStyle: "medium" });
      if (out.at(-1)?.day !== day) out.push({ day, items: [] });
      out.at(-1)!.items.push(c);
    }
    return out;
  }, [commits]);
  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <div key={g.day}>
          <h3 className="mb-1.5 text-xs font-medium text-muted">Commits on {g.day}</h3>
          <ul className="divide-y divide-line rounded-xl border border-line bg-panel">{g.items.map((c) => <CommitRow key={c.sha} commit={c} browse={browse} webBase={webBase} status={statuses.get(c.sha)} />)}</ul>
        </div>
      ))}
    </div>
  );
}

export function useCommitsPage(apiBase: string, ref: string, path: string) {
  return useInfiniteQuery({
    queryKey: ["commits", apiBase, ref, path],
    queryFn: ({ pageParam }) => api.get<Page<Commit>>(`${apiBase}/commits`, { query: { ref, path, cursor: pageParam, limit: 30 }, noAuthRedirect: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (l) => l.nextCursor ?? undefined,
  });
}

/** Highlight `code` lazily; plain lines until tokens arrive. */
export function useHighlight(code: string | null, lang: string | null): HlToken[][] | null {
  const [tokens, setTokens] = useState<HlToken[][] | null>(null);
  useEffect(() => {
    setTokens(null);
    if (code === null || !lang) return;
    let live = true;
    highlightLines(code, lang).then((t) => live && setTokens(t));
    return () => { live = false; };
  }, [code, lang]);
  return tokens;
}

export function HighlightedLine({ tokens, text }: { tokens?: HlToken[] | null; text: string }) {
  if (!tokens) return <SafeText text={text} />;
  return (
    <>
      {tokens.map((t, i) => (
        <span key={i} className="hl" style={{ color: t.color, ["--hl-dark" as string]: t.dark, fontStyle: t.fontStyle && t.fontStyle & 1 ? "italic" : undefined }}><SafeText text={t.content} /></span>
      ))}
    </>
  );
}

/** Breadcrumbs: repo / dir / dir / file, each linking to the tree. */
export function Breadcrumbs({ ref_, path, last }: { ref_: string; path: string; last?: "blob" | "tree" }) {
  const { base, repo } = useRepo();
  const parts = path ? path.split("/") : [];
  return (
    <nav aria-label="Breadcrumbs" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
      <Link to={treeUrl(base, ref_)} className="font-semibold text-accent hover:underline">{repo.name}</Link>
      {parts.map((p, i) => {
        const sub = parts.slice(0, i + 1).join("/");
        const isLast = i === parts.length - 1;
        return (
          <span key={sub} className="flex items-center gap-1">
            <span className="text-muted">/</span>
            {isLast ? <span className="font-semibold"><SafeText text={p} /></span> : <Link to={last === "blob" || !isLast ? treeUrl(base, ref_, sub) : "#"} className="text-accent hover:underline"><SafeText text={p} /></Link>}
          </span>
        );
      })}
    </nav>
  );
}

/** Write/Preview Markdown textarea. */
export function MarkdownEditor({ value, onChange, placeholder, rows = 5, autoFocus, label = "Comment" }: { value: string; onChange: (v: string) => void; placeholder?: string; rows?: number; autoFocus?: boolean; label?: string }) {
  const [preview, setPreview] = useState(false);
  return (
    <div className="rounded-lg border border-line bg-panel">
      <div className="flex gap-1 border-b border-line px-2 pt-1 text-xs">
        {[false, true].map((p) => (
          <button key={String(p)} type="button" className={cn("-mb-px border-b-2 px-2 py-1.5", preview === p ? "border-accent font-medium" : "border-transparent text-muted")} onClick={() => setPreview(p)}>{p ? "Preview" : "Write"}</button>
        ))}
      </div>
      {preview ? (
        <div className="min-h-24 p-3">{value.trim() ? <Markdown>{value}</Markdown> : <p className="text-sm text-muted">Nothing to preview</p>}</div>
      ) : (
        <Textarea aria-label={label} className="rounded-t-none border-0 focus:ring-0" rows={rows} value={value} autoFocus={autoFocus} placeholder={placeholder ?? "Markdown supported"} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );
}

export function Section({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("mx-auto w-full max-w-6xl px-4 py-5 sm:px-6", className)}>{children}</div>;
}

export const countLabel = (n: number, w: string) => pluralize(n, w);
