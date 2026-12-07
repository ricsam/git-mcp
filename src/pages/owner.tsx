import { useMutation } from "@tanstack/react-query";
import { BookPlus, LogOut, Trash2, UserMinus, UsersRound } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { slugProblem } from "../../shared/names";
import { ROLE_DESCRIPTIONS, ROLE_LABELS, REPO_ROLES } from "../../shared/roles";
import type { Group, GroupDetail, GroupMember, GroupRole, NamespaceDetail } from "../../shared/types";
import { api, ApiError, errorMessage } from "../lib/api";
import { pluralize } from "../lib/format";
import { flattenPages, useConfig, useGroup, useInvalidate, useMeOptional, useNamespace, useNamespaceRepos, type RepoListParams } from "../lib/queries";
import { useDebounced } from "../lib/useDebounced";
import { RepoFilters, RepoList } from "../components/RepoList";
import { Avatar, Badge, Button, Card, ConfirmDialog, Container, ErrorState, Field, Input, LoadMore, PageLoader, RelativeTime, RoleSelect, Tabs, Textarea, UserPicker } from "../components/ui";
import { NotFound } from "../components/NotFound";

/** /:owner — a user's profile or a group page. */
export function OwnerPage() {
  const { owner = "" } = useParams();
  const ns = useNamespace(owner);
  if (ns.isLoading) return <PageLoader />;
  if (ns.error instanceof ApiError && ns.error.status === 404) return <NotFound />;
  if (ns.isError) return <ErrorState error={ns.error} retry={() => ns.refetch()} />;
  const d = ns.data!;
  if (d.namespace.kind === "group") return <GroupPage ns={d} />;
  return <UserProfile ns={d} />;
}

function NamespaceRepos({ ns }: { ns: NamespaceDetail }) {
  const [filters, setFilters] = useState<RepoListParams>({ q: "", sort: "updated" });
  const q = useDebounced(filters.q ?? "");
  const repos = useNamespaceRepos(ns.namespace.path, { q, sort: filters.sort });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-1">
          <RepoFilters value={filters} onChange={setFilters} showVisibility={false} />
        </div>
        {ns.canCreateRepos && (
          <Link to={`/new?owner=${encodeURIComponent(ns.namespace.path)}`}>
            <Button variant="primary">
              <BookPlus />
              New repository
            </Button>
          </Link>
        )}
      </div>
      <div className="rounded-xl border border-line bg-panel">
        {repos.isError ? (
          <ErrorState error={repos.error} />
        ) : (
          <RepoList
            repos={flattenPages(repos.data)}
            showOwner={false}
            loading={repos.isLoading}
            empty={<p className="px-4 py-10 text-center text-sm text-muted">{q ? `No repositories match "${q}".` : "No repositories you can see here yet."}</p>}
          />
        )}
        <LoadMore hasMore={!!repos.hasNextPage} loading={repos.isFetchingNextPage} onLoad={() => repos.fetchNextPage()} />
      </div>
    </div>
  );
}

function UserProfile({ ns }: { ns: NamespaceDetail }) {
  const me = useMeOptional().data;
  const isMe = me?.user.id === ns.namespace.id;
  return (
    <Container className="grid gap-8 md:grid-cols-[240px_minmax(0,1fr)]">
      <aside>
        <Avatar name={ns.namespace.name} className="size-24 text-2xl md:size-40 md:text-4xl" />
        <h1 className="mt-4 text-xl font-semibold">{ns.namespace.name}</h1>
        <p className="text-muted">@{ns.namespace.path}</p>
        {isMe && (
          <Link to="/settings" className="mt-4 block">
            <Button className="w-full justify-center">Edit profile</Button>
          </Link>
        )}
      </aside>
      <section>
        <h2 className="mb-3 text-[15px] font-semibold">Repositories</h2>
        <NamespaceRepos ns={ns} />
      </section>
    </Container>
  );
}

