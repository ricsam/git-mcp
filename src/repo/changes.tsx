/**
 * Merge requests and pull requests: ChangeListPage({ kind }) and ChangePage({ kind }) with Conversation, Commits and
 * Files changed (inline threads, pending review) and the merge box.
 */
import { SafeText } from "../lib/unicode";
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleDot, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, MessageSquare, Pencil, RefreshCw, X, AlertTriangle, CheckCircle2, XCircle, Eye, GitCommit } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, Navigate, NavLink, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import type { ChangeComment, ChangeKind, ChangeRequest, ChangeRequestSummary, ChangeState, Commit, DiffResult, MergeMethod, Page, ReviewState, TimelineItem, UserSummary } from "../../shared/types";
import { api, ApiError, errorMessage } from "../lib/api";
import { cn, pluralize } from "../lib/format";
import { flattenPages, useMeOptional } from "../lib/queries";
import { useDebounced } from "../lib/useDebounced";
import { Avatar, Badge, Button, Checkbox, Dialog, EmptyState, ErrorState, Input, LoadMore, PageLoader, RelativeTime, Select, Skeleton, Textarea } from "../components/ui";
import { Markdown } from "../components/Markdown";
import { NotFound } from "../components/NotFound";
import { blobUrl, CommitList, MarkdownEditor, Section, ShaLink, treeUrl, useRepo } from "./common";
import { DiffLoading, DiffViewer, restoreCommentFocus, type DiffSide } from "./diff";
import { ChangeChecks, StatusIcon } from "./statuses";

const segment = (k: ChangeKind) => (k === "pull_request" ? "pulls" : "merge-requests");
const kindLabel = (k: ChangeKind) => (k === "pull_request" ? "pull request" : "merge request");
const METHOD_LABELS: Record<MergeMethod, string> = { merge: "Create a merge commit", squash: "Squash and merge", fast_forward: "Fast-forward", rebase: "Rebase and merge" };

function UserLink({ user, fallback = "someone" }: { user: UserSummary | null; fallback?: string }) {
  return user ? <Link to={`/${user.handle}`} className="font-medium hover:underline">{user.handle}</Link> : <span className="font-medium">{fallback}</span>;
}

export function StateBadge({ state, draft }: { state: ChangeState; draft: boolean }) {
  if (state === "merged") return <Badge className="bg-[#8250df] text-white"><GitMerge />Merged</Badge>;
  if (state === "closed") return <Badge tone="danger"><GitPullRequestClosed />Closed</Badge>;
  if (draft) return <Badge><GitPullRequestDraft />Draft</Badge>;
  return <Badge tone="success"><GitPullRequest />Open</Badge>;
}

const stateIcon = (c: ChangeRequestSummary) =>
  c.state === "merged" ? <GitMerge className="size-4 text-[#8250df]" /> : c.state === "closed" ? <GitPullRequestClosed className="size-4 text-danger" /> : c.draft ? <GitPullRequestDraft className="size-4 text-muted" /> : <GitPullRequest className="size-4 text-success" />;

const HEAD_STATUS_LABELS = { success: "all passed", failure: "some failed", pending: "some pending", none: "none" } as const;

