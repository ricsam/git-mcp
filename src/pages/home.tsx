import { useMutation } from "@tanstack/react-query";
import { BookPlus, Check, Compass, Mail, UsersRound, X } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { PRODUCT_NAME } from "../../shared/brand";
import { ROLE_LABELS } from "../../shared/roles";
import type { RepoInvitation, RepoSummary } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import { flattenPages, useConfig, useGroups, useInvalidate, useInvitations, useMeOptional, useRepos, type RepoListParams } from "../lib/queries";
import { useDebounced } from "../lib/useDebounced";
import { GroupRow, RepoFilters, RepoList } from "../components/RepoList";
import { Button, Card, Container, EmptyState, ErrorState, LoadMore, RelativeTime, Tabs, VisibilityBadge } from "../components/ui";
import { toast } from "sonner";

export function HomePage() {
  const me = useMeOptional().data;
  if (!me) return <ExplorePage intro />;
  return <Dashboard />;
}

export function InvitationList({ invitations }: { invitations: RepoInvitation[] }) {
  const invalidate = useInvalidate();
  const navigate = useNavigate();
  const accept = useMutation({
    mutationFn: (id: string) => api.post<RepoSummary>(`/api/me/invitations/${id}/accept`),
    onSuccess: (repo) => {
      invalidate("invitations", "me", "repos");
      toast.success(`You now have access to ${repo.fullName}`);
      navigate(`/${repo.fullName}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const decline = useMutation({
    mutationFn: (id: string) => api.post(`/api/me/invitations/${id}/decline`),
    onSuccess: () => {
      invalidate("invitations", "me");
      toast.success("Invitation declined");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <ul className="divide-y divide-line">
      {invitations.map((inv) => (
        <li key={inv.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{inv.repo.fullName}</span>
              <VisibilityBadge visibility={inv.repo.visibility} />
            </div>
            <p className="text-sm text-fg2">
              {inv.inviter ? <>{inv.inviter.name} invited you</> : <>You were invited</>} with <span className="font-medium">{ROLE_LABELS[inv.role]}</span> access ·{" "}
              <span className="text-muted">
                expires <RelativeTime at={inv.expiresAt} />
              </span>
            </p>
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => decline.mutate(inv.id)} loading={decline.isPending && decline.variables === inv.id}>
              <X />
              Decline
            </Button>
            <Button size="sm" variant="primary" onClick={() => accept.mutate(inv.id)} loading={accept.isPending && accept.variables === inv.id}>
              <Check />
              Accept
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Dashboard() {
  const me = useMeOptional().data!;
  const [filter, setFilter] = useState("");
  const q = useDebounced(filter);
  const mine = useRepos({ scope: "member", q, sort: "updated" });
  const recent = useRepos({ scope: "explore", sort: "pushed", limit: 8 });
  const invitations = useInvitations(me.pendingInvitations > 0);
  const repos = flattenPages(mine.data);
  return (
    <Container className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0 space-y-6">
        {invitations.data && invitations.data.length > 0 && (
          <section className="rounded-xl border border-accent/40 bg-panel">
            <div className="flex items-center gap-2 border-b border-line px-4 py-3">
              <Mail className="size-4 text-accent" />
              <h2 className="text-[15px] font-semibold">Pending invitations</h2>
            </div>
            <InvitationList invitations={invitations.data} />
          </section>
        )}
        <section className="rounded-xl border border-line bg-panel">
          <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
            <h2 className="text-[15px] font-semibold">Your repositories</h2>
            <input
              type="search"
              aria-label="Filter your repositories"
              placeholder="Filter…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="ml-auto h-8 w-44 rounded-lg border border-line bg-panel px-2.5 text-sm focus:border-accent focus:outline-none"
            />
            <Link to="/new">
              <Button size="sm" variant="primary">
                <BookPlus />
                New
              </Button>
            </Link>
          </div>
          {mine.isError ? (
            <ErrorState error={mine.error} retry={() => mine.refetch()} />
          ) : (
            <RepoList
              repos={repos}
              loading={mine.isLoading}
              empty={
                q ? (
                  <p className="px-4 py-8 text-center text-sm text-muted">No repositories match "{q}".</p>
                ) : (
                  <EmptyState icon={<BookPlus />} title="No repositories yet" action={<Link to="/new"><Button variant="primary">Create a repository</Button></Link>}>
                    Create a repository, or ask someone to invite you to theirs.
                  </EmptyState>
                )
              }
            />
          )}
          <LoadMore hasMore={!!mine.hasNextPage} loading={mine.isFetchingNextPage} onLoad={() => mine.fetchNextPage()} />
        </section>
      </div>
      <aside className="space-y-6">
        <Card
          title="Your groups"
          actions={
            <Link to="/groups/new" className="text-sm text-accent hover:underline">
              New group
            </Link>
          }
          className="[&>div:last-child]:p-0"
        >
          {me.groups.length === 0 ? (
            <p className="px-5 py-4 text-sm text-muted">You aren't in any group yet.</p>
          ) : (
            <ul className="divide-y divide-line">
              {me.groups.map((g) => (
                <li key={g.id} className="flex items-center gap-2 px-5 py-2.5 text-sm">
                  <UsersRound className="size-4 text-muted" />
                  <Link to={`/${g.slug}`} className="min-w-0 flex-1 truncate font-medium hover:text-accent hover:underline">
                    {g.name}
                  </Link>
                  <span className="text-xs text-muted">{ROLE_LABELS[g.myRole]}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card
          title="Recently pushed"
          actions={
            <Link to="/explore" className="text-sm text-accent hover:underline">
              Explore
            </Link>
          }
          className="[&>div:last-child]:p-0"
        >
          {(() => {
            const items = (recent.data?.pages[0]?.items ?? []).filter((r) => r.pushedAt);
            if (recent.isLoading) return <p className="px-5 py-4 text-sm text-muted">Loading…</p>;
            if (items.length === 0) return <p className="px-5 py-4 text-sm text-muted">Nothing pushed yet.</p>;
            return (
              <ul className="divide-y divide-line">
                {items.map((r) => (
                  <li key={r.id} className="px-5 py-2.5 text-sm">
                    <Link to={`/${r.fullName}`} className="font-medium hover:text-accent hover:underline">
                      {r.fullName}
                    </Link>
                    <div className="text-xs text-muted">
                      pushed <RelativeTime at={r.pushedAt} />
                    </div>
                  </li>
                ))}
              </ul>
            );
          })()}
        </Card>
      </aside>
    </Container>
  );
}

export function ExplorePage({ intro }: { intro?: boolean } = {}) {
  const [params, setParams] = useSearchParams();
  const me = useMeOptional().data;
  const config = useConfig().data;
  const tab = params.get("tab") === "groups" && me ? "groups" : "repositories";
  const [filters, setFilters] = useState<RepoListParams>({ q: params.get("q") ?? "", sort: "updated", visibility: "" });
  const q = useDebounced(filters.q ?? "");
  const repos = useRepos({ scope: "explore", q, sort: filters.sort, visibility: filters.visibility }, tab === "repositories");
  const [groupQ, setGroupQ] = useState("");
  const gq = useDebounced(groupQ);
  const groups = useGroups("all", gq, tab === "groups" && !!me);
  return (
    <Container className="max-w-4xl">
      {intro && (
        <div className="mb-6 rounded-2xl border border-line bg-panel p-6">
          <h1 className="text-2xl font-semibold tracking-tight">Welcome to {PRODUCT_NAME}</h1>
          <p className="mt-1 text-sm text-fg2">Browse the public repositories on this server, or sign in to see everything you have access to.</p>
          <div className="mt-4 flex gap-2">
            <Link to="/login">
              <Button variant="primary">Sign in</Button>
            </Link>
          </div>
        </div>
      )}
      {!intro && (
        <h1 className="mb-4 flex items-center gap-2 text-xl font-semibold">
          <Compass className="size-5 text-muted" />
          Explore
        </h1>
      )}
      <Tabs
        value={tab}
        onValueChange={(v) => setParams(v === "groups" ? { tab: "groups" } : {}, { replace: true })}
        tabs={me ? [{ value: "repositories", label: "Repositories" }, { value: "groups", label: "Groups" }] : [{ value: "repositories", label: "Repositories" }]}
      >
        <div className="mt-4">
          {tab === "repositories" ? (
            <>
              <RepoFilters value={filters} onChange={setFilters} showVisibility={!!me} />
              <div className="mt-4 rounded-xl border border-line bg-panel">
                {repos.isError ? (
                  <ErrorState error={repos.error} retry={() => repos.refetch()} />
                ) : (
                  <RepoList
                    repos={flattenPages(repos.data)}
                    loading={repos.isLoading}
                    empty={
                      <p className="px-4 py-10 text-center text-sm text-muted">
                        {q ? `No repositories match "${q}".` : me ? "No repositories you can see yet." : config?.allowPublicRepos === false ? "This server has no public repositories. Sign in to see more." : "No public repositories yet."}
                      </p>
                    }
                  />
                )}
                <LoadMore hasMore={!!repos.hasNextPage} loading={repos.isFetchingNextPage} onLoad={() => repos.fetchNextPage()} />
              </div>
            </>
          ) : (
            <>
              <input
                type="search"
                aria-label="Find a group"
                placeholder="Find a group…"
                value={groupQ}
                onChange={(e) => setGroupQ(e.target.value)}
                className="h-9 w-full rounded-lg border border-line bg-panel px-3 text-sm focus:border-accent focus:outline-none"
              />
              <div className="mt-4 rounded-xl border border-line bg-panel">
                {groups.isError ? (
                  <ErrorState error={groups.error} />
                ) : groups.isLoading ? (
                  <p className="p-4 text-sm text-muted">Loading…</p>
                ) : groups.data?.length ? (
                  <ul className="divide-y divide-line">
                    {groups.data.map((g) => (
                      <GroupRow key={g.id} group={g} />
                    ))}
                  </ul>
                ) : (
                  <p className="px-4 py-10 text-center text-sm text-muted">No groups found.</p>
                )}
              </div>
            </>
          )}
        </div>
      </Tabs>
    </Container>
  );
}
