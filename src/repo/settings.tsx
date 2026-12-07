/** Repository settings (/settings/*): General, Access, Branches, Deploy keys, Danger zone. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Settings, Shield, TriangleAlert, Users, Trash2, Plus } from "lucide-react";
import { useState } from "react";
import { Route, Routes, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { BranchProtection, BranchProtectionInput, CollaboratorsResponse, DeployKey, MergeMethod, Page, Branch, Repository, RepoRole, Visibility } from "../../shared/types";
import { ROLE_DESCRIPTIONS, ROLE_LABELS, REPO_ROLES } from "../../shared/roles";
import { api, errorMessage } from "../lib/api";
import { useConfig, useGroups, useMeOptional } from "../lib/queries";
import { atLeast } from "../../shared/roles";
import { Avatar, Badge, Button, Card, Checkbox, ConfirmDialog, CopyButton, Dialog, EmptyState, ErrorState, Field, Input, RelativeTime, RoleSelect, Select, Skeleton, Textarea, UserPicker } from "../components/ui";
import { SideNavLayout } from "../components/SideNavLayout";
import { NotFound } from "../components/NotFound";
import { VisibilityPicker } from "../pages/new";
import { useRepo } from "./common";

const METHODS: { value: MergeMethod; label: string; text: string }[] = [
  { value: "merge", label: "Merge commit", text: "All commits plus a merge commit" },
  { value: "squash", label: "Squash", text: "Combine all commits into one" },
  { value: "rebase", label: "Rebase", text: "Replay commits on top of the target, no merge commit" },
  { value: "fast_forward", label: "Fast-forward", text: "Move the target branch when no merge is needed" },
];

function useUpdateRepo() {
  const { apiBase, repo } = useRepo();
  const qc = useQueryClient();
  const navigate = useNavigate();
  return async (body: Record<string, unknown>, msg = "Saved") => {
    try {
      const next = await api.patch<Repository>(apiBase, body);
      qc.invalidateQueries({ queryKey: ["repo"] });
      qc.invalidateQueries({ queryKey: ["repos"] });
      toast.success(msg);
      if (next.fullName !== repo.fullName) navigate(`/${next.fullName}/settings`, { replace: true });
      return next;
    } catch (e) { toast.error(errorMessage(e)); return null; }
  };
}

export function RepoSettings() {
  const { repo, base } = useRepo();
  const s = `${base}/settings`;
  const items = [
    { to: s, label: "General", icon: <Settings /> },
    { to: `${s}/access`, label: "Access", icon: <Users /> },
    { to: `${s}/branches`, label: "Branches", icon: <Shield /> },
    ...(repo.permissions.admin ? [{ to: `${s}/deploy-keys`, label: "Deploy keys", icon: <KeyRound /> }, { to: `${s}/danger`, label: "Danger zone", icon: <TriangleAlert /> }] : []),
  ];
  return (
    <SideNavLayout title="Settings" items={items}>
      <Routes>
        <Route index element={<General />} />
        <Route path="access" element={<Access />} />
        <Route path="branches" element={<Protections />} />
        <Route path="deploy-keys" element={repo.permissions.admin ? <DeployKeys /> : <NotFound />} />
        <Route path="danger" element={repo.permissions.admin ? <Danger /> : <NotFound />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </SideNavLayout>
  );
}

function General() {
  const { repo, apiBase } = useRepo();
  const update = useUpdateRepo();
  const [description, setDescription] = useState(repo.description);
  const [defaultBranch, setDefaultBranch] = useState(repo.defaultBranch);
  const [st, setSt] = useState(repo.settings);
  const [busy, setBusy] = useState(false);
  const branches = useQuery({ queryKey: ["branches", apiBase, "settings"], queryFn: () => api.get<Page<Branch>>(`${apiBase}/branches`, { query: { limit: 100 } }), enabled: !repo.empty });
  const toggleMethod = (m: MergeMethod, on: boolean) => {
    const methods = on ? [...st.mergeMethods, m] : st.mergeMethods.filter((x) => x !== m);
    setSt({ ...st, mergeMethods: methods, defaultMergeMethod: methods.includes(st.defaultMergeMethod) ? st.defaultMergeMethod : (methods[0] ?? st.defaultMergeMethod) });
  };
  return (
    <>
      <Card title="General">
        <form className="space-y-4" onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          await update({ description, ...(defaultBranch !== repo.defaultBranch ? { defaultBranch } : {}), allowForking: st.allowForking, mergeMethods: st.mergeMethods, defaultMergeMethod: st.defaultMergeMethod, deleteBranchOnMerge: st.deleteBranchOnMerge });
          setBusy(false);
        }}>
          <Field label="Description" htmlFor="desc"><Textarea id="desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
          <Field label="Default branch" htmlFor="defbranch" hint="The branch shown first, cloned by default and targeted by new merge requests.">
            {repo.empty ? <Input id="defbranch" value={defaultBranch} disabled /> : (
              <Select id="defbranch" className="w-full" value={defaultBranch} onChange={(e) => setDefaultBranch(e.target.value)}>
                {(branches.data?.items ?? [{ name: repo.defaultBranch }]).map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
              </Select>
            )}
          </Field>
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-fg2">Merge methods</p>
            {METHODS.map((m) => <div key={m.value}><Checkbox checked={st.mergeMethods.includes(m.value)} disabled={st.mergeMethods.length === 1 && st.mergeMethods.includes(m.value)} onChange={(on) => toggleMethod(m.value, on)} label={<span>{m.label} <span className="text-xs text-muted">— {m.text}</span></span>} /></div>)}
          </div>
          <Field label="Default merge method" htmlFor="defmethod">
            <Select id="defmethod" value={st.defaultMergeMethod} onChange={(e) => setSt({ ...st, defaultMergeMethod: e.target.value as MergeMethod })}>
              {st.mergeMethods.map((m) => <option key={m} value={m}>{METHODS.find((x) => x.value === m)?.label}</option>)}
            </Select>
          </Field>
          <Checkbox checked={st.allowForking} onChange={(v) => setSt({ ...st, allowForking: v })} label="Allow forking (needed for pull requests from forks)" />
          <div><Checkbox checked={st.deleteBranchOnMerge} onChange={(v) => setSt({ ...st, deleteBranchOnMerge: v })} label="Delete the source branch after merging a merge request (default)" /></div>
          <Button type="submit" variant="primary" loading={busy}>Save changes</Button>
        </form>
      </Card>
      <Card title="Repository ID" description="Operators use it to find the repository's directory on disk.">
        <div className="flex gap-2"><Input readOnly value={repo.id} className="font-mono text-xs" aria-label="Repository ID" /><CopyButton text={repo.id} size="icon" label="Copy ID" /></div>
      </Card>
    </>
  );
}

function Access() {
  const { repo, apiBase } = useRepo();
  const me = useMeOptional().data;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["collaborators", apiBase], queryFn: () => api.get<CollaboratorsResponse>(`${apiBase}/collaborators`) });
  const [invite, setInvite] = useState<{ id: string; name: string; handle: string } | null>(null);
  const [role, setRole] = useState<RepoRole>("write");
  const [share, setShare] = useState(false);
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ["collaborators", apiBase] });
  const admin = repo.permissions.admin;
  const act = async (fn: () => Promise<unknown>, msg: string) => { try { await fn(); toast.success(msg); refresh(); } catch (e) { toast.error(errorMessage(e)); } };
  return (
    <>
      <Card title="Who has access" description={<>Owner namespace <span className="font-mono">{repo.owner.path}</span>{repo.owner.kind === "group" ? " — group members get their group role on every repository in it." : "."} {repo.visibility === "internal" ? "Every signed-in user can read." : repo.visibility === "public" ? "Anyone can read." : ""}</>}>
        <dl className="grid gap-1.5 text-xs sm:grid-cols-2">
          {REPO_ROLES.map((r) => <div key={r}><dt className="inline font-semibold">{ROLE_LABELS[r]}:</dt> <dd className="inline text-muted">{ROLE_DESCRIPTIONS[r]}</dd></div>)}
        </dl>
      </Card>
      {admin && (
        <Card title="Invite people">
          <div className="space-y-3">
            {invite ? (
              <div className="flex items-center gap-2 rounded-lg border border-line p-2 text-sm"><Avatar name={invite.name} /><span className="font-medium">{invite.name}</span><span className="text-muted">@{invite.handle}</span><Button size="sm" variant="ghost" className="ml-auto" onClick={() => setInvite(null)}>Change</Button></div>
            ) : <UserPicker onSelect={(u) => setInvite(u)} exclude={[...(q.data?.collaborators.flatMap((c) => (c.kind === "user" ? [c.user.id] : [])) ?? []), ...(me ? [me.user.id] : [])]} />}
            <RoleSelect value={role} onChange={setRole} describe aria-label="Invitation role" />
            <Button variant="primary" disabled={!invite} loading={busy} onClick={async () => {
              setBusy(true);
              await act(() => api.post(`${apiBase}/invitations`, { user: invite!.id, role }), `Invited ${invite!.handle}`);
              setInvite(null);
              setBusy(false);
            }}>Send invitation</Button>
          </div>
        </Card>
      )}
      <Card title="Collaborators and groups" actions={admin && <Button size="sm" onClick={() => setShare(true)}><Plus />Share with a group</Button>}>
        {q.isLoading ? <Skeleton className="h-20" /> : q.error ? <ErrorState error={q.error} /> : !q.data!.collaborators.length ? <p className="text-sm text-muted">No direct collaborators or group shares.</p> : (
          <ul className="divide-y divide-line">
            {q.data!.collaborators.map((c) => {
              const id = c.kind === "user" ? c.user.id : c.group.slug;
              const path = c.kind === "user" ? `users/${c.user.id}` : `groups/${encodeURIComponent(c.group.slug)}`;
              return (
                <li key={`${c.kind}:${id}`} className="flex flex-wrap items-center gap-3 py-2.5">
                  <Avatar name={c.kind === "user" ? c.user.name : c.group.name} />
                  <div className="min-w-0 flex-1 text-sm">
                    <span className="font-medium">{c.kind === "user" ? c.user.name : c.group.name}</span>
                    <span className="ml-1.5 text-xs text-muted">{c.kind === "user" ? `@${c.user.handle}` : `group ${c.group.slug}`} · added <RelativeTime at={c.addedAt} /></span>
                  </div>
                  {admin ? <RoleSelect value={c.role} aria-label="Collaborator role" onChange={(r) => act(() => api.put(`${apiBase}/collaborators/${path}`, { role: r }), "Role updated")} /> : <Badge>{ROLE_LABELS[c.role]}</Badge>}
                  {(admin || (c.kind === "user" && c.user.id === me?.user.id)) && <Button size="icon-sm" variant="ghost" aria-label="Remove access" onClick={() => { if (confirm("Remove this access?")) act(() => api.del(`${apiBase}/collaborators/${path}`), "Access removed"); }}><Trash2 /></Button>}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      {q.data && q.data.invitations.length > 0 && (
        <Card title="Pending invitations">
          <ul className="divide-y divide-line">
            {q.data.invitations.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <Avatar name={i.invitee.name} />
                <span className="font-medium">{i.invitee.name}</span><span className="text-xs text-muted">@{i.invitee.handle}</span>
                <Badge>{ROLE_LABELS[i.role]}</Badge>
                <span className="text-xs text-muted">expires <RelativeTime at={i.expiresAt} /></span>
                {admin && <Button size="sm" variant="ghost" className="ml-auto" onClick={() => act(() => api.del(`${apiBase}/invitations/${i.id}`), "Invitation cancelled")}>Cancel</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <ShareDialog open={share} onOpenChange={setShare} onDone={refresh} />
    </>
  );
}

function ShareDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const { apiBase } = useRepo();
  const groups = useGroups("all", "", open);
  const [slug, setSlug] = useState("");
  const [role, setRole] = useState<RepoRole>("read");
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Share with a group" description="Every member of the group gets this role."
      footer={<><Button onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" loading={busy} disabled={!slug} onClick={async () => {
        setBusy(true);
        try { await api.put(`${apiBase}/collaborators/groups/${encodeURIComponent(slug)}`, { role }); toast.success("Shared"); onOpenChange(false); onDone(); } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
      }}>Share</Button></>}>
      <div className="space-y-3">
        <Field label="Group" htmlFor="share-group">
          <Select id="share-group" className="w-full" value={slug} onChange={(e) => setSlug(e.target.value)}>
            <option value="">Choose a group…</option>
            {(groups.data ?? []).map((g) => <option key={g.id} value={g.slug}>{g.name} ({g.slug})</option>)}
          </Select>
        </Field>
        <RoleSelect value={role} onChange={setRole} describe />
      </div>
    </Dialog>
  );
}

const EMPTY_RULE: BranchProtectionInput = { pattern: "", pushRole: "write", mergeRole: "write", allowForcePush: false, allowDeletion: false, requiredApprovals: 0, dismissStaleApprovals: false, requiredStatusChecks: [] };

function Protections() {
  const { apiBase, repo } = useRepo();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["protections", apiBase], queryFn: () => api.get<BranchProtection[]>(`${apiBase}/protections`) });
  const [editing, setEditing] = useState<BranchProtection | "new" | null>(null);
  const [del, setDel] = useState<BranchProtection | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["protections", apiBase] });
  return (
    <Card title="Branch protection" description={<>Rules for branches matching a pattern (<span className="font-mono">*</span> within a segment, <span className="font-mono">**</span> across). The most specific rule applies.</>}
      actions={<Button size="sm" variant="primary" onClick={() => setEditing("new")}><Plus />Add rule</Button>}>
      {q.isLoading ? <Skeleton className="h-20" /> : q.error ? <ErrorState error={q.error} /> : !q.data!.length ? <EmptyState icon={<Shield />} title="No rules">Anyone with write can push to and delete every branch except the default branch ({repo.defaultBranch}).</EmptyState> : (
        <ul className="divide-y divide-line">
          {q.data!.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
              <span className="font-mono font-medium">{p.pattern}</span>
              <span className="text-xs text-muted">push: {p.pushRole === "nobody" ? "nobody (merge only)" : `${p.pushRole}+`} · merge: {p.mergeRole}+ · {p.requiredApprovals} approvals{p.requiredStatusChecks.length ? ` · ${p.requiredStatusChecks.length === 1 ? "1 required check" : `${p.requiredStatusChecks.length} required checks`}` : ""}{p.dismissStaleApprovals ? " · stale dismissed" : ""}{p.allowForcePush ? " · force-push" : ""}{p.allowDeletion ? " · deletable" : ""}</span>
              <span className="ml-auto flex gap-1">
                <Button size="sm" onClick={() => setEditing(p)}>Edit</Button>
                <Button size="icon-sm" variant="ghost" aria-label="Delete rule" onClick={() => setDel(p)}><Trash2 /></Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {editing && <RuleDialog rule={editing === "new" ? null : editing} onClose={() => setEditing(null)} onDone={refresh} />}
      <ConfirmDialog open={!!del} onOpenChange={(o) => !o && setDel(null)} danger title={`Delete rule ${del?.pattern}?`} confirmLabel="Delete rule"
        onConfirm={async () => { await api.del(`${apiBase}/protections/${del!.id}`); refresh(); }} />
    </Card>
  );
}

function RuleDialog({ rule, onClose, onDone }: { rule: BranchProtection | null; onClose: () => void; onDone: () => void }) {
  const { apiBase, repo } = useRepo();
  const [r, setR] = useState<BranchProtectionInput>(rule ? { pattern: rule.pattern, pushRole: rule.pushRole, mergeRole: rule.mergeRole, allowForcePush: rule.allowForcePush, allowDeletion: rule.allowDeletion, requiredApprovals: rule.requiredApprovals, dismissStaleApprovals: rule.dismissStaleApprovals, requiredStatusChecks: rule.requiredStatusChecks } : { ...EMPTY_RULE, pattern: repo.defaultBranch });
  // One context per line, as typed; the list is made from it when saving.
  const [checks, setChecks] = useState((rule?.requiredStatusChecks ?? []).join("\n"));
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={rule ? `Edit rule ${rule.pattern}` : "Add a branch protection rule"}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!r.pattern} onClick={async () => {
        setBusy(true);
        try {
          const body: BranchProtectionInput = { ...r, requiredStatusChecks: checks.split("\n").map((line) => line.trim()).filter(Boolean) };
          if (rule) await api.patch(`${apiBase}/protections/${rule.id}`, body); else await api.post(`${apiBase}/protections`, body);
          toast.success("Rule saved"); onDone(); onClose();
        } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(false); }
      }}>Save rule</Button></>}>
      <div className="space-y-4">
        <Field label="Branch name pattern" htmlFor="rule-pattern" hint="e.g. main, release/*, **"><Input id="rule-pattern" className="font-mono" value={r.pattern} onChange={(e) => setR({ ...r, pattern: e.target.value })} /></Field>
        <Field label="Who can push directly" htmlFor="rule-push">
          <Select id="rule-push" className="w-full" value={r.pushRole} onChange={(e) => setR({ ...r, pushRole: e.target.value as RepoRole | "nobody" })}>
            <option value="nobody">Nobody — changes land only through merge and pull requests</option>
            {REPO_ROLES.filter((x) => x !== "read").map((x) => <option key={x} value={x}>{ROLE_LABELS[x]} and above</option>)}
          </Select>
        </Field>
        <Field label="Who can merge" htmlFor="rule-merge">
          <Select id="rule-merge" className="w-full" value={r.mergeRole} onChange={(e) => setR({ ...r, mergeRole: e.target.value as RepoRole })}>
            {REPO_ROLES.filter((x) => x !== "read").map((x) => <option key={x} value={x}>{ROLE_LABELS[x]} and above</option>)}
          </Select>
        </Field>
        <Field label="Required approvals" htmlFor="rule-appr" hint="From people with write or higher, not the author (0–10)">
          <Input id="rule-appr" type="number" min={0} max={10} className="w-24" value={r.requiredApprovals} onChange={(e) => setR({ ...r, requiredApprovals: Math.max(0, Math.min(10, Number(e.target.value) || 0)) })} />
        </Field>
        <Field label="Required status checks" htmlFor="rule-checks" hint="One context per line, e.g. ci/build (at most 20). Each must report success on the head commit before merging.">
          <Textarea id="rule-checks" rows={3} className="font-mono text-xs" value={checks} onChange={(e) => setChecks(e.target.value)} placeholder="ci/build" />
        </Field>
        <div className="space-y-1.5">
          <div><Checkbox checked={r.dismissStaleApprovals} onChange={(v) => setR({ ...r, dismissStaleApprovals: v })} label="New commits dismiss earlier approvals" /></div>
          <div><Checkbox checked={r.allowForcePush} onChange={(v) => setR({ ...r, allowForcePush: v })} label="Allow force pushes" /></div>
          <div><Checkbox checked={r.allowDeletion} onChange={(v) => setR({ ...r, allowDeletion: v })} label="Allow deletion" /></div>
        </div>
      </div>
    </Dialog>
  );
}

function DeployKeys() {
  const { apiBase } = useRepo();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["deploy-keys", apiBase], queryFn: () => api.get<DeployKey[]>(`${apiBase}/deploy-keys`) });
  const [title, setTitle] = useState("");
  const [key, setKey] = useState("");
  const [readOnly, setReadOnly] = useState(true);
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState<DeployKey | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["deploy-keys", apiBase] });
  return (
    <>
      <Card title="Deploy keys" description="SSH keys that can access only this repository, without a user (CI, servers).">
        {q.isLoading ? <Skeleton className="h-16" /> : q.error ? <ErrorState error={q.error} /> : !q.data!.length ? <p className="text-sm text-muted">No deploy keys.</p> : (
          <ul className="divide-y divide-line">
            {q.data!.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <KeyRound className="size-4 text-muted" />
                <div className="min-w-0 flex-1">
                  <span className="font-medium">{k.title}</span> <Badge tone={k.readOnly ? "neutral" : "warn"}>{k.readOnly ? "read-only" : "read/write"}</Badge>
                  <p className="font-mono text-xs break-all text-muted">{k.fingerprint}</p>
                  <p className="text-xs text-muted">Added <RelativeTime at={k.createdAt} /> · {k.lastUsedAt ? <>last used <RelativeTime at={k.lastUsedAt} /></> : "never used"}</p>
                </div>
                <Button size="icon-sm" variant="ghost" aria-label="Delete deploy key" onClick={() => setDel(k)}><Trash2 /></Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Add a deploy key">
        <form className="space-y-3" onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try { await api.post(`${apiBase}/deploy-keys`, { title: title || undefined, key: key.trim(), readOnly }); setTitle(""); setKey(""); setReadOnly(true); toast.success("Deploy key added"); refresh(); }
          catch (err) { toast.error(errorMessage(err)); } finally { setBusy(false); }
        }}>
          <Field label="Title" htmlFor="dk-title"><Input id="dk-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="CI server" /></Field>
          <Field label="Public key" htmlFor="dk-key"><Textarea id="dk-key" rows={3} className="font-mono text-xs" value={key} onChange={(e) => setKey(e.target.value)} placeholder="ssh-ed25519 AAAA…" /></Field>
          <Checkbox checked={!readOnly} onChange={(v) => setReadOnly(!v)} label="Allow write access (push)" />
          <div><Button type="submit" variant="primary" loading={busy} disabled={!key.trim()}>Add key</Button></div>
        </form>
      </Card>
      <ConfirmDialog open={!!del} onOpenChange={(o) => !o && setDel(null)} danger title={`Delete deploy key ${del?.title}?`} confirmLabel="Delete"
        onConfirm={async () => { await api.del(`${apiBase}/deploy-keys/${del!.id}`); refresh(); }} />
    </>
  );
}

function Danger() {
  const { repo, apiBase } = useRepo();
  const update = useUpdateRepo();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const config = useConfig().data;
  const me = useMeOptional().data;
  const [visibility, setVisibility] = useState<Visibility>(repo.visibility);
  const [visOpen, setVisOpen] = useState(false);
  const [archOpen, setArchOpen] = useState(false);
  const [name, setName] = useState(repo.name);
  const [ns, setNs] = useState("");
  const [transferOpen, setTransferOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  // Where the repository can go: like /new, instance administrators may use every group, others the groups they maintain.
  const isAdmin = me?.user.role === "admin";
  const allGroups = useGroups("all", "", isAdmin);
  const groupSlugs = isAdmin ? (allGroups.data ?? []).map((g) => g.slug) : (me?.groups ?? []).filter((g) => atLeast(g.myRole, "maintain")).map((g) => g.slug);
  const namespaces = me ? [me.user.handle, ...groupSlugs.filter((s) => s !== me.user.handle)].filter((n) => n.toLowerCase() !== repo.owner.path.toLowerCase()) : [];
  const row = (title: string, text: React.ReactNode, control: React.ReactNode) => (
    <div className="flex flex-wrap items-center gap-3 py-4 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1"><p className="text-sm font-medium">{title}</p><div className="text-xs text-muted">{text}</div></div>
      {control}
    </div>
  );
  return (
    <section className="rounded-xl border border-danger/40 bg-panel">
      <div className="border-b border-line px-5 py-3.5"><h2 className="text-[15px] font-semibold text-danger">Danger zone</h2></div>
      <div className="divide-y divide-line p-5">
        {row("Visibility", <>Currently {repo.visibility}.</>, <Button variant="outline-danger" onClick={() => { setVisibility(repo.visibility); setVisOpen(true); }}>Change visibility</Button>)}
        {row("Rename", <>Old URLs stop working.</>, (
          <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (name !== repo.name) await update({ name }, "Renamed"); }}>
            <Input aria-label="New name" className="w-48" value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" variant="outline-danger" disabled={!name || name === repo.name}>Rename</Button>
          </form>
        ))}
        {row("Transfer", <>Move to another namespace you can create repositories in.</>, (
          <div className="flex gap-2">
            <Select aria-label="Target namespace" value={ns} onChange={(e) => setNs(e.target.value)}><option value="">Choose…</option>{namespaces.map((n) => <option key={n} value={n}>{n}</option>)}</Select>
            <Button variant="outline-danger" disabled={!ns} onClick={() => setTransferOpen(true)}>Transfer</Button>
          </div>
        ))}
        {row(repo.archived ? "Unarchive" : "Archive", repo.archived ? "Allow pushes, merge requests and comments again." : "Make the repository read-only.", <Button variant="outline-danger" onClick={() => setArchOpen(true)}>{repo.archived ? "Unarchive" : "Archive"}</Button>)}
        {row("Delete this repository", "Deletes the repository, its merge and pull requests and comments. This cannot be undone.", <Button variant="danger" onClick={() => setDelOpen(true)}>Delete repository</Button>)}
      </div>
      <ConfirmDialog open={visOpen} onOpenChange={setVisOpen} title="Change visibility" danger confirmLabel="Change visibility" onConfirm={async () => { if (visibility !== repo.visibility && !(await update({ visibility }, "Visibility changed"))) throw new Error("Not changed"); }}>
        <VisibilityPicker value={visibility} onChange={setVisibility} allowPublic={!!config?.allowPublicRepos} />
      </ConfirmDialog>
      <ConfirmDialog open={archOpen} onOpenChange={setArchOpen} title={repo.archived ? "Unarchive repository" : "Archive repository"} danger confirmLabel={repo.archived ? "Unarchive" : "Archive"}
        onConfirm={async () => { if (!(await update({ archived: !repo.archived }, repo.archived ? "Unarchived" : "Archived"))) throw new Error("Not changed"); }} />
      <ConfirmDialog open={transferOpen} onOpenChange={setTransferOpen} title={`Transfer to ${ns}`} danger confirmLabel="Transfer" confirmText={repo.fullName}
        onConfirm={async () => { const r = await api.post<Repository>(`${apiBase}/transfer`, { namespace: ns }); qc.invalidateQueries({ queryKey: ["repo"] }); toast.success(`Transferred to ${r.fullName}`); navigate(`/${r.fullName}`); }}>
        <p>Collaborators keep their access; group roles of the old namespace no longer apply.</p>
      </ConfirmDialog>
      <ConfirmDialog open={delOpen} onOpenChange={setDelOpen} title={`Delete ${repo.fullName}`} danger confirmLabel="Delete this repository" confirmText={repo.fullName}
        onConfirm={async () => { await api.del(apiBase, { confirm: repo.fullName }); qc.invalidateQueries({ queryKey: ["repos"] }); toast.success("Repository deleted"); navigate(`/${repo.owner.path}`); }}>
        <p>This permanently deletes the repository, all branches, merge and pull requests.</p>
      </ConfirmDialog>
    </section>
  );
}