export function ChangeListPage({ kind }: { kind: ChangeKind }) {
  const { repo, base, apiBase } = useRepo();
  const [sp, setSp] = useSearchParams();
  const state = (sp.get("state") ?? "open") as ChangeState | "all";
  const [q, setQ] = useState(sp.get("q") ?? "");
  const [author, setAuthor] = useState(sp.get("author") ?? "");
  const dq = useDebounced(q, 250);
  const da = useDebounced(author, 250);
  const list = useInfiniteQuery({
    queryKey: ["changes", apiBase, kind, state, dq, da],
    queryFn: ({ pageParam }) => api.get<Page<ChangeRequestSummary>>(`${apiBase}/changes`, { query: { kind, state, q: dq, author: da, cursor: pageParam }, noAuthRedirect: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (l) => l.nextCursor ?? undefined,
  });
  const items = flattenPages(list.data);
  const setState = (s: string) => { const n = new URLSearchParams(sp); n.set("state", s); setSp(n, { replace: true }); };
  const title = kind === "pull_request" ? "Pull requests" : "Merge requests";
  return (
    <Section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-base font-semibold">{title}</h1>
        <p className="text-xs text-muted">{kind === "pull_request" ? "Changes proposed from forks." : "Changes proposed from branches of this repository."}</p>
        {!repo.empty && !repo.archived && (kind === "merge_request" ? repo.permissions.openMergeRequest : repo.permissions.fork) && (
          <Link to={`${base}/compare`} className="ml-auto"><Button variant="primary" size="sm">New {kindLabel(kind)}</Button></Link>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-line bg-panel text-sm">
          {(["open", "merged", "closed", "all"] as const).map((s) => (
            <button key={s} aria-pressed={state === s} onClick={() => setState(s)} className={cn("px-3 py-1.5 capitalize", state === s && "bg-selected font-medium text-accent")}>{s}</button>
          ))}
        </div>
        <Input className="h-8 w-56" placeholder="Search titles" aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)} />
        <Input className="h-8 w-40" placeholder="Author handle" aria-label="Author" value={author} onChange={(e) => setAuthor(e.target.value)} />
      </div>
      {list.isLoading ? <Skeleton className="h-40" /> : list.error ? <ErrorState error={list.error} /> : !items.length ? (
        <EmptyState icon={kind === "pull_request" ? <GitPullRequest /> : <GitMerge />} title={`No ${state === "all" ? "" : state + " "}${kindLabel(kind)}s`}>
          {kind === "pull_request" ? "Fork the repository, push a branch to the fork and compare it with this repository." : "Push a branch and compare it with the default branch."}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-panel">
          {items.map((c) => (
            <li key={c.id} className="flex items-start gap-3 px-4 py-3 hover:bg-subtle/60">
              <span className="mt-0.5">{stateIcon(c)}</span>
              <div className="min-w-0 flex-1">
                <Link to={`${base}/${segment(c.kind)}/${c.number}`} className="font-medium hover:text-accent hover:underline"><SafeText text={c.title} /></Link>
                {c.headStatus !== "none" && (
                  <span className="ml-1.5 inline-flex align-[-3px]" title={`Checks on the head commit: ${HEAD_STATUS_LABELS[c.headStatus]}`} aria-label={`Checks: ${HEAD_STATUS_LABELS[c.headStatus]}`} role="img">
                    <StatusIcon state={c.headStatus} className="size-3.5" />
                  </span>
                )}
                {c.draft && c.state === "open" && <Badge className="ml-2">Draft</Badge>}
                <p className="mt-0.5 text-xs text-muted">
                  #{c.number} opened <RelativeTime at={c.createdAt} /> by <UserLink user={c.author} /> ·{" "}
                  <span className="font-mono">{c.sourceRepo && c.kind === "pull_request" ? `${c.sourceRepo.fullName}:` : ""}<SafeText text={c.sourceBranch} /></span> → <span className="font-mono"><SafeText text={c.targetBranch} /></span>
                </p>
              </div>
              {c.approvals > 0 && <span className="flex items-center gap-1 text-xs text-success" title="Approvals"><Check className="size-3.5" />{c.approvals}</span>}
              {c.commentCount > 0 && <span className="flex items-center gap-1 text-xs text-muted" title="Comments"><MessageSquare className="size-3.5" />{c.commentCount}</span>}
            </li>
          ))}
        </ul>
      )}
      <LoadMore hasMore={!!list.hasNextPage} loading={list.isFetchingNextPage} onLoad={() => list.fetchNextPage()} />
    </Section>
  );
}

function useChange(apiBase: string, n: string) {
  return useQuery({
    queryKey: ["change", apiBase, n],
    queryFn: () => api.get<ChangeRequest>(`${apiBase}/changes/${n}`, { noAuthRedirect: true }),
    refetchInterval: (q) => (q.state.data?.mergeability.status === "checking" ? 2000 : false),
  });
}

export function ChangePage({ kind }: { kind: ChangeKind }) {
  const { base, apiBase } = useRepo();
  const { number = "" } = useParams();
  const tab = (useParams()["*"] ?? "").split("/")[0] || "conversation";
  const q = useChange(apiBase, number);
  if (q.isLoading) return <PageLoader />;
  if (q.error) return q.error instanceof ApiError && q.error.status === 404 ? <NotFound /> : <ErrorState error={q.error} />;
  const c = q.data!;
  if (c.kind !== kind) return <Navigate to={`${base}/${segment(c.kind)}/${c.number}${tab !== "conversation" ? `/${tab}` : ""}`} replace />;
  const url = `${base}/${segment(kind)}/${c.number}`;
  const tabLink = (to: string, label: ReactNode, end = false) => (
    <NavLink end={end} to={to} className={({ isActive }) => cn("-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm whitespace-nowrap", isActive ? "border-accent font-medium" : "border-transparent text-fg2 hover:text-fg")}>{label}</NavLink>
  );
  return (
    <Section className="space-y-4">
      <ChangeHeader c={c} />
      <nav className="-mx-4 flex gap-1 overflow-x-auto border-b border-line px-4 sm:mx-0 sm:px-0" aria-label="Change">
        {tabLink(url, <><MessageSquare className="size-4 text-muted" />Conversation</>, true)}
        {tabLink(`${url}/commits`, <><GitCommit className="size-4 text-muted" />Commits <span className="rounded-full bg-subtle px-1.5 text-[11px]">{c.commitCount}</span></>)}
        {tabLink(`${url}/files`, <>Files changed <span className="rounded-full bg-subtle px-1.5 text-[11px]">{c.changedFiles}</span></>)}
      </nav>
      {tab === "commits" ? <CommitsTab c={c} /> : tab === "files" ? <FilesTab c={c} /> : <Conversation c={c} />}
    </Section>
  );
}

function useRefreshChange() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ["change"] });
    qc.invalidateQueries({ queryKey: ["change-timeline"] });
    qc.invalidateQueries({ queryKey: ["change-comments"] });
    qc.invalidateQueries({ queryKey: ["changes"] });
    qc.invalidateQueries({ queryKey: ["repo"] });
  };
}

