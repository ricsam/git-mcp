/**
 * Code browsing: CodePage (tree + README + empty state), FilePage (blob view), BlamePage.
 * Exports also useRefPath (URL tail → ref + path) and CodeLines.
 */
import { BidiWarning, hasBidi, SafeText } from "../lib/unicode";
import { useQuery } from "@tanstack/react-query";
import { FileCode2, FileText, Folder, FolderGit2, History, Link2, Download, FileImage, Eye, Code, Users } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import type { BlameResponse, BlobResponse, Commit, TreeEntry, TreeResponse } from "../../shared/types";
import { api, ApiError } from "../lib/api";
import { cn, formatBytes, pluralize } from "../lib/format";
import { useConfig } from "../lib/queries";
import { Button, CodeBlock, EmptyState, ErrorState, RelativeTime, Skeleton } from "../components/ui";
import { Markdown } from "../components/Markdown";
import { NotFound } from "../components/NotFound";
import { sshCloneUrls } from "../pages/connect";
import { languageFor } from "./highlight";
import { blameUrl, blobUrl, Breadcrumbs, commitsUrl, commitUrl, encPath, HighlightedLine, PersonLine, rawUrl, RefPicker, Section, treeUrl, useHighlight, useRepo, useResolve } from "./common";
import { CommitStatusIcon, useCombinedStatuses } from "./statuses";

/** Resolve the URL tail after /tree/, /blob/, /blame/ or /commits/ into a ref and a path. */
export function useRefPath() {
  const { repo } = useRepo();
  const tail = useParams()["*"] ?? "";
  const res = useResolve(tail);
  if (!tail) return { ref: repo.defaultBranch, path: "", type: "tree" as const, loading: false, error: null as unknown };
  return { ref: res.data?.ref.name ?? "", path: res.data?.path ?? "", type: res.data?.type ?? null, loading: res.isLoading, error: res.error as unknown };
}

const isEmptyErr = (e: unknown) => e instanceof ApiError && e.status === 404 && !!(e.details as { empty?: boolean } | undefined)?.empty;

export function CodePage() {
  const { repo, base, apiBase } = useRepo();
  const { ref, path, type, loading, error } = useRefPath();
  const navigate = useNavigate();
  const tree = useQuery({
    queryKey: ["tree", apiBase, ref, path],
    queryFn: () => api.get<TreeResponse>(`${apiBase}/tree`, { query: { ref, path }, noAuthRedirect: true }),
    enabled: !!ref && !loading && type === "tree" && !repo.empty,
  });
  if (repo.empty || isEmptyErr(tree.error)) return <EmptyRepo />;
  if (loading) return <Section><TreeSkeleton /></Section>;
  if (error) return error instanceof ApiError && error.status === 404 ? <NotFound /> : <ErrorState error={error} />;
  if (type === "blob" || type === "symlink") return <Navigate to={blobUrl(base, ref, path)} replace />;
  if (type === null) return <NotFound />;
  return (
    <Section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <RefPicker current={ref} onPick={(r) => navigate(treeUrl(base, r, path))} />
        <Breadcrumbs ref_={ref} path={path} />
        <div className="ml-auto flex gap-2 text-sm">
          {!path && <>
            <Link to={`${base}/branches`} className="text-fg2 hover:text-accent">{pluralize(repo.branchCount, "branch", "branches")}</Link>
            <Link to={`${base}/tags`} className="text-fg2 hover:text-accent">{pluralize(repo.tagCount, "tag")}</Link>
            {repo.forkCount > 0 && <Link to={`${base}/forks`} className="text-fg2 hover:text-accent">{pluralize(repo.forkCount, "fork")}</Link>}
            <Link to={`${base}/compare`} className="text-fg2 hover:text-accent">Compare</Link>
          </>}
        </div>
      </div>
      {!path && repo.description && <p className="text-sm text-fg2"><SafeText text={repo.description} /></p>}
      <LatestCommit ref_={ref} path={path} />
      {tree.isLoading ? <TreeSkeleton /> : tree.error ? (tree.error instanceof ApiError && tree.error.status === 404 ? <NotFound /> : <ErrorState error={tree.error} />) : tree.data && (
        <>
          <TreeTable data={tree.data} refName={ref} />
          {tree.data.readme && <Readme refName={ref} path={tree.data.readme.path} name={tree.data.readme.name} />}
        </>
      )}
    </Section>
  );
}