function GroupPage({ ns }: { ns: NamespaceDetail }) {
  const detail = useGroup(ns.namespace.path);
  const me = useMeOptional().data;
  const [params, setParams] = useSearchParams();
  const g = detail.data?.group ?? ns.group!;
  const canAdmin = me?.user.role === "admin" || g.myRole === "admin";
  const tab = params.get("tab") ?? "repositories";
  const tabs = [
    { value: "repositories", label: "Repositories" },
    ...(me ? [{ value: "members", label: `Members (${g.memberCount})` }] : []),
    ...(canAdmin ? [{ value: "settings", label: "Settings" }] : []),
  ];
  const active = tabs.some((t) => t.value === tab) ? tab : "repositories";
  return (
    <div>
      <div className="border-b border-line bg-panel">
        <Container className="pb-0">
          <div className="flex items-start gap-4">
            <Avatar name={g.name} className="size-16 rounded-xl text-xl" />
            <div className="min-w-0 flex-1">
              <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold">
                {g.name}
                <Badge>
                  <UsersRound />
                  Group
                </Badge>
                {g.myRole && <Badge tone="accent">Your role: {ROLE_LABELS[g.myRole]}</Badge>}
              </h1>
              <p className="text-sm text-muted">@{g.slug}</p>
              {g.description && <p className="mt-1 text-sm text-fg2">{g.description}</p>}
            </div>
          </div>
          <div className="mt-5">
            <Tabs value={active} onValueChange={(v) => setParams(v === "repositories" ? {} : { tab: v }, { replace: true })} tabs={tabs}>
              {null}
            </Tabs>
          </div>
        </Container>
      </div>
      <Container>
        {active === "repositories" && <NamespaceRepos ns={ns} />}
        {active === "members" && (detail.isLoading ? <PageLoader /> : detail.isError ? <ErrorState error={detail.error} /> : <Members detail={detail.data!} canAdmin={canAdmin} />)}
        {active === "settings" && canAdmin && <GroupSettings group={g} />}
      </Container>
    </div>
  );
}

function Members({ detail, canAdmin }: { detail: GroupDetail; canAdmin: boolean }) {
  const me = useMeOptional().data!;
  const invalidate = useInvalidate();
  const navigate = useNavigate();
  const g = detail.group;
  const base = `/api/groups/${encodeURIComponent(g.slug)}/members`;
  const [newRole, setNewRole] = useState<GroupRole>("write");
  const [removing, setRemoving] = useState<GroupMember | null>(null);
  const refresh = () => invalidate("group", "namespace", "me", "groups");
  const setRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: GroupRole }) => api.put<GroupMember>(`${base}/${userId}`, { role }),
    onSuccess: (_m, v) => {
      refresh();
      toast.success(`Role changed to ${ROLE_LABELS[v.role]}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const add = useMutation({
    mutationFn: (userId: string) => api.put<GroupMember>(`${base}/${userId}`, { role: newRole }),
    onSuccess: (m) => {
      refresh();
      toast.success(`Added ${m.user.name} as ${ROLE_LABELS[m.role]}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const isSelf = removing?.user.id === me.user.id;
  return (
    <div className="space-y-6">
      {canAdmin && (
        <Card title="Add a member" description="Members get their role on every repository in this group.">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_180px]">
            <UserPicker onSelect={(u) => add.mutate(u.id)} exclude={detail.members.map((m) => m.user.id)} />
            <RoleSelect value={newRole} onChange={setNewRole} aria-label="Role for new member" />
          </div>
          <p className="mt-2 text-xs text-muted">
            {ROLE_LABELS[newRole]}: {ROLE_DESCRIPTIONS[newRole]}.
          </p>
        </Card>
      )}
      <section className="rounded-xl border border-line bg-panel">
        <div className="border-b border-line px-4 py-3 text-[15px] font-semibold">{pluralize(detail.members.length, "member")}</div>
        <ul className="divide-y divide-line">
          {detail.members.map((m) => (
            <li key={m.user.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Avatar name={m.user.name} />
              <div className="min-w-0 flex-1">
                <Link to={`/${m.user.handle}`} className="font-medium hover:text-accent hover:underline">
                  {m.user.name}
                </Link>
                <span className="ml-2 text-xs text-muted">@{m.user.handle}</span>
                <div className="text-xs text-muted">
                  joined <RelativeTime at={m.addedAt} />
                </div>
              </div>
              {canAdmin ? (
                <select
                  aria-label={`Role of ${m.user.name}`}
                  title={ROLE_DESCRIPTIONS[m.role]}
                  className="h-8 rounded-lg border border-line bg-panel px-2 text-sm"
                  value={m.role}
                  onChange={(e) => setRole.mutate({ userId: m.user.id, role: e.target.value as GroupRole })}
                >
                  {REPO_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABELS[r]}
                    </option>
                  ))}
                </select>
              ) : (
                <Badge title={ROLE_DESCRIPTIONS[m.role]}>{ROLE_LABELS[m.role]}</Badge>
              )}
              {(canAdmin || m.user.id === me.user.id) && (
                <Button size="sm" variant="ghost" aria-label={m.user.id === me.user.id ? "Leave group" : `Remove ${m.user.name}`} onClick={() => setRemoving(m)}>
                  {m.user.id === me.user.id ? <LogOut /> : <UserMinus />}
                  <span className="hidden sm:inline">{m.user.id === me.user.id ? "Leave" : "Remove"}</span>
                </Button>
              )}
            </li>
          ))}
        </ul>
      </section>
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={isSelf ? `Leave ${g.name}?` : `Remove ${removing?.user.name}?`}
        confirmLabel={isSelf ? "Leave group" : "Remove"}
        danger
        onConfirm={async () => {
          await api.del(`${base}/${removing!.user.id}`);
          refresh();
          toast.success(isSelf ? `You left ${g.name}` : "Member removed");
          if (isSelf && me.user.role !== "admin") navigate(`/${g.slug}`);
        }}
      >
        {isSelf ? "You lose access to this group's private repositories unless you have access another way." : "They lose the access this group gives them to its repositories."}
      </ConfirmDialog>
    </div>
  );
}