function ChangeHeader({ c }: { c: ChangeRequest }) {
  const { base, apiBase, repo } = useRepo();
  const refresh = useRefreshChange();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(c.title);
  const [busy, setBusy] = useState<string | null>(null);
  const patch = async (body: Record<string, unknown>, what: string) => {
    setBusy(what);
    try {
      const next = await api.patch<ChangeRequest>(`${apiBase}/changes/${c.number}`, body);
      qc.setQueryData(["change", apiBase, String(c.number)], next);
      refresh();
      return true;
    } catch (e) { toast.error(errorMessage(e)); return false; } finally { setBusy(null); }
  };
  const source = c.kind === "pull_request" && c.sourceRepo ? `${c.sourceRepo.fullName}:${c.sourceBranch}` : c.sourceBranch;
  const sourceHref = c.sourceRepo && c.sourceBranchExists ? treeUrl(`/${c.sourceRepo.fullName}`, c.sourceBranch) : null;
  return (
    <div className="space-y-2">
      {editing ? (
        <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (await patch({ title }, "title")) setEditing(false); }}>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Title" autoFocus />
          <Button type="submit" variant="primary" loading={busy === "title"} disabled={!title.trim()}>Save</Button>
          <Button onClick={() => { setEditing(false); setTitle(c.title); }}>Cancel</Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-start gap-2">
          {/* The title takes its own line on narrow screens, so the buttons wrap below it instead of squeezing it (WEB-07). */}
          <h1 className="min-w-0 grow basis-full text-xl font-semibold break-words sm:basis-0"><SafeText text={c.title} /> <span className="font-normal text-muted">#{c.number}</span></h1>
          {c.permissions.edit && <Button size="sm" onClick={() => setEditing(true)}><Pencil />Edit</Button>}
          {c.permissions.edit && c.state === "open" && <Button size="sm" loading={busy === "draft"} onClick={() => patch({ draft: !c.draft }, "draft")}>{c.draft ? "Ready for review" : "Convert to draft"}</Button>}
          {c.permissions.close && c.state === "open" && <Button size="sm" variant="outline-danger" loading={busy === "state"} onClick={() => patch({ state: "closed" }, "state")}>Close</Button>}
          {c.permissions.close && c.state === "closed" && <Button size="sm" loading={busy === "state"} onClick={() => patch({ state: "open" }, "state")}>Reopen</Button>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-sm text-fg2">
        <StateBadge state={c.state} draft={c.draft} />
        <UserLink user={c.author} />
        <span className="text-muted">{c.state === "merged" ? <>merged {c.commitCount} {c.commitCount === 1 ? "commit" : "commits"} <RelativeTime at={c.mergedAt} /> by</> : <>wants to merge {pluralize(c.commitCount, "commit")} into</>}</span>
        {c.state === "merged" && <UserLink user={c.mergedBy} />}
        {c.state === "merged" && <span className="text-muted">into</span>}
        <Link to={treeUrl(base, c.targetBranch)} className="rounded-md bg-selected px-1.5 font-mono text-xs text-accent"><SafeText text={c.targetBranch} /></Link>
        <span className="text-muted">from</span>
        {sourceHref ? <Link to={sourceHref} className="rounded-md bg-selected px-1.5 font-mono text-xs text-accent"><SafeText text={source} /></Link> : <span className="rounded-md bg-subtle px-1.5 font-mono text-xs line-through" title="The source branch no longer exists"><SafeText text={source} /></span>}
        {repo.archived && <Badge tone="warn">archived</Badge>}
      </div>
    </div>
  );
}

function CommitsTab({ c }: { c: ChangeRequest }) {
  const { apiBase } = useRepo();
  const q = useQuery({ queryKey: ["change-commits", apiBase, c.number, c.headSha], queryFn: () => api.get<Commit[]>(`${apiBase}/changes/${c.number}/commits`, { noAuthRedirect: true }) });
  if (q.isLoading) return <Skeleton className="h-40" />;
  if (q.error) return <ErrorState error={q.error} />;
  return q.data!.length ? <CommitList commits={q.data!} browse={c.kind === "merge_request"} /> : <EmptyState title="No commits" />;
}

// ---------- Conversation ----------

function Conversation({ c }: { c: ChangeRequest }) {
  const { apiBase, repo } = useRepo();
  const me = useMeOptional().data;
  const refresh = useRefreshChange();
  const timeline = useQuery({ queryKey: ["change-timeline", apiBase, c.number], queryFn: () => api.get<TimelineItem[]>(`${apiBase}/changes/${c.number}/timeline`, { noAuthRedirect: true }) });
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_240px]">
      <div className="min-w-0 space-y-4">
        <Description c={c} />
        {timeline.isLoading ? <Skeleton className="h-24" /> : timeline.error ? <ErrorState error={timeline.error} /> : timeline.data!.map((item, i) => <TimelineEntry key={i} item={item} c={c} />)}
        <ChangeChecks c={c} />
        {c.state === "open" && <MergeBox c={c} />}
        {c.permissions.comment && me ? (
          <div className="space-y-2">
            <MarkdownEditor value={body} onChange={setBody} placeholder="Leave a comment (Markdown)" />
            <div className="flex justify-end">
              <Button variant="primary" loading={busy} disabled={!body.trim()} onClick={async () => {
                setBusy(true);
                try { await api.post(`${apiBase}/changes/${c.number}/comments`, { body }); setBody(""); refresh(); }
                catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
              }}>Comment</Button>
            </div>
          </div>
        ) : <p className="text-sm text-muted">{!me ? "Sign in to comment." : repo.archived ? "The repository is archived." : "You cannot comment here."}</p>}
      </div>
      <aside className="space-y-4 text-sm">
        <div>
          <h3 className="mb-1 text-xs font-medium text-muted">Approved by</h3>
          {c.reviewers.approved.length ? c.reviewers.approved.map((u) => <div key={u.id} className="flex items-center gap-1.5"><CheckCircle2 className="size-4 text-success" /><UserLink user={u} /></div>) : <p className="text-xs text-muted">No approvals yet</p>}
        </div>
        {c.reviewers.changesRequested.length > 0 && (
          <div>
            <h3 className="mb-1 text-xs font-medium text-muted">Changes requested by</h3>
            {c.reviewers.changesRequested.map((u) => <div key={u.id} className="flex items-center gap-1.5"><XCircle className="size-4 text-danger" /><UserLink user={u} /></div>)}
          </div>
        )}
        {c.protection && (
          <div>
            <h3 className="mb-1 text-xs font-medium text-muted">Branch protection</h3>
            <p className="text-xs text-fg2">Rule <span className="font-mono">{c.protection.pattern}</span>: {pluralize(c.protection.requiredApprovals, "approval")} required; merge role {c.protection.mergeRole}.</p>
            {c.protection.requiredStatusChecks.length > 0 && (
              <p className="mt-1 text-xs text-fg2">Required checks: {c.protection.requiredStatusChecks.map((context, i) => <span key={context}>{i > 0 && ", "}<span className="font-mono"><SafeText text={context} /></span></span>)}</p>
            )}
          </div>
        )}
        <div>
          <h3 className="mb-1 text-xs font-medium text-muted">Head</h3>
          <ShaLink sha={c.headSha} /> <span className="font-mono text-xs text-muted">{c.headRef}</span>
        </div>
      </aside>
    </div>
  );
}