function TreeSkeleton() {
  return <div className="space-y-2 rounded-xl border border-line bg-panel p-4">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-5" />)}</div>;
}

function LatestCommit({ ref_, path }: { ref_: string; path: string }) {
  const { apiBase, base } = useRepo();
  const q = useQuery({
    queryKey: ["latest-commit", apiBase, ref_, path],
    queryFn: () => api.get<{ items: Commit[] }>(`${apiBase}/commits`, { query: { ref: ref_, path, limit: 1 }, noAuthRedirect: true }),
    enabled: !!ref_,
  });
  const c = q.data?.items[0];
  const statuses = useCombinedStatuses(apiBase, c ? [c.sha] : []);
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-subtle px-4 py-2.5 text-sm">
      {c ? (
        <>
          <PersonLine person={c.author} />
          <Link to={commitUrl(base, c.sha)} className="min-w-0 flex-1 truncate text-fg2 hover:text-accent hover:underline"><SafeText text={c.subject} /></Link>
          <CommitStatusIcon status={statuses.get(c.sha)} />
          <Link to={commitUrl(base, c.sha)} className="font-mono text-xs text-muted">{c.shortSha}</Link>
          <Link to={commitsUrl(base, ref_, path)} className="flex items-center gap-1 text-xs text-fg2 hover:text-accent"><History className="size-3.5" />History</Link>
        </>
      ) : <Skeleton className="h-5 w-2/3" />}
    </div>
  );
}

const ICONS: Record<TreeEntry["type"], typeof Folder> = { tree: Folder, blob: FileText, symlink: Link2, submodule: FolderGit2 };