function GroupSettings({ group }: { group: Group }) {
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const config = useConfig().data;
  const [form, setForm] = useState({ name: group.name, slug: group.slug, description: group.description });
  const [deleting, setDeleting] = useState(false);
  const slug = form.slug.trim();
  const problem = slugProblem(slug);
  const save = useMutation({
    mutationFn: () => api.patch<Group>(`/api/groups/${encodeURIComponent(group.slug)}`, { name: form.name.trim(), description: form.description, ...(slug !== group.slug ? { slug } : {}) }),
    onSuccess: (g) => {
      invalidate("group", "namespace", "me", "groups", "repos");
      toast.success("Group saved");
      if (g.slug !== group.slug) navigate(`/${g.slug}?tab=settings`, { replace: true });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <div className="max-w-2xl space-y-6">
      <Card title="General">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (problem && slug !== group.slug) return;
            save.mutate();
          }}
        >
          <Field label="Name" htmlFor="g-name">
            <Input id="g-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </Field>
          <Field label="Description" htmlFor="g-desc">
            <Textarea id="g-desc" rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
          <Field label="URL" htmlFor="g-slug" error={slug !== group.slug ? problem : null} hint={`${config?.baseUrl ?? ""}/${slug}`}>
            <Input id="g-slug" className="font-mono" value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value })} spellCheck={false} />
          </Field>
          {slug !== group.slug && !problem && (
            <div className="rounded-lg bg-warn-surface px-3 py-2 text-sm text-warn" role="alert">
              Renaming changes the URL of every repository in this group, including clone URLs. Old URLs stop working; everyone who cloned must update their remote.
            </div>
          )}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={save.isPending}>
              Save changes
            </Button>
          </div>
        </form>
      </Card>
      <section className="rounded-xl border border-danger/40 bg-panel p-5">
        <h2 className="text-[15px] font-semibold text-danger">Delete this group</h2>
        <p className="mt-1 text-sm text-fg2">Deletes the group and every repository it owns, with their merge and pull requests. This cannot be undone.</p>
        <Button className="mt-3" variant="outline-danger" onClick={() => setDeleting(true)}>
          <Trash2 />
          Delete group
        </Button>
      </section>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${group.name}?`}
        confirmLabel="Delete group and repositories"
        confirmText={group.slug}
        danger
        onConfirm={async () => {
          await api.del(`/api/groups/${encodeURIComponent(group.slug)}`, { confirm: group.slug });
          invalidate("me", "groups", "repos");
          toast.success("Group deleted");
          navigate("/", { replace: true });
        }}
      >
        <p>
          This permanently deletes the group <span className="font-medium text-fg">{group.slug}</span> and {pluralize(group.repoCount, "repository", "repositories")} you can see in it (and any others it owns).
        </p>
      </ConfirmDialog>
    </div>
  );
}