function CommentCard({ author, at, children, label, actions, className }: { author: UserSummary | null; at: string; children: ReactNode; label?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-xl border border-line bg-panel", className)}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-subtle px-3 py-2 text-xs">
        <Avatar name={author?.name ?? "?"} className="size-5 text-[9px]" />
        <UserLink user={author} fallback="deleted user" />
        {label}
        <RelativeTime at={at} className="text-muted" />
        <span className="ml-auto flex items-center gap-1">{actions}</span>
      </div>
      <div className="p-3">{children}</div>
    </div>
  );
}

function Description({ c }: { c: ChangeRequest }) {
  const { apiBase } = useRepo();
  const refresh = useRefreshChange();
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(c.body);
  const [busy, setBusy] = useState(false);
  return (
    <CommentCard author={c.author} at={c.createdAt} label={<span className="text-muted">opened this {kindLabel(c.kind)}</span>}
      actions={c.permissions.edit && !editing && <Button size="icon-sm" variant="ghost" aria-label="Edit description" onClick={() => { setBody(c.body); setEditing(true); }}><Pencil /></Button>}>
      {editing ? (
        <div className="space-y-2">
          <MarkdownEditor label="Description" value={body} onChange={setBody} rows={6} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setEditing(false)}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={async () => {
              setBusy(true);
              try { await api.patch(`${apiBase}/changes/${c.number}`, { body }); setEditing(false); refresh(); } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
            }}>Save</Button>
          </div>
        </div>
      ) : c.body.trim() ? <Markdown>{c.body}</Markdown> : <p className="text-sm text-muted italic">No description.</p>}
    </CommentCard>
  );
}

const REVIEW_LABEL: Record<ReviewState, { text: string; icon: ReactNode }> = {
  approved: { text: "approved these changes", icon: <CheckCircle2 className="size-4 text-success" /> },
  changes_requested: { text: "requested changes", icon: <XCircle className="size-4 text-danger" /> },
  commented: { text: "reviewed", icon: <Eye className="size-4 text-muted" /> },
};

function eventText(kind: string, data: Record<string, unknown>): ReactNode {
  switch (kind) {
    case "pushed": return <>pushed {pluralize(Number(data.commits ?? 0), "commit")}{data.forced ? " (force-push)" : ""}</>;
    case "closed": return "closed this";
    case "reopened": return "reopened this";
    case "merged": return <>merged this{data.method ? ` (${String(data.method).replace("_", "-")})` : ""}{typeof data.mergeCommitSha === "string" && <> in <ShaLink sha={data.mergeCommitSha} /></>}</>;
    case "title_changed": return <>changed the title from <s><SafeText text={String(data.from)} /></s> to <b><SafeText text={String(data.to)} /></b></>;
    case "target_changed": return <>changed the target branch from <span className="font-mono">{String(data.from)}</span> to <span className="font-mono">{String(data.to)}</span></>;
    case "draft": return "marked this as a draft";
    case "ready": return "marked this as ready for review";
    case "review_dismissed": return "dismissed a review";
    case "source_deleted": return <>deleted the source branch <span className="font-mono">{String(data.branch ?? "")}</span></>;
    default: return kind;
  }
}

function TimelineEntry({ item, c }: { item: TimelineItem; c: ChangeRequest }) {
  if (item.type === "event") {
    const e = item.event;
    return (
      <div className="flex items-center gap-2 pl-4 text-xs text-fg2">
        <CircleDot className="size-3.5 text-muted" />
        <UserLink user={e.actor} /> {eventText(e.kind, e.data)} <RelativeTime at={e.createdAt} className="text-muted" />
      </div>
    );
  }
  if (item.type === "review") {
    const r = item.review;
    const l = REVIEW_LABEL[r.state];
    return (
      <CommentCard author={r.author} at={r.createdAt} label={<span className="flex items-center gap-1 text-muted">{l.icon}{l.text}{r.dismissed && <Badge>dismissed</Badge>}</span>}>
        {r.body.trim() && <Markdown>{r.body}</Markdown>}
        {item.comments.length > 0 && <div className="mt-2 space-y-2">{item.comments.map((cm) => <InlineCommentPreview key={cm.id} comment={cm} c={c} />)}</div>}
        {!r.body.trim() && !item.comments.length && <p className="text-xs text-muted">No comment.</p>}
      </CommentCard>
    );
  }
  return <Thread root={item.comment} replies={item.replies} c={c} />;
}

