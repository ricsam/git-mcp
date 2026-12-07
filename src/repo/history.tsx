/** History (/commits/<ref>[/<path>]) and the commit view (/commit/:sha). */
import { SafeText } from "../lib/unicode";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams, useSearchParams, Link } from "react-router-dom";
import type { CommitDetail } from "../../shared/types";
import { api, ApiError } from "../lib/api";
import { flattenPages } from "../lib/queries";
import { EmptyState, ErrorState, LoadMore, Skeleton, CopyButton } from "../components/ui";
import { NotFound } from "../components/NotFound";
import { blobUrl, commitsUrl, CommitList, PersonLine, RefPicker, Section, ShaLink, treeUrl, useCommitsPage, useRepo } from "./common";
import { useRefPath } from "./code";
import { DiffLoading, DiffViewer } from "./diff";
import { CommitChecks } from "./statuses";

export function HistoryPage() {
  const { base, apiBase, repo } = useRepo();
  const { ref, path, loading, error } = useRefPath();
  const navigate = useNavigate();
  const q = useCommitsPage(apiBase, ref, path);
  if (repo.empty) return <Section><EmptyState title="No commits yet" /></Section>;
  if (loading) return <Section><Skeleton className="h-40" /></Section>;
  if (error) return <NotFound />;
  const commits = flattenPages(q.data);
  return (
    <Section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <RefPicker current={ref} onPick={(r) => navigate(commitsUrl(base, r, path))} />
        <h1 className="text-base font-semibold">History{path && <> for <Link to={blobUrl(base, ref, path)} className="font-mono text-sm text-accent hover:underline"><SafeText text={path} /></Link></>}</h1>
      </div>
      {q.isLoading ? <Skeleton className="h-40" /> : q.error ? <ErrorState error={q.error} /> : commits.length ? <CommitList commits={commits} /> : <EmptyState title="No commits" />}
      <LoadMore hasMore={!!q.hasNextPage} loading={q.isFetchingNextPage} onLoad={() => q.fetchNextPage()} />
    </Section>
  );
}

export function CommitPage() {
  const { base, apiBase } = useRepo();
  const { sha = "" } = useParams();
  const [sp, setSp] = useSearchParams();
  const w = sp.get("w") === "1";
  const q = useQuery({
    placeholderData: keepPreviousData,
    queryKey: ["commit", apiBase, sha, w],
    queryFn: () => api.get<CommitDetail>(`${apiBase}/commits/${encodeURIComponent(sha)}`, { query: { w: w ? 1 : undefined }, noAuthRedirect: true }),
  });
  if (q.error instanceof ApiError && q.error.status === 404) return <NotFound />;
  if (q.error) return <ErrorState error={q.error} />;
  const d = q.data;
  return (
    <Section className="space-y-4">
      {!d ? <Skeleton className="h-28" /> : (
        <div className="rounded-xl border border-line bg-panel">
          <div className="p-4">
            <h1 className="text-lg font-semibold break-words"><SafeText text={d.commit.subject} /></h1>
            {d.commit.body && <pre className="mt-2 font-sans text-sm whitespace-pre-wrap text-fg2"><SafeText text={d.commit.body} /></pre>}
            {d.branches.length > 0 && <p className="mt-2 text-xs text-muted">In {d.branches.slice(0, 5).map((b, i) => <span key={b}>{i > 0 && ", "}<Link className="font-mono text-accent hover:underline" to={treeUrl(base, b)}><SafeText text={b} /></Link></span>)}{d.branches.length > 5 && ` and ${d.branches.length - 5} more`}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-3 border-t border-line bg-subtle px-4 py-2 text-xs">
            <PersonLine person={d.commit.author} verb="authored" />
            {d.commit.committer.email !== d.commit.author.email && <PersonLine person={d.commit.committer} verb="committed" />}
            <span className="ml-auto flex items-center gap-2">
              {d.commit.parents.length > 0 && <span className="text-muted">{d.commit.parents.length > 1 ? "parents" : "parent"} {d.commit.parents.map((p) => <ShaLink key={p} sha={p} className="ml-1" />)}</span>}
              <span className="font-mono">{d.commit.sha}</span>
              <CopyButton text={d.commit.sha} size="icon-sm" label="Copy SHA" />
              <Link className="text-accent hover:underline" to={treeUrl(base, d.commit.sha)}>Browse files</Link>
            </span>
          </div>
        </div>
      )}
      {d && <CommitChecks sha={d.commit.sha} />}
      {!d ? <DiffLoading /> : (
        <DiffViewer
          diff={d.diff}
          whitespace={w}
          onWhitespace={(v) => setSp(v ? { w: "1" } : {}, { replace: true })}
          fileHref={(f) => (f.status === "deleted" ? null : blobUrl(base, d.commit.sha, f.path))}
          loadFile={async (path) => (await api.get<CommitDetail>(`${apiBase}/commits/${encodeURIComponent(sha)}`, { query: { path, w: w ? 1 : undefined } })).diff.files.find((f) => f.path === path)}
        />
      )}
    </Section>
  );
}
