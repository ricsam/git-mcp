/**
 * Compare and create: /compare/<base>...<head>[?headRepo=owner/name]. Opens a merge request (same repository)
 * or a pull request (head in a fork).
 */
import { SafeText } from "../lib/unicode";
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, GitCompare } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import type { ChangeRequest, CompareResult, Page, RepoSummary } from "../../shared/types";
import { api, ApiError, errorMessage, repoPath } from "../lib/api";
import { flattenPages, useMeOptional } from "../lib/queries";
import { Button, Checkbox, EmptyState, ErrorState, Field, Input, Select, Tabs, TabPanel } from "../components/ui";
import { blobUrl, CommitList, encPath, MarkdownEditor, RefPicker, Section, useRepo } from "./common";
import { DiffLoading, DiffViewer } from "./diff";

export function ComparePage() {
  const { repo, base: web, apiBase } = useRepo();
  const tail = useParams()["*"] ?? "";
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const me = useMeOptional().data;
  const [b, h] = tail.includes("...") ? (tail.split("...", 2) as [string, string]) : [sp.get("base") ?? "", sp.get("head") ?? ""];
  const base = b || repo.defaultBranch;
  const head = h;
  const headRepo = sp.get("headRepo") ?? "";
  const isFork = !!headRepo && headRepo.toLowerCase() !== repo.fullName.toLowerCase();
  const w = sp.get("w") === "1";
  const go = (nb: string, nh: string, hr = headRepo) => {
    const q = new URLSearchParams();
    if (hr && hr.toLowerCase() !== repo.fullName.toLowerCase()) q.set("headRepo", hr);
    navigate(`${web}/compare/${encPath(nb)}...${encPath(nh)}${q.toString() ? `?${q}` : ""}`);
  };
  const forks = useInfiniteQuery({
    queryKey: ["forks", `${apiBase}/forks`, {}],
    queryFn: ({ pageParam }) => api.get<Page<RepoSummary>>(`${apiBase}/forks`, { query: { cursor: pageParam }, noAuthRedirect: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (l) => l.nextCursor ?? undefined,
  });
  const forkNames = flattenPages(forks.data).map((f) => f.fullName);
  if (headRepo && !forkNames.includes(headRepo) && isFork) forkNames.unshift(headRepo);
  const cmp = useQuery({
    placeholderData: keepPreviousData,
    queryKey: ["compare", apiBase, base, head, headRepo, w],
    queryFn: () => api.get<CompareResult>(`${apiBase}/compare`, { query: { base, head, headRepo: isFork ? headRepo : undefined, w: w ? 1 : undefined }, noAuthRedirect: true }),
    enabled: !!head,
  });
  const headApi = isFork ? repoPath(...(headRepo.split("/", 2) as [string, string])) : apiBase;
  const canCreate = isFork ? !!me && !repo.archived : repo.permissions.openMergeRequest && !repo.archived;
  const [tab, setTab] = useState("commits");
  return (
    <Section className="space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-base font-semibold"><GitCompare className="size-4 text-muted" />Compare changes</h1>
        <p className="text-sm text-muted">Choose two branches to see what changed, then open a {isFork ? "pull request" : "merge request"}.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-panel p-3">
        <RefPicker label="base:" current={base} onPick={(r) => go(r, head)} />
        <ArrowLeft className="size-4 text-muted" />
        <Select aria-label="Head repository" className="h-8 text-xs" value={isFork ? headRepo : repo.fullName} onChange={(e) => go(base, "", e.target.value)}>
          <option value={repo.fullName}>{repo.fullName}</option>
          {forkNames.map((f) => <option key={f} value={f}>{f}</option>)}
        </Select>
        <RefPicker key={headApi} label="compare:" apiBase={headApi} tags={!isFork} current={head || "choose branch"} onPick={(r) => go(base, r)} />
      </div>
      {repo.parent && !isFork && (
        <p className="text-xs text-muted">This repository is a fork. To propose changes upstream, <Link className="text-accent hover:underline" to={`/${repo.parent.fullName}/compare?headRepo=${encodeURIComponent(repo.fullName)}${head ? `&head=${encodeURIComponent(head)}` : ""}`}>compare with {repo.parent.fullName}</Link>.</p>
      )}
      {!head ? <EmptyState icon={<GitCompare />} title="Pick a branch to compare" /> :
        cmp.isLoading ? <DiffLoading /> :
        cmp.error ? (cmp.error instanceof ApiError && cmp.error.status === 404 ? <EmptyState title="Nothing to compare">{cmp.error.message}</EmptyState> : <ErrorState error={cmp.error} />) :
        cmp.data && (
          <>
            {cmp.data.aheadBy === 0 ? (
              <div className="rounded-xl border border-line bg-subtle p-4 text-sm">
                <span className="font-mono"><SafeText text={base} /></span> is up to date with all commits from <span className="font-mono"><SafeText text={head} /></span>.
              </div>
            ) : canCreate ? (
              <CreateForm base={base} head={head} headRepo={isFork ? headRepo : null} cmp={cmp.data} />
            ) : (
              <p className="rounded-xl border border-line bg-subtle p-3 text-sm text-muted">{me ? (isFork ? "This repository is archived." : "You need write access to open a merge request here. Fork the repository to open a pull request instead.") : "Sign in to open a merge or pull request."}</p>
            )}
            <Tabs value={tab} onValueChange={setTab} tabs={[{ value: "commits", label: `Commits (${cmp.data.aheadBy})` }, { value: "files", label: `Files changed (${cmp.data.diff.stats.files})` }]}>
              <TabPanel value="commits" className="pt-4">
                {cmp.data.commits.length ? <CommitList commits={cmp.data.commits} webBase={isFork ? `/${headRepo}` : undefined} /> : <p className="text-sm text-muted">No new commits.</p>}
                {cmp.data.commitsTruncated && <p className="mt-2 text-xs text-muted">Only the first {cmp.data.commits.length} commits are listed.</p>}
              </TabPanel>
              <TabPanel value="files" className="pt-4">
                <DiffViewer diff={cmp.data.diff} whitespace={w} onWhitespace={(v) => { const n = new URLSearchParams(sp); if (v) n.set("w", "1"); else n.delete("w"); setSp(n, { replace: true }); }}
                  fileHref={(f) => (f.status === "deleted" ? null : blobUrl(isFork ? `/${headRepo}` : web, cmp.data.head.sha, f.path))}
                  loadFile={async (path) => (await api.get<CompareResult>(`${apiBase}/compare`, { query: { base, head, headRepo: isFork ? headRepo : undefined, path } })).diff.files.find((f) => f.path === path)} />
              </TabPanel>
            </Tabs>
          </>
        )}
    </Section>
  );
}

function CreateForm({ base, head, headRepo, cmp }: { base: string; head: string; headRepo: string | null; cmp: CompareResult }) {
  const { base: web, apiBase } = useRepo();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const first = cmp.commits.length === 1 ? cmp.commits[0] : null;
  const [title, setTitle] = useState(first?.subject ?? head.replace(/[-_/]+/g, " ").replace(/^\w/, (c) => c.toUpperCase()));
  const [body, setBody] = useState(first?.body ?? "");
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (first) { setTitle(first.subject); setBody(first.body); } }, [first?.sha]); // eslint-disable-line react-hooks/exhaustive-deps
  const kind = headRepo ? "pull request" : "merge request";
  const submit = async () => {
    setBusy(true);
    try {
      const c = await api.post<ChangeRequest>(`${apiBase}/changes`, { title, body, sourceBranch: head, targetBranch: base, draft, ...(headRepo ? { sourceRepo: headRepo } : {}) });
      qc.invalidateQueries({ queryKey: ["repo"] });
      qc.invalidateQueries({ queryKey: ["changes"] });
      toast.success(`Opened ${kind} #${c.number}`);
      navigate(`${web}/${c.kind === "pull_request" ? "pulls" : "merge-requests"}/${c.number}`);
    } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <form className="space-y-3 rounded-xl border border-line bg-panel p-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2 className="text-sm font-semibold">Open a {kind}</h2>
      <Field label="Title" htmlFor="cr-title"><Input id="cr-title" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
      <Field label="Description"><MarkdownEditor label="Description" value={body} onChange={setBody} rows={6} /></Field>
      <div className="flex flex-wrap items-center gap-3">
        <Checkbox checked={draft} onChange={setDraft} label="Draft (not ready to merge)" />
        <Button type="submit" variant="primary" className="ml-auto" loading={busy} disabled={!title.trim()}>Open {kind}</Button>
      </div>
    </form>
  );
}

