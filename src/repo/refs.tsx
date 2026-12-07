/** Branches, tags and forks pages. */
import { SafeText } from "../lib/unicode";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { GitBranch, Plus, Shield, Tag as TagIcon, Trash2, GitPullRequestArrow } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { Branch, Page, RepoSummary, Tag } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import { flattenPages } from "../lib/queries";
import { useDebounced } from "../lib/useDebounced";
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, ErrorState, Field, Input, LoadMore, Skeleton, Textarea } from "../components/ui";
import { RepoRow } from "../components/RepoList";
import { commitUrl, PersonLine, Section, treeUrl, useRepo, encPath } from "./common";
import { CommitStatusIcon, useCombinedStatuses } from "./statuses";

function useRefList<T>(key: string, url: string, query: Record<string, string | number | undefined>) {
  return useInfiniteQuery({
    queryKey: [key, url, query],
    queryFn: ({ pageParam }) => api.get<Page<T>>(url, { query: { ...query, cursor: pageParam }, noAuthRedirect: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (l) => l.nextCursor ?? undefined,
  });
}

export function BranchesPage() {
  const { repo, base, apiBase } = useRepo();
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 250);
  const list = useRefList<Branch>("branches", `${apiBase}/branches`, { q: dq, aheadBehind: 1, limit: 30 });
  const [creating, setCreating] = useState(false);
  const [del, setDel] = useState<Branch | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["branches"] }); qc.invalidateQueries({ queryKey: ["repo"] }); };
  const items = flattenPages(list.data);
  const statuses = useCombinedStatuses(apiBase, items.map((b) => b.commit.sha));
  return (
    <Section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-base font-semibold">Branches</h1>
        <Input className="ml-auto w-64" placeholder="Search branches" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search branches" />
        {repo.permissions.push && !repo.archived && !repo.empty && <Button variant="primary" size="sm" onClick={() => setCreating(true)}><Plus />New branch</Button>}
      </div>
      {list.isLoading ? <Skeleton className="h-40" /> : list.error ? <ErrorState error={list.error} /> : !items.length ? <EmptyState icon={<GitBranch />} title={dq ? "No matching branches" : "No branches yet"} /> : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-panel">
          {items.map((b) => (
            <li key={b.name} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link to={treeUrl(base, b.name)} className="font-mono text-sm font-medium text-accent hover:underline"><SafeText text={b.name} /></Link>
                  <CommitStatusIcon status={statuses.get(b.commit.sha)} />
                  {b.isDefault && <Badge tone="accent">default</Badge>}
                  {b.protected && <Badge title="A branch protection rule applies"><Shield />protected</Badge>}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                  <PersonLine person={b.commit.committer} verb="updated" />
                  <Link to={commitUrl(base, b.commit.sha)} className="truncate hover:underline"><SafeText text={b.commit.subject} /></Link>
                </div>
              </div>
              {b.aheadBehind && (
                <span className="text-xs text-muted" title={`Compared with ${repo.defaultBranch}`}>
                  <span className="text-fg2">{b.aheadBehind.behind}</span> behind · <span className="text-fg2">{b.aheadBehind.ahead}</span> ahead
                </span>
              )}
              {!b.isDefault && repo.permissions.openMergeRequest && !repo.archived && b.aheadBehind?.ahead !== 0 && (
                <Link to={`${base}/compare/${encPath(repo.defaultBranch)}...${encPath(b.name)}`}><Button size="sm"><GitPullRequestArrow />Merge request</Button></Link>
              )}
              {!b.isDefault && repo.permissions.push && !repo.archived && <Button size="icon-sm" variant="ghost" aria-label={`Delete branch ${b.name}`} onClick={() => setDel(b)}><Trash2 /></Button>}
            </li>
          ))}
        </ul>
      )}
      <LoadMore hasMore={!!list.hasNextPage} loading={list.isFetchingNextPage} onLoad={() => list.fetchNextPage()} />
      <NewRefDialog kind="branch" open={creating} onOpenChange={setCreating} onDone={refresh} />
      <ConfirmDialog open={!!del} onOpenChange={(o) => !o && setDel(null)} danger title={`Delete branch ${del?.name}?`} confirmLabel="Delete branch"
        onConfirm={async () => { await api.del(`${apiBase}/branches/${encPath(del!.name)}`); toast.success("Branch deleted"); refresh(); }}>
        <p>The branch is removed from the repository. Commits that only it holds stay reachable by SHA for a while: <span className="font-mono">{del?.commit.shortSha}</span>.</p>
      </ConfirmDialog>
    </Section>
  );
}