function InlineCommentPreview({ comment, c }: { comment: ChangeComment; c: ChangeRequest }) {
  const { base } = useRepo();
  const p = comment.position;
  return (
    <div className="rounded-lg border border-line">
      {p && (
        <div className="flex items-center gap-2 border-b border-line bg-subtle px-2 py-1 font-mono text-xs">
          <Link to={`${base}/${segment(c.kind)}/${c.number}/files`} className="hover:underline"><SafeText text={p.path} />:{p.line}</Link>
          {p.outdated && <Badge tone="warn">outdated</Badge>}
        </div>
      )}
      {p?.diffHunk && <pre className="overflow-x-auto bg-page px-2 py-1 font-mono text-[11px] leading-4 text-fg2"><SafeText text={p.diffHunk} /></pre>}
      <div className="p-2"><Markdown>{comment.body}</Markdown></div>
    </div>
  );
}

/** A comment thread (top-level or inline) with replies, edit/delete, resolve and a reply box. */
function Thread({ root, replies, c, compact }: { root: ChangeComment; replies: ChangeComment[]; c: ChangeRequest; compact?: boolean }) {
  const { apiBase } = useRepo();
  const me = useMeOptional().data;
  const refresh = useRefreshChange();
  const [reply, setReply] = useState("");
  const [replying, setReplying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState(root.resolved);
  const canResolve = !!me && (me.user.id === root.author?.id || me.user.id === c.author?.id || c.permissions.merge || c.permissions.edit);
  const p = root.position;
  const toggleResolve = async () => {
    try { await api.patch(`${apiBase}/changes/${c.number}/comments/${root.id}`, { resolved: !root.resolved }); refresh(); } catch (e) { toast.error(errorMessage(e)); }
  };
  return (
    <div className={cn("rounded-xl border border-line bg-panel", compact && "max-w-3xl")}>
      {p && !compact && (
        <div className="flex items-center gap-2 border-b border-line bg-subtle px-3 py-1.5 font-mono text-xs">
          <SafeText text={p.path} />:{p.line} {p.outdated && <Badge tone="warn">outdated</Badge>}
        </div>
      )}
      {p?.diffHunk && !compact && <pre className="overflow-x-auto border-b border-line bg-page px-3 py-1 font-mono text-[11px] leading-4 text-fg2"><SafeText text={p.diffHunk} /></pre>}
      {p && (root.resolved || compact) && (
        <div className="flex items-center gap-2 px-3 py-1.5 text-xs">
          {root.resolved && <Badge tone="success"><Check />Resolved</Badge>}
          {compact && p.outdated && <Badge tone="warn">outdated</Badge>}
          {root.resolved && <button className="text-accent hover:underline" onClick={() => setCollapsed(!collapsed)}>{collapsed ? "Show conversation" : "Hide"}</button>}
        </div>
      )}
      {!collapsed && (
        <div className="divide-y divide-line">
          {[root, ...replies].map((cm) => <CommentBody key={cm.id} comment={cm} c={c} />)}
          <div className="flex flex-wrap items-center gap-2 p-2">
            {replying ? (
              <div className="w-full space-y-2">
                <MarkdownEditor value={reply} onChange={setReply} rows={3} autoFocus label="Reply" />
                <div className="flex justify-end gap-2">
                  <Button size="sm" onClick={() => setReplying(false)}>Cancel</Button>
                  <Button size="sm" variant="primary" loading={busy} disabled={!reply.trim()} onClick={async () => {
                    setBusy(true);
                    try { await api.post(`${apiBase}/changes/${c.number}/comments`, { body: reply, inReplyToId: root.id }); setReply(""); setReplying(false); refresh(); }
                    catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
                  }}>Reply</Button>
                </div>
              </div>
            ) : c.permissions.comment && <Button size="sm" variant="ghost" onClick={() => setReplying(true)}>Reply…</Button>}
            {p && canResolve && !replying && <Button size="sm" className="ml-auto" onClick={toggleResolve}>{root.resolved ? "Unresolve" : "Resolve conversation"}</Button>}
          </div>
        </div>
      )}
    </div>
  );
}

function CommentBody({ comment, c }: { comment: ChangeComment; c: ChangeRequest }) {
  const { apiBase, repo } = useRepo();
  const me = useMeOptional().data;
  const refresh = useRefreshChange();
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(comment.body);
  const mine = !!me && me.user.id === comment.author?.id;
  return (
    <div className="p-3">
      <div className="mb-1 flex items-center gap-2 text-xs">
        <Avatar name={comment.author?.name ?? "?"} className="size-5 text-[9px]" />
        <UserLink user={comment.author} fallback="deleted user" />
        <RelativeTime at={comment.createdAt} className="text-muted" />
        {comment.updatedAt !== comment.createdAt && <span className="text-muted">(edited)</span>}
        <span className="ml-auto flex gap-1">
          {mine && !editing && <Button size="icon-sm" variant="ghost" aria-label="Edit comment" onClick={() => setEditing(true)}><Pencil /></Button>}
          {(mine || repo.permissions.maintain) && <Button size="icon-sm" variant="ghost" aria-label="Delete comment" onClick={async () => {
            if (!confirm("Delete this comment?")) return;
            try { await api.del(`${apiBase}/changes/${c.number}/comments/${comment.id}`); refresh(); } catch (e) { toast.error(errorMessage(e)); }
          }}><X /></Button>}
        </span>
      </div>
      {editing ? (
        <div className="space-y-2">
          <Textarea aria-label="Edit comment" rows={3} value={body} onChange={(e) => setBody(e.target.value)} />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => setEditing(false)}>Cancel</Button>
            <Button size="sm" variant="primary" onClick={async () => {
              try { await api.patch(`${apiBase}/changes/${c.number}/comments/${comment.id}`, { body }); setEditing(false); refresh(); } catch (e) { toast.error(errorMessage(e)); }
            }}>Save</Button>
          </div>
        </div>
      ) : <Markdown>{comment.body}</Markdown>}
    </div>
  );
}

