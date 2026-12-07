/**
 * Repository pages (/:owner/:repo/*): layout (header, actions, tabs) and routes. Pages live in sibling files.
 */
import { SafeText } from "../lib/unicode";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as Popover from "@radix-ui/react-popover";
import { Archive, BookMarked, Code2, Download, GitFork, GitMerge, GitPullRequest, Settings } from "lucide-react";
import { lazy, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { Link, NavLink, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import type { Repository } from "../../shared/types";
import { atLeast } from "../../shared/roles";
import { api, ApiError, errorMessage, repoPath } from "../lib/api";
import { useConfig, useMeOptional } from "../lib/queries";
import { cn } from "../lib/format";
import { Badge, Button, CopyButton, Dialog, ErrorState, Field, Input, PageLoader, Select, Tooltip, VisibilityBadge } from "../components/ui";
import { NotFound } from "../components/NotFound";
import { sshCloneUrls } from "../pages/connect";
import { makeCtx, RepoContext, useRepo } from "./common";
import "./repo.css";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const named = <M extends Record<string, unknown>, P = {}>(load: () => Promise<M>, key: keyof M) =>
  lazy(() => load().then((m) => ({ default: m[key] as ComponentType<P> })));
const CodePage = named(() => import("./code"), "CodePage");
const FilePage = named(() => import("./code"), "FilePage");
const BlamePage = named(() => import("./code"), "BlamePage");
const HistoryPage = named(() => import("./history"), "HistoryPage");
const CommitPage = named(() => import("./history"), "CommitPage");
const BranchesPage = named(() => import("./refs"), "BranchesPage");
const TagsPage = named(() => import("./refs"), "TagsPage");
const ForksPage = named(() => import("./refs"), "ForksPage");
const ComparePage = named(() => import("./compare"), "ComparePage");
type KindProps = { kind: "merge_request" | "pull_request" };
const ChangeListPage = named<typeof import("./changes"), KindProps>(() => import("./changes"), "ChangeListPage");
const ChangePage = named<typeof import("./changes"), KindProps>(() => import("./changes"), "ChangePage");
const RepoSettings = named(() => import("./settings"), "RepoSettings");

export function useRepoQuery(owner: string, name: string) {
  return useQuery({
    queryKey: ["repo", owner.toLowerCase(), name.toLowerCase()],
    queryFn: () => api.get<Repository>(repoPath(owner, name), { noAuthRedirect: true }),
  });
}

export default function RepoApp() {
  const { owner = "", repo: rawName = "" } = useParams();
  const name = rawName.replace(/\.git$/, "");
  const q = useRepoQuery(owner, name);
  if (q.isLoading) return <PageLoader />;
  if (q.error) {
    if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 401 || q.error.status === 403)) return <NotFound />;
    return <ErrorState error={q.error} retry={() => q.refetch()} />;
  }
  const repo = q.data!;
  return (
    <RepoContext.Provider value={makeCtx(repo, owner, name)}>
      <RepoHeader />
      <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route index element={<CodePage />} />
          <Route path="tree/*" element={<CodePage />} />
          <Route path="blob/*" element={<FilePage />} />
          <Route path="blame/*" element={<BlamePage />} />
          <Route path="commits/*" element={<HistoryPage />} />
          <Route path="commit/:sha" element={<CommitPage />} />
          <Route path="branches" element={<BranchesPage />} />
          <Route path="tags" element={<TagsPage />} />
          <Route path="forks" element={<ForksPage />} />
          <Route path="compare" element={<ComparePage />} />
          <Route path="compare/*" element={<ComparePage />} />
          <Route path="merge-requests" element={<ChangeListPage kind="merge_request" />} />
          <Route path="merge-requests/:number/*" element={<ChangePage kind="merge_request" />} />
          <Route path="pulls" element={<ChangeListPage kind="pull_request" />} />
          <Route path="pulls/:number/*" element={<ChangePage kind="pull_request" />} />
          <Route path="settings/*" element={repo.permissions.maintain ? <RepoSettings /> : <NotFound />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </RepoContext.Provider>
  );
}

function RepoHeader() {
  const { repo, base } = useRepo();
  const loc = useLocation();
  const sub = loc.pathname.slice(base.length).split("/")[1] ?? "";
  const codeActive = !["merge-requests", "pulls", "settings"].includes(sub);
  const tab = (to: string, icon: ReactNode, label: string, active: boolean, count?: number) => (
    <NavLink to={to} className={cn("-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm whitespace-nowrap [&_svg]:size-4 [&_svg]:text-muted", active ? "border-accent font-medium text-fg" : "border-transparent text-fg2 hover:text-fg")}>
      {icon}
      {label}
      {count !== undefined && count > 0 && <span className="rounded-full bg-subtle px-1.5 text-[11px] text-fg2">{count}</span>}
    </NavLink>
  );
  return (
    <div className="border-b border-line bg-panel">
      <div className="mx-auto max-w-6xl px-4 pt-4 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-lg">
              <BookMarked className="size-4 text-muted" />
              <Link to={`/${repo.owner.path}`} className="text-accent hover:underline">{repo.owner.path}</Link>
              <span className="text-muted">/</span>
              <Link to={base} className="font-semibold text-accent hover:underline"><SafeText text={repo.name} /></Link>
              <VisibilityBadge visibility={repo.visibility} />
              {repo.archived && <Badge tone="warn"><Archive />Archived</Badge>}
            </div>
            {repo.parent && (
              <p className="mt-0.5 text-xs text-muted">forked from <Link className="text-accent hover:underline" to={`/${repo.parent.fullName}`}>{repo.parent.fullName}</Link></p>
            )}
            {!repo.parent && repo.isFork && <p className="mt-0.5 text-xs text-muted">fork</p>}
          </div>
          <div className="flex items-center gap-2">
            <ForkButton />
            <CloneButton />
          </div>
        </div>
        {repo.archived && (
          <div className="mt-3 rounded-lg border border-line bg-warn-surface px-3 py-2 text-sm text-warn">This repository is archived. It is read-only: no pushes, merge requests or comments.</div>
        )}
        <nav className="mt-3 flex gap-1 overflow-x-auto" aria-label="Repository">
          {tab(base, <Code2 />, "Code", codeActive)}
          {tab(`${base}/merge-requests`, <GitMerge />, "Merge requests", sub === "merge-requests", repo.openMergeRequests)}
          {tab(`${base}/pulls`, <GitPullRequest />, "Pull requests", sub === "pulls", repo.openPullRequests)}
          {repo.permissions.maintain && tab(`${base}/settings`, <Settings />, "Settings", sub === "settings")}
        </nav>
      </div>
    </div>
  );
}

function ForkButton() {
  const { repo, apiBase } = useRepo();
  const me = useMeOptional().data;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const namespaces = me ? [me.user.handle, ...me.groups.filter((g) => atLeast(g.myRole, "maintain")).map((g) => g.slug)] : [];
  const [ns, setNs] = useState("");
  const [name, setName] = useState(repo.name);
  const [busy, setBusy] = useState(false);
  const reason = !me ? "Sign in to fork" : !repo.settings.allowForking ? "Forking is turned off for this repository" : !repo.permissions.fork ? "You cannot fork this repository" : repo.empty ? "Nothing to fork yet: the repository is empty" : null;
  const btn = (
    <Button size="sm" disabled={!!reason} onClick={() => { setNs(namespaces[0] ?? ""); setOpen(true); }}>
      <GitFork />Fork{repo.forkCount > 0 && <span className="rounded-full bg-subtle px-1.5 text-[11px]">{repo.forkCount}</span>}
    </Button>
  );
  return (
    <>
      {reason ? <Tooltip content={reason}><span tabIndex={0}>{btn}</span></Tooltip> : btn}
      <Dialog open={open} onOpenChange={setOpen} title={`Fork ${repo.fullName}`} description="A copy of the repository in a namespace you own. You can open pull requests from it."
        footer={<>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!ns || !name} onClick={async () => {
            setBusy(true);
            try {
              const f = await api.post<Repository>(`${apiBase}/forks`, { namespace: ns, name });
              qc.invalidateQueries({ queryKey: ["repo"] });
              toast.success(`Forked to ${f.fullName}`);
              setOpen(false);
              navigate(`/${f.fullName}`);
            } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
          }}>Create fork</Button>
        </>}>
        <div className="space-y-4">
          <Field label="Owner" htmlFor="fork-ns">
            <Select id="fork-ns" className="w-full" value={ns} onChange={(e) => setNs(e.target.value)}>{namespaces.map((n) => <option key={n} value={n}>{n}</option>)}</Select>
          </Field>
          <Field label="Repository name" htmlFor="fork-name" hint={repo.visibility === "private" ? "The fork stays private; you become its admin." : `The fork keeps the ${repo.visibility} visibility.`}>
            <Input id="fork-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </div>
      </Dialog>
    </>
  );
}