function TreeTable({ data, refName }: { data: TreeResponse; refName: string }) {
  const { base, apiBase } = useRepo();
  const entries = useMemo(() => [...data.entries].sort((a, b) => (a.type === "tree") === (b.type === "tree") ? a.name.localeCompare(b.name) : a.type === "tree" ? -1 : 1), [data.entries]);
  const commits = useQuery({
    queryKey: ["tree-commits", apiBase, refName, data.path],
    queryFn: () => api.get<{ entries: { path: string; commit: Commit }[] }>(`${apiBase}/tree-commits`, { query: { ref: refName, path: data.path }, noAuthRedirect: true }),
    staleTime: 60_000,
  });
  const byPath = useMemo(() => new Map(commits.data?.entries.map((e) => [e.path, e.commit])), [commits.data]);
  const parent = data.path.includes("/") ? data.path.slice(0, data.path.lastIndexOf("/")) : "";
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-panel">
      <table className="w-full text-sm">
        <tbody className="divide-y divide-line">
          {data.path && (
            <tr className="hover:bg-subtle/60"><td colSpan={3} className="px-4 py-2"><Link to={treeUrl(base, refName, parent)} className="text-accent">..</Link></td></tr>
          )}
          {entries.map((e) => {
            const Icon = e.type === "blob" && /\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i.test(e.name) ? FileImage : e.type === "blob" && languageFor(e.name) ? FileCode2 : ICONS[e.type];
            const c = byPath.get(e.path);
            const to = e.type === "tree" ? treeUrl(base, refName, e.path) : blobUrl(base, refName, e.path);
            return (
              <tr key={e.path} className="hover:bg-subtle/60">
                <td className="w-[40%] max-w-0 px-4 py-2">
                  <span className="flex items-center gap-2">
                    <Icon className={cn("size-4 shrink-0", e.type === "tree" ? "text-accent" : "text-muted")} />
                    {e.type === "submodule" ? <span className="truncate"><SafeText text={e.name} /> <span className="text-xs text-muted">@ {e.sha.slice(0, 7)}</span></span> : <Link to={to} className="truncate hover:text-accent hover:underline"><SafeText text={e.name} /></Link>}
                  </span>
                </td>
                <td className="max-w-0 truncate px-2 py-2 text-fg2">
                  {c ? <Link to={commitUrl(base, c.sha)} className="hover:text-accent hover:underline"><SafeText text={c.subject} /></Link> : commits.isLoading ? <Skeleton className="h-4 w-48" /> : null}
                </td>
                <td className="w-28 px-4 py-2 text-right text-xs whitespace-nowrap text-muted">{c && <RelativeTime at={c.committer.date} />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!entries.length && <p className="p-4 text-sm text-muted">This directory is empty.</p>}
    </div>
  );
}

/** Resolve relative links/images in rendered Markdown against the file's directory. */
export function useMarkdownLinks(refName: string, filePath: string) {
  const { base, apiBase } = useRepo();
  const dir = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";
  const resolve = (href: string) => {
    const [p, hash] = href.split("#", 2);
    const parts = (p!.startsWith("/") ? [] : dir ? dir.split("/") : []);
    for (const seg of p!.replace(/^\//, "").split("/")) {
      if (seg === "..") parts.pop();
      else if (seg && seg !== ".") parts.push(decodeURIComponent(seg));
    }
    return { path: parts.join("/"), hash };
  };
  const isRelative = (u: string) => !!u && !/^[a-z][a-z0-9+.-]*:/i.test(u) && !u.startsWith("//") && !u.startsWith("#");
  return {
    transformLink: (href: string) => {
      if (!isRelative(href)) return href;
      const { path, hash } = resolve(href);
      return blobUrl(base, refName, path) + (hash ? `#${hash}` : "");
    },
    transformImage: (src: string) => (isRelative(src) ? rawUrl(apiBase, refName, resolve(src).path) : src),
  };
}

function Readme({ refName, path, name }: { refName: string; path: string; name: string }) {
  const { apiBase, base } = useRepo();
  const q = useQuery({
    queryKey: ["blob", apiBase, refName, path],
    queryFn: () => api.get<BlobResponse>(`${apiBase}/blob`, { query: { ref: refName, path }, noAuthRedirect: true }),
  });
  const links = useMarkdownLinks(refName, path);
  const md = /\.(md|markdown)$/i.test(name);
  return (
    <div className="rounded-xl border border-line bg-panel" id="readme">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5 text-sm font-medium"><FileText className="size-4 text-muted" /><Link to={blobUrl(base, refName, path)} className="hover:underline"><SafeText text={name} /></Link></div>
      <div className="p-6">
        {q.isLoading ? <Skeleton className="h-24" /> : q.data?.content == null ? <p className="text-sm text-muted">README cannot be shown.</p> : md ? <Markdown {...links}>{q.data.content}</Markdown> : <pre className="font-mono text-[13px] whitespace-pre-wrap">{q.data.content}</pre>}
      </div>
    </div>
  );
}

function EmptyRepo() {
  const { repo } = useRepo();
  const ssh = useConfig().data?.ssh;
  const sshUrl = ssh ? (sshCloneUrls(ssh, repo.fullName).scp ?? sshCloneUrls(ssh, repo.fullName).url) : repo.cloneUrls.ssh;
  const snippet = (url: string) => `git remote add origin ${url}\ngit push -u origin ${repo.defaultBranch}`;
  const fresh = (url: string) => `git init -b ${repo.defaultBranch}\necho "# ${repo.name}" > README.md\ngit add README.md\ngit commit -m "Initial commit"\n${snippet(url)}`;
  return (
    <Section className="max-w-3xl space-y-5">
      <EmptyState icon={<FolderGit2 />} title="This repository is empty">
        {repo.permissions.push ? "Push an existing repository, or start a new one from the command line." : "Nothing has been pushed yet."}
      </EmptyState>
      {repo.permissions.push && (
        <div className="space-y-3">
          <CodeBlock label="Push an existing repository (HTTPS)" code={snippet(repo.cloneUrls.https)} />
          {sshUrl && <CodeBlock label="Push an existing repository (SSH)" code={snippet(sshUrl)} />}
          <CodeBlock label="Create a new repository on the command line" code={fresh(repo.cloneUrls.https)} />
          <p className="text-xs text-muted">HTTPS asks for a password: use a personal access token from <Link className="text-accent hover:underline" to="/connect">Connect</Link>.</p>
        </div>
      )}
    </Section>
  );
}

/** Parse "#L10" or "#L10-L20". */
function parseRange(hash: string): [number, number] | null {
  const m = /^#L(\d+)(?:-L(\d+))?$/.exec(hash);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return [Math.min(a, b), Math.max(a, b)];
}

/** Line-numbered code with highlighting and linkable ranges (click a number; shift-click extends). */
export function CodeLines({ text, path }: { text: string; path: string }) {
  const lines = useMemo(() => {
    const l = text.split("\n");
    if (l.length > 1 && l.at(-1) === "") l.pop();
    return l;
  }, [text]);
  const tokens = useHighlight(text, languageFor(path));
  const loc = useLocation();
  const navigate = useNavigate();
  const range = parseRange(loc.hash);
  useEffect(() => {
    if (range) document.getElementById(`L${range[0]}`)?.scrollIntoView({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  const click = (n: number, shift: boolean) => {
    const hash = shift && range ? `#L${Math.min(range[0], n)}-L${Math.max(range[0], n)}` : `#L${n}`;
    navigate({ hash }, { replace: true });
  };
  return (
    <div className="overflow-x-auto">
      <table className="code-table w-full font-mono text-[12.5px] leading-5">
        <tbody>
          {lines.map((line, i) => {
            const n = i + 1;
            const hl = range && n >= range[0] && n <= range[1];
            return (
              <tr key={i} id={`L${n}`} className={cn(hl && "line-hl")}>
                <td className="ln w-1 cursor-pointer px-3 text-right align-top text-muted hover:text-fg" onClick={(e) => click(n, e.shiftKey)}>{n}</td>
                <td className="pr-4 whitespace-pre"><HighlightedLine tokens={tokens?.[i]} text={line} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const IMAGE = /\.(png|jpe?g|gif|webp|ico|bmp|avif)$/i;

export function FilePage() {
  const { base, apiBase } = useRepo();
  const { ref, path, type, loading, error } = useRefPath();
  const navigate = useNavigate();
  const [mdSource, setMdSource] = useState(false);
  const blob = useQuery({
    queryKey: ["blob", apiBase, ref, path],
    queryFn: () => api.get<BlobResponse>(`${apiBase}/blob`, { query: { ref, path }, noAuthRedirect: true }),
    enabled: !!ref && !!path && (type === "blob" || type === "symlink"),
  });
  const links = useMarkdownLinks(ref, path);
  if (loading) return <Section><TreeSkeleton /></Section>;
  if (error) return error instanceof ApiError && error.status === 404 ? <NotFound /> : <ErrorState error={error} />;
  if (type === "tree") return <Navigate to={treeUrl(base, ref, path)} replace />;
  if (type === null || !path) return <NotFound />;
  const b = blob.data;
  const isMd = /\.(md|markdown|mdx)$/i.test(path);
  const lineCount = b?.content ? b.content.split("\n").length - (b.content.endsWith("\n") ? 1 : 0) : 0;
  return (
    <Section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <RefPicker current={ref} onPick={(r) => navigate(blobUrl(base, r, path))} />
        <Breadcrumbs ref_={ref} path={path} last="blob" />
      </div>
      <LatestCommit ref_={ref} path={path} />
      <div className="overflow-hidden rounded-xl border border-line bg-panel">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-xs text-muted">
          {b && <span>{b.content !== null && !b.binary ? `${pluralize(lineCount, "line")} · ` : ""}{formatBytes(b.size)}</span>}
          {isMd && b?.content != null && (
            <div className="flex rounded-lg border border-line">
              <button className={cn("flex items-center gap-1 px-2 py-1", !mdSource && "bg-selected text-accent")} onClick={() => setMdSource(false)}><Eye className="size-3.5" />Preview</button>
              <button className={cn("flex items-center gap-1 px-2 py-1", mdSource && "bg-selected text-accent")} onClick={() => setMdSource(true)}><Code className="size-3.5" />Code</button>
            </div>
          )}
          <div className="ml-auto flex flex-wrap gap-1.5">
            <a href={rawUrl(apiBase, ref, path)} target="_blank" rel="noopener noreferrer"><Button size="sm">Raw</Button></a>
            <a href={rawUrl(apiBase, ref, path, true)}><Button size="sm" aria-label="Download"><Download /></Button></a>
            <Link to={blameUrl(base, ref, path)}><Button size="sm"><Users />Blame</Button></Link>
            <Link to={commitsUrl(base, ref, path)}><Button size="sm"><History />History</Button></Link>
          </div>
        </div>
        {blob.isLoading ? <div className="space-y-2 p-4">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-4" />)}</div>
          : blob.error ? <ErrorState error={blob.error} />
          : b && (
            b.symlinkTarget !== null ? <p className="p-4 text-sm">Symbolic link to <span className="font-mono">{b.symlinkTarget}</span></p>
            : b.lfs ? <div className="p-6 text-sm text-fg2">Stored with Git LFS ({formatBytes(b.lfs.size)}, object <span className="font-mono text-xs">{b.lfs.oid.slice(0, 12)}</span>). The LFS object is not stored on this server; the pointer is shown below.<pre className="mt-3 rounded-lg bg-subtle p-3 font-mono text-xs">{b.content}</pre></div>
            : IMAGE.test(path) ? <div className="flex justify-center bg-subtle p-6"><img src={rawUrl(apiBase, ref, path)} alt={path} className="max-h-[70vh] max-w-full" /></div>
            : b.binary ? <EmptyState title="Binary file" action={<a href={rawUrl(apiBase, ref, path, true)}><Button><Download />Download</Button></a>}>{formatBytes(b.size)}; it cannot be shown as text.</EmptyState>
            : b.content === null ? <EmptyState title="File too large to display" action={<a href={rawUrl(apiBase, ref, path)}><Button>View raw</Button></a>}>{formatBytes(b.size)}</EmptyState>
            : isMd && !mdSource ? <div className="p-6"><Markdown {...links}>{b.content}</Markdown></div>
            : <>
                {b.truncated && <p className="border-b border-line bg-warn-surface px-4 py-2 text-xs text-warn">The file is cut at the display limit. <a className="underline" href={rawUrl(apiBase, ref, path)}>View raw</a></p>}
                {hasBidi(b.content) && <BidiWarning />}
                <div className="py-2"><CodeLines text={b.content} path={path} /></div>
              </>
          )}
      </div>
    </Section>
  );
}

export function BlamePage() {
  const { base, apiBase } = useRepo();
  const { ref, path, type, loading, error } = useRefPath();
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: ["blame", apiBase, ref, path],
    queryFn: () => api.get<BlameResponse>(`${apiBase}/blame`, { query: { ref, path }, noAuthRedirect: true }),
    enabled: !!ref && type === "blob",
  });
  const tokens = useHighlight(q.data ? q.data.lines.join("\n") : null, languageFor(path));
  if (loading) return <Section><TreeSkeleton /></Section>;
  if (error || type === null) return <NotFound />;
  const starts = new Map(q.data?.ranges.map((r) => [r.startLine, r]));
  return (
    <Section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <RefPicker current={ref} onPick={(r) => navigate(blameUrl(base, r, path))} />
        <Breadcrumbs ref_={ref} path={path} last="blob" />
        <Link to={blobUrl(base, ref, path)} className="ml-auto"><Button size="sm">View file</Button></Link>
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-panel">
        {q.data && q.data.lines.some((l) => hasBidi(l)) && <BidiWarning />}
        {q.isLoading ? <TreeSkeleton /> : q.error ? <ErrorState error={q.error} /> : q.data && (
          <table className="code-table w-full font-mono text-[12.5px] leading-5">
            <tbody>
              {q.data.lines.map((line, i) => {
                const r = starts.get(i + 1);
                return (
                  <tr key={i} className={cn(r && i > 0 && "border-t border-line")}>
                    <td className="w-72 max-w-72 px-3 align-top font-sans text-xs">
                      {r && (
                        <div className="flex items-center gap-2 py-0.5">
                          <RelativeTime at={r.commit.author.date} className="w-20 shrink-0 text-muted" />
                          <Link to={commitUrl(base, r.commit.sha)} className="truncate hover:text-accent hover:underline" title={r.commit.subject}><SafeText text={r.commit.subject} /></Link>
                        </div>
                      )}
                    </td>
                    <td className="ln w-1 border-l border-line px-3 text-right text-muted">{i + 1}</td>
                    <td className="pr-4 whitespace-pre"><HighlightedLine tokens={tokens?.[i]} text={line} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Section>
  );
}