// ---------- Merge box ----------

function MergeBox({ c }: { c: ChangeRequest }) {
  const { apiBase, repo } = useRepo();
  const qc = useQueryClient();
  const refresh = useRefreshChange();
  const m = c.mergeability;
  const methods = m.methods;
  const [method, setMethod] = useState<MergeMethod>(methods.includes(repo.settings.defaultMergeMethod) ? repo.settings.defaultMergeMethod : (methods[0] ?? repo.settings.defaultMergeMethod));
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [del, setDel] = useState(c.kind === "merge_request" && repo.settings.deleteBranchOnMerge);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  // After a refresh the chosen method may no longer work (e.g. fast-forward once the target moved): pick one that does.
  useEffect(() => {
    if (methods.length && !methods.includes(method)) setMethod(methods.includes(repo.settings.defaultMergeMethod) ? repo.settings.defaultMergeMethod : methods[0]!);
  }, [methods.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  // The server lists the methods that work right now and the reasons that block merging; a branch whose merge commit
  // would conflict can still be mergeable by rebasing (status "conflict", methods ["rebase"], no blockers).
  const canMerge = c.permissions.merge && m.blockers.length === 0 && methods.length > 0 && methods.includes(method);
  const status: { icon: ReactNode; text: ReactNode; tone: string } =
    m.status === "checking" ? { icon: <RefreshCw className="size-5 animate-spin text-muted" />, text: "Checking whether this can be merged…", tone: "" }
    : m.status === "mergeable" ? { icon: <CheckCircle2 className="size-5 text-success" />, text: "This branch has no conflicts with the target branch.", tone: "" }
    : m.status === "conflict" && methods.length > 0 ? { icon: <AlertTriangle className="size-5 text-warn" />, text: "A merge commit would conflict, but the changes can still be merged with the methods offered below.", tone: "" }
    : m.status === "conflict" ? { icon: <AlertTriangle className="size-5 text-warn" />, text: "This branch has conflicts that must be resolved.", tone: "" }
    : m.status === "up_to_date" ? { icon: <CheckCircle2 className="size-5 text-muted" />, text: "Nothing to merge: the target already contains these commits.", tone: "" }
    : m.status === "source_missing" ? { icon: <XCircle className="size-5 text-danger" />, text: "The source branch or fork no longer exists.", tone: "" }
    : { icon: <XCircle className="size-5 text-danger" />, text: "The target branch no longer exists.", tone: "" };
  const merge = async () => {
    setBusy(true);
    try {
      const body = { method, expectedHeadSha: c.headSha, ...(title && method !== "fast_forward" && method !== "rebase" ? { commitTitle: title } : {}), ...(message && (method === "merge" || method === "squash") ? { commitMessage: message } : {}), ...(c.kind === "merge_request" && del ? { deleteSourceBranch: true } : {}) };
      const next = await api.post<ChangeRequest>(`${apiBase}/changes/${c.number}/merge`, body);
      qc.setQueryData(["change", apiBase, String(c.number)], next);
      toast.success("Merged");
      refresh();
    } catch (e) {
      if (e instanceof ApiError && e.status === 412) {
        const blockers = (e.details as { blockers?: string[] } | undefined)?.blockers;
        toast.error(blockers?.length ? blockers.join("; ") : e.message);
      } else toast.error(errorMessage(e));
      refresh();
    } finally { setBusy(false); }
  };
  return (
    <div className="rounded-xl border-2 border-line bg-panel" aria-label="Merge box">
      <div className="flex items-start gap-3 p-4">
        {status.icon}
        <div className="min-w-0 flex-1 space-y-1 text-sm">
          <p className="font-medium">{status.text}</p>
          {m.conflicts.length > 0 && (
            <ul className="list-inside list-disc font-mono text-xs text-fg2">{m.conflicts.map((p) => <li key={p}>{p}</li>)}</ul>
          )}
          {m.blockers.length > 0 && <ul className="space-y-0.5 text-xs text-warn">{m.blockers.map((b) => <li key={b} className="flex items-center gap-1"><AlertTriangle className="size-3.5" />{b}</li>)}</ul>}
        </div>
        <Button size="sm" variant="ghost" aria-label="Refresh merge status" loading={checking} onClick={async () => { setChecking(true); await qc.invalidateQueries({ queryKey: ["change", apiBase, String(c.number)] }); setChecking(false); }}><RefreshCw /></Button>
      </div>
      {c.permissions.merge && m.status !== "source_missing" && m.status !== "target_missing" && m.status !== "up_to_date" && (
        <div className="space-y-3 border-t border-line p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Select aria-label="Merge method" value={method} onChange={(e) => setMethod(e.target.value as MergeMethod)}>
              {repo.settings.mergeMethods.map((mm) => <option key={mm} value={mm} disabled={!methods.includes(mm)}>{METHOD_LABELS[mm]}{!methods.includes(mm) ? " (not possible)" : ""}</option>)}
            </Select>
            {c.kind === "merge_request" && c.permissions.pushToSource && c.sourceBranchExists && <Checkbox checked={del} onChange={setDel} label="Delete the source branch" />}
          </div>
          {(method === "merge" || method === "squash") && (
            <div className="space-y-2">
              <Input aria-label="Commit title" placeholder={method === "squash" ? `${c.title} (#${c.number})` : `Merge ${kindLabel(c.kind)} #${c.number}`} value={title} onChange={(e) => setTitle(e.target.value)} />
              <Textarea aria-label="Commit message" rows={3} placeholder="Commit message (optional)" value={message} onChange={(e) => setMessage(e.target.value)} />
            </div>
          )}
          <Button variant="primary" loading={busy} disabled={!canMerge} onClick={merge}><GitMerge />{METHOD_LABELS[method]}</Button>
        </div>
      )}
      {!c.permissions.merge && <p className="border-t border-line px-4 py-2 text-xs text-muted">Only people allowed to merge into <span className="font-mono"><SafeText text={c.targetBranch} /></span> can merge this.</p>}
    </div>
  );
}

// ---------- Files changed ----------

interface Pending { path: string; side: DiffSide; line: number; body: string }

function FilesTab({ c }: { c: ChangeRequest }) {
  const { apiBase, base } = useRepo();
  const me = useMeOptional().data;
  const refresh = useRefreshChange();
  const [sp, setSp] = useSearchParams();
  const w = sp.get("w") === "1";
  const diff = useQuery({ placeholderData: keepPreviousData, queryKey: ["change-diff", apiBase, c.number, c.headSha, w], queryFn: () => api.get<DiffResult>(`${apiBase}/changes/${c.number}/diff`, { query: { w: w ? 1 : undefined }, noAuthRedirect: true }) });
  const comments = useQuery({ queryKey: ["change-comments", apiBase, c.number], queryFn: () => api.get<ChangeComment[]>(`${apiBase}/changes/${c.number}/comments`, { noAuthRedirect: true }) });
  const [composer, setComposer] = useState<{ path: string; side: DiffSide; line: number } | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [reviewOpen, setReviewOpen] = useState(false);
  const threads = useMemo(() => {
    const all = comments.data ?? [];
    const replies = new Map<string, ChangeComment[]>();
    for (const cm of all) if (cm.inReplyToId) replies.set(cm.inReplyToId, [...(replies.get(cm.inReplyToId) ?? []), cm]);
    const roots = all.filter((cm) => !cm.inReplyToId && cm.position);
    const byLine = new Map<string, ChangeComment[]>();
    const outdated: ChangeComment[] = [];
    for (const r of roots) {
      if (r.position!.outdated) { outdated.push(r); continue; }
      const k = `${r.position!.path}:${r.position!.side}:${r.position!.line}`;
      byLine.set(k, [...(byLine.get(k) ?? []), r]);
    }
    const perFile = new Map<string, number>();
    for (const r of roots) perFile.set(r.position!.path, (perFile.get(r.position!.path) ?? 0) + 1 + (replies.get(r.id)?.length ?? 0));
    return { byLine, replies, outdated, perFile };
  }, [comments.data]);
  const canComment = c.permissions.comment && !!me;
  const lineExtras = (path: string, side: DiffSide, line: number) => {
    const k = `${path}:${side}:${line}`;
    const ts = threads.byLine.get(k) ?? [];
    const pend = pending.filter((p) => p.path === path && p.side === side && p.line === line);
    const composing = composer && composer.path === path && composer.side === side && composer.line === line;
    if (!ts.length && !pend.length && !composing) return null;
    return (
      <div key={k} className="space-y-2">
        {ts.map((t) => <Thread key={t.id} root={t} replies={threads.replies.get(t.id) ?? []} c={c} compact />)}
        {pend.map((p, i) => (
          <div key={i} className="max-w-3xl rounded-xl border border-dashed border-accent bg-panel p-3">
            <div className="mb-1 flex items-center gap-2 text-xs"><Badge tone="accent">Pending</Badge><button className="ml-auto text-muted hover:text-danger" onClick={() => setPending(pending.filter((x) => x !== p))}>Remove</button></div>
            <Markdown>{p.body}</Markdown>
          </div>
        ))}
        {composing && <LineComposer c={c} pos={composer} hasPending={pending.length > 0} onCancel={() => { setComposer(null); restoreCommentFocus(); }}
          onPending={(body) => { setPending([...pending, { ...composer, body }]); setComposer(null); restoreCommentFocus(); }}
          onPosted={() => { setComposer(null); refresh(); restoreCommentFocus(); }} />}
      </div>
    );
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {c.headSha && <span className="text-xs text-muted">Showing changes up to <ShaLink sha={c.headSha} /></span>}
        {canComment && c.state === "open" && (
          <Button className="ml-auto" variant="primary" size="sm" onClick={() => setReviewOpen(true)}>
            Review changes{pending.length > 0 && <span className="rounded-full bg-white/25 px-1.5 text-[11px]">{pending.length}</span>}
          </Button>
        )}
      </div>
      {threads.outdated.length > 0 && (
        <details className="rounded-xl border border-line bg-panel p-3 text-sm">
          <summary className="cursor-pointer text-fg2">{pluralize(threads.outdated.length, "outdated comment")}</summary>
          <div className="mt-2 space-y-2">{threads.outdated.map((t) => <Thread key={t.id} root={t} replies={threads.replies.get(t.id) ?? []} c={c} />)}</div>
        </details>
      )}
      {diff.isLoading ? <DiffLoading /> : diff.error ? <ErrorState error={diff.error} /> : (
        <DiffViewer diff={diff.data!} whitespace={w}
          onWhitespace={(v) => setSp(v ? { w: "1" } : {}, { replace: true })}
          lineExtras={lineExtras}
          onLineComment={canComment && c.state === "open" ? (path, side, line) => setComposer({ path, side, line }) : undefined}
          fileHref={(f) => (c.kind === "merge_request" && f.status !== "deleted" ? blobUrl(base, c.headSha, f.path) : null)}
          fileBadge={(p) => threads.perFile.get(p) ? <span className="flex items-center gap-0.5 text-xs text-muted"><MessageSquare className="size-3" />{threads.perFile.get(p)}</span> : null}
          loadFile={async (path) => (await api.get<DiffResult>(`${apiBase}/changes/${c.number}/diff`, { query: { path, w: w ? 1 : undefined } })).files.find((f) => f.path === path)} />
      )}
      <ReviewDialog open={reviewOpen} onOpenChange={setReviewOpen} c={c} pending={pending} onDone={() => { setPending([]); refresh(); }} isAuthor={me?.user.id === c.author?.id} />
    </div>
  );
}

function LineComposer({ c, pos, hasPending, onCancel, onPending, onPosted }: { c: ChangeRequest; pos: { path: string; side: DiffSide; line: number }; hasPending: boolean; onCancel: () => void; onPending: (body: string) => void; onPosted: () => void }) {
  const { apiBase } = useRepo();
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="max-w-3xl space-y-2 rounded-xl border border-line bg-panel p-2" role="group" aria-label={`Comment on line ${pos.line} of ${pos.path}`}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onCancel(); } }}>
      <p className="text-xs text-muted">Comment on {pos.side === "old" ? "the old version, " : ""}line {pos.line}</p>
      <MarkdownEditor value={body} onChange={setBody} rows={3} autoFocus label="Inline comment" />
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" onClick={onCancel}>Cancel</Button>
        <Button size="sm" loading={busy} disabled={!body.trim()} onClick={async () => {
          setBusy(true);
          try { await api.post(`${apiBase}/changes/${c.number}/comments`, { body, position: { ...pos, commitSha: c.headSha } }); onPosted(); }
          catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
        }}>Add single comment</Button>
        <Button size="sm" variant="primary" disabled={!body.trim()} onClick={() => onPending(body)}>{hasPending ? "Add review comment" : "Start a review"}</Button>
      </div>
    </div>
  );
}