function CloneButton() {
  const { repo, apiBase } = useRepo();
  const ssh = useConfig().data?.ssh;
  const sshUrl = ssh ? (sshCloneUrls(ssh, repo.fullName).scp ?? sshCloneUrls(ssh, repo.fullName).url) : repo.cloneUrls.ssh;
  const [mode, setMode] = useState<"https" | "ssh">("https");
  const url = mode === "ssh" && sshUrl ? sshUrl : repo.cloneUrls.https;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button size="sm" variant="primary"><Code2 />Clone</Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={4} className="z-50 w-96 max-w-[calc(100vw-2rem)] space-y-3 rounded-xl border border-line bg-panel p-4 shadow-pop">
          <div className="flex gap-1 text-xs">
            {(["https", ...(sshUrl ? ["ssh"] : [])] as const).map((m) => (
              <button key={m} className={cn("rounded-md px-2 py-1 uppercase", mode === m ? "bg-selected font-medium text-accent" : "text-muted hover:bg-hover")} onClick={() => setMode(m as "https" | "ssh")}>{m}</button>
            ))}
          </div>
          <div className="flex gap-2">
            <Input readOnly value={url} aria-label="Clone URL" className="font-mono text-xs" onFocus={(e) => e.target.select()} />
            <CopyButton text={url} size="icon" label="Copy clone URL" />
          </div>
          <p className="text-xs text-muted">
            {mode === "https" ? "Use a personal access token as the password." : "Add your SSH key to your account first."}{" "}
            <Link to="/connect" className="text-accent hover:underline">Set up tokens and keys</Link>
          </p>
          {!repo.empty && (
            <a href={`${apiBase}/archive?ref=${encodeURIComponent(repo.defaultBranch)}&format=zip`} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm hover:bg-hover">
              <Download className="size-4 text-muted" />Download ZIP
            </a>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