function NewRefDialog({ kind, open, onOpenChange, onDone }: { kind: "branch" | "tag"; open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const { repo, apiBase } = useRepo();
  const [name, setName] = useState("");
  const [from, setFrom] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await api.post(`${apiBase}/${kind === "branch" ? "branches" : "tags"}`, { name, from: from || undefined, ...(kind === "tag" && message ? { message } : {}) });
      toast.success(`${kind === "branch" ? "Branch" : "Tag"} ${name} created`);
      onOpenChange(false);
      setName(""); setFrom(""); setMessage("");
      onDone();
    } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={kind === "branch" ? "New branch" : "New tag"}
      footer={<><Button onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" loading={busy} disabled={!name} onClick={submit}>Create</Button></>}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label="Name" htmlFor="ref-name"><Input id="ref-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === "branch" ? "feature/my-change" : "v1.0.0"} /></Field>
        <Field label="From" htmlFor="ref-from" hint="A branch, tag or commit SHA"><Input id="ref-from" value={from} onChange={(e) => setFrom(e.target.value)} placeholder={repo.defaultBranch} /></Field>
        {kind === "tag" && <Field label="Message" hint="Optional; makes an annotated tag" htmlFor="ref-msg"><Textarea id="ref-msg" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} /></Field>}
      </form>
    </Dialog>
  );
}

export function TagsPage() {
  const { repo, base, apiBase } = useRepo();
  const qc = useQueryClient();
  const list = useRefList<Tag>("tags", `${apiBase}/tags`, { limit: 30 });
  const [creating, setCreating] = useState(false);
  const [del, setDel] = useState<Tag | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["tags"] }); qc.invalidateQueries({ queryKey: ["repo"] }); };
  const items = flattenPages(list.data);
  return (
    <Section className="space-y-4">
      <div className="flex items-center gap-3">
        <h1 className="text-base font-semibold">Tags</h1>
        {repo.permissions.push && !repo.archived && !repo.empty && <Button className="ml-auto" variant="primary" size="sm" onClick={() => setCreating(true)}><Plus />New tag</Button>}
      </div>
      {list.isLoading ? <Skeleton className="h-40" /> : list.error ? <ErrorState error={list.error} /> : !items.length ? <EmptyState icon={<TagIcon />} title="No tags yet" /> : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-panel">
          {items.map((t) => (
            <li key={t.name} className="flex items-start gap-3 px-4 py-3">
              <TagIcon className="mt-0.5 size-4 text-muted" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link to={treeUrl(base, t.name)} className="font-mono text-sm font-medium text-accent hover:underline"><SafeText text={t.name} /></Link>
                  {t.annotation && <Badge>annotated</Badge>}
                  <Link to={commitUrl(base, t.commit.sha)} className="font-mono text-xs text-muted hover:underline">{t.commit.shortSha}</Link>
                </div>
                {t.annotation?.message && <pre className="mt-1 font-sans text-sm whitespace-pre-wrap text-fg2"><SafeText text={t.annotation.message} /></pre>}
                <div className="mt-1 text-xs text-muted"><PersonLine person={t.annotation?.tagger ?? t.commit.committer} verb={t.annotation?.tagger ? "tagged" : "committed"} /></div>
              </div>
              <a href={`${apiBase}/archive?ref=${encodeURIComponent(t.name)}&format=zip`} className="text-xs text-accent hover:underline">zip</a>
              <a href={`${apiBase}/archive?ref=${encodeURIComponent(t.name)}&format=tar.gz`} className="text-xs text-accent hover:underline">tar.gz</a>
              {repo.permissions.maintain && !repo.archived && <Button size="icon-sm" variant="ghost" aria-label={`Delete tag ${t.name}`} onClick={() => setDel(t)}><Trash2 /></Button>}
            </li>
          ))}
        </ul>
      )}
      <LoadMore hasMore={!!list.hasNextPage} loading={list.isFetchingNextPage} onLoad={() => list.fetchNextPage()} />
      <NewRefDialog kind="tag" open={creating} onOpenChange={setCreating} onDone={refresh} />
      <ConfirmDialog open={!!del} onOpenChange={(o) => !o && setDel(null)} danger title={`Delete tag ${del?.name}?`} confirmLabel="Delete tag"
        onConfirm={async () => { await api.del(`${apiBase}/tags/${encPath(del!.name)}`); toast.success("Tag deleted"); refresh(); }} />
    </Section>
  );
}

export function ForksPage() {
  const { apiBase } = useRepo();
  const list = useRefList<RepoSummary>("forks", `${apiBase}/forks`, {});
  const items = flattenPages(list.data);
  return (
    <Section className="space-y-4">
      <h1 className="text-base font-semibold">Forks</h1>
      {list.isLoading ? <Skeleton className="h-40" /> : list.error ? <ErrorState error={list.error} /> : !items.length ? <EmptyState title="No forks you can see" /> : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-panel">{items.map((r) => <RepoRow key={r.id} repo={r} />)}</ul>
      )}
      <LoadMore hasMore={!!list.hasNextPage} loading={list.isFetchingNextPage} onLoad={() => list.fetchNextPage()} />
    </Section>
  );
}