function ReviewDialog({ open, onOpenChange, c, pending, onDone, isAuthor }: { open: boolean; onOpenChange: (o: boolean) => void; c: ChangeRequest; pending: Pending[]; onDone: () => void; isAuthor: boolean }) {
  const { apiBase } = useRepo();
  const [state, setState] = useState<ReviewState>("commented");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const opts: { value: ReviewState; label: string; text: string; disabled?: boolean }[] = [
    { value: "commented", label: "Comment", text: "General feedback without explicit approval." },
    { value: "approved", label: "Approve", text: "Approve merging these changes.", disabled: isAuthor || !c.permissions.review },
    { value: "changes_requested", label: "Request changes", text: "Feedback that must be addressed before merging.", disabled: isAuthor || !c.permissions.review },
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Finish your review" description={pending.length ? `${pluralize(pending.length, "pending comment")} will be submitted with it.` : undefined}
      footer={<>
        <Button onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button variant="primary" loading={busy} disabled={state === "commented" && !body.trim() && !pending.length} onClick={async () => {
          setBusy(true);
          try {
            await api.post(`${apiBase}/changes/${c.number}/reviews`, { state, body, commitSha: c.headSha, comments: pending.map(({ path, side, line, body }) => ({ path, side, line, body })) });
            toast.success("Review submitted");
            setBody(""); setState("commented");
            onOpenChange(false);
            onDone();
          } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
        }}>Submit review</Button>
      </>}>
      <div className="space-y-3">
        <MarkdownEditor value={body} onChange={setBody} rows={4} label="Review summary" placeholder="Leave a summary (optional)" />
        <div role="radiogroup" aria-label="Review state" className="space-y-1.5">
          {opts.map((o) => (
            <label key={o.value} className={cn("flex gap-2 text-sm", o.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer")} title={o.disabled && isAuthor ? "You cannot approve or request changes on your own change" : undefined}>
              <input type="radio" name="review-state" className="mt-1" checked={state === o.value} disabled={o.disabled} onChange={() => setState(o.value)} />
              <span><span className="font-medium">{o.label}</span><span className="block text-xs text-muted">{o.text}</span></span>
            </label>
          ))}
        </div>
      </div>
    </Dialog>
  );
}

