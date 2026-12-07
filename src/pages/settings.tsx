import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, AppWindow, KeyRound, Mail, Plus, Terminal, Trash2, User } from "lucide-react";
import { useState } from "react";
import { Link, Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import { API_TOKEN_PREFIX } from "../../shared/brand";
import { handleProblem } from "../../shared/names";
import type { ApiToken, AuthorizedAppsResponse, CreatedApiToken, Me, SshKey, TokenScope } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import { formatDate } from "../lib/format";
import { useConfig, useInvitations, useMe } from "../lib/queries";
import { SideNavLayout } from "../components/SideNavLayout";
import { NotFound } from "../components/NotFound";
import { Badge, Button, Card, Checkbox, CodeBlock, ConfirmDialog, CopyButton, Dialog, EmptyState, ErrorState, Field, Input, PageLoader, RelativeTime, Select, Textarea } from "../components/ui";
import { InvitationList } from "./home";

export function SettingsApp() {
  return (
    <SideNavLayout
      title="Settings"
      items={[
        { to: "/settings", label: "Profile", icon: <User /> },
        { to: "/settings/ssh-keys", label: "SSH keys", icon: <Terminal /> },
        { to: "/settings/tokens", label: "Access tokens", icon: <KeyRound /> },
        { to: "/settings/apps", label: "Authorized apps", icon: <AppWindow /> },
        { to: "/settings/invitations", label: "Invitations", icon: <Mail /> },
      ]}
    >
      <Routes>
        <Route index element={<ProfileSettings />} />
        <Route path="ssh-keys" element={<SshKeysSettings />} />
        <Route path="tokens" element={<TokensSettings />} />
        <Route path="apps" element={<AppsSettings />} />
        <Route path="invitations" element={<InvitationsSettings />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </SideNavLayout>
  );
}

function ProfileSettings() {
  const me = useMe();
  const config = useConfig().data;
  const qc = useQueryClient();
  const [name, setName] = useState(me.user.name);
  const [handle, setHandle] = useState(me.user.handle);
  const h = handle.trim();
  const handleChanged = h !== me.user.handle;
  const hProblem = handleChanged ? handleProblem(h) : null;
  const save = useMutation({
    mutationFn: () => api.patch<Me>("/api/me", { name: name.trim(), ...(handleChanged ? { handle: h } : {}) }),
    onSuccess: (m) => {
      qc.setQueryData(["me"], m);
      qc.invalidateQueries({ queryKey: ["repos"] });
      toast.success("Profile saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const [pw, setPw] = useState({ current: "", next: "", confirm: "" });
  const needsCurrent = me.user.hasPassword && !me.user.mustChangePassword;
  const pwProblem = pw.next && pw.next.length < 10 ? "Use at least 10 characters" : pw.confirm && pw.next !== pw.confirm ? "The passwords don't match" : null;
  const changePw = useMutation({
    mutationFn: () => api.post("/api/me/password", { ...(needsCurrent ? { currentPassword: pw.current } : {}), newPassword: pw.next }),
    onSuccess: () => {
      setPw({ current: "", next: "", confirm: "" });
      qc.invalidateQueries({ queryKey: ["me"] });
      toast.success("Password changed. Your other sessions were signed out.");
    },
  });
  return (
    <>
      <Card title="Profile">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || hProblem) return;
            save.mutate();
          }}
        >
          <Field label="Name" htmlFor="p-name">
            <Input id="p-name" value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="Email" htmlFor="p-email" hint={me.user.oidcLinked ? "Managed by your single sign-on provider." : "Ask an administrator to change your email."}>
            <Input id="p-email" value={me.user.email ?? ""} disabled />
          </Field>
          <Field label="Username" htmlFor="p-handle" error={hProblem} hint={`Your namespace: ${config?.baseUrl ?? ""}/${h}`}>
            <Input id="p-handle" className="font-mono" value={handle} onChange={(e) => setHandle(e.target.value)} spellCheck={false} autoCapitalize="none" />
          </Field>
          {handleChanged && !hProblem && (
            <div role="alert" className="flex gap-2 rounded-lg bg-warn-surface px-3 py-2 text-sm text-warn">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>
                Renaming changes the URL of all your repositories, including clone URLs. Old URLs stop working, and anyone who cloned them must update their remote.
              </span>
            </div>
          )}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={save.isPending}>
              Save profile
            </Button>
          </div>
        </form>
      </Card>
      <Card title="Password" description={me.user.hasPassword ? "Changing it signs out your other sessions." : "You sign in with single sign-on. Set a password to also sign in with it."}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!pw.next || pwProblem) return;
            changePw.mutate();
          }}
        >
          {needsCurrent && (
            <Field label="Current password" htmlFor="pw-cur">
              <Input id="pw-cur" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required />
            </Field>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="New password" htmlFor="pw-new" hint="At least 10 characters.">
              <Input id="pw-new" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
            </Field>
            <Field label="Confirm new password" htmlFor="pw-confirm" error={pwProblem}>
              <Input id="pw-confirm" type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
            </Field>
          </div>
          {changePw.error && <p className="text-sm text-danger">{errorMessage(changePw.error)}</p>}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={changePw.isPending}>
              Change password
            </Button>
          </div>
        </form>
      </Card>
    </>
  );
}

function SshKeysSettings() {
  const config = useConfig().data;
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ["ssh-keys"], queryFn: () => api.get<SshKey[]>("/api/me/ssh-keys") });
  const [title, setTitle] = useState("");
  const [key, setKey] = useState("");
  const [removing, setRemoving] = useState<SshKey | null>(null);
  const add = useMutation({
    mutationFn: () => api.post<SshKey>("/api/me/ssh-keys", { key: key.trim(), title: title.trim() || undefined }),
    onSuccess: (k) => {
      setKey("");
      setTitle("");
      qc.invalidateQueries({ queryKey: ["ssh-keys"] });
      toast.success(`Added ${k.title}`);
    },
  });
  const sshOff = config && !config.ssh;
  return (
    <>
      {sshOff && (
        <div className="rounded-xl bg-warn-surface p-3 text-sm text-warn">Git over SSH is turned off on this server. Use HTTPS with an access token instead.</div>
      )}
      <Card title="SSH keys" description="Keys you can use to clone and push over SSH.">
        {keys.isLoading ? (
          <PageLoader />
        ) : keys.isError ? (
          <ErrorState error={keys.error} retry={() => keys.refetch()} />
        ) : keys.data!.length === 0 ? (
          <EmptyState icon={<Terminal />} title="No SSH keys">
            Add the public key of each computer you push from.
          </EmptyState>
        ) : (
          <ul className="-my-2 divide-y divide-line">
            {keys.data!.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-3 py-3">
                <KeyRound className="size-5 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{k.title}</div>
                  <div className="truncate font-mono text-xs text-fg2">{k.fingerprint}</div>
                  <div className="text-xs text-muted">
                    {k.type} · added {formatDate(k.createdAt)} · {k.lastUsedAt ? <>last used <RelativeTime at={k.lastUsedAt} /></> : "never used"}
                  </div>
                </div>
                <Button size="sm" variant="outline-danger" onClick={() => setRemoving(k)}>
                  <Trash2 />
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Add an SSH key">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) add.mutate();
          }}
        >
          <Field label={<>Title <span className="font-normal text-muted">(optional)</span></>} htmlFor="k-title" hint="Defaults to the key's comment.">
            <Input id="k-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Work laptop" />
          </Field>
          <Field label="Public key" htmlFor="k-key" hint={<>Paste the contents of e.g. <code className="font-mono">~/.ssh/id_ed25519.pub</code>, starting with ssh-ed25519, ecdsa-sha2-… or ssh-rsa. Never paste a private key.</>}>
            <Textarea id="k-key" rows={4} className="font-mono text-xs" value={key} onChange={(e) => setKey(e.target.value)} placeholder="ssh-ed25519 AAAA… you@example.com" spellCheck={false} required />
          </Field>
          {add.error && <p className="text-sm text-danger" role="alert">{errorMessage(add.error)}</p>}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={add.isPending}>
              <Plus />
              Add key
            </Button>
          </div>
        </form>
        <div className="mt-5 border-t border-line pt-4 text-sm text-fg2">
          <p className="mb-2">No key yet? Create one with:</p>
          <CodeBlock code={`ssh-keygen -t ed25519 -C "you@example.com"\ncat ~/.ssh/id_ed25519.pub`} />
        </div>
      </Card>
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Delete ${removing?.title}?`}
        confirmLabel="Delete key"
        danger
        onConfirm={async () => {
          await api.del(`/api/me/ssh-keys/${removing!.id}`);
          qc.invalidateQueries({ queryKey: ["ssh-keys"] });
          toast.success("Key deleted");
        }}
      >
        Git over SSH with this key stops working right away.
      </ConfirmDialog>
    </>
  );
}

const SCOPE_TEXT: Record<TokenScope, string> = {
  read: "Clone and fetch, read the API and MCP read tools",
  write: "Push, and change things through the API and MCP write tools",
  admin: "Administration API (/api/admin)",
};

function TokensSettings() {
  const me = useMe();
  const config = useConfig().data;
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: () => api.get<ApiToken[]>("/api/me/tokens") });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const manual = tokens.data?.filter((t) => t.source === "manual") ?? [];
  const host = config ? new URL(config.baseUrl).host : "";
  return (
    <>
      <Card
        title="Personal access tokens"
        description={<>Use a token as the password for git over HTTPS (any username), or as <code className="font-mono">Authorization: Bearer</code> for the API and MCP.</>}
        actions={
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            <Plus />
            New token
          </Button>
        }
      >
        {tokens.isLoading ? (
          <PageLoader />
        ) : tokens.isError ? (
          <ErrorState error={tokens.error} />
        ) : manual.length === 0 ? (
          <EmptyState icon={<KeyRound />} title="No tokens">
            Create a token to push over HTTPS or to connect scripts and AI agents.
          </EmptyState>
        ) : (
          <ul className="-my-2 divide-y divide-line">
            {manual.map((t) => {
              const expired = t.expiresAt && new Date(t.expiresAt) < new Date();
              return (
                <li key={t.id} className="flex flex-wrap items-center gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{t.name}</span>
                      <code className="font-mono text-xs text-muted">{t.prefix}…</code>
                      {t.scopes.map((s) => (
                        <Badge key={s} tone={s === "admin" ? "danger" : s === "write" ? "warn" : "neutral"}>
                          {s}
                        </Badge>
                      ))}
                      {me.auth.tokenId === t.id && <Badge tone="accent">this session</Badge>}
                    </div>
                    <div className="text-xs text-muted">
                      created {formatDate(t.createdAt)} · {t.lastUsedAt ? <>last used <RelativeTime at={t.lastUsedAt} /></> : "never used"} ·{" "}
                      {t.expiresAt ? <span className={expired ? "text-danger" : ""}>{expired ? "expired" : "expires"} {formatDate(t.expiresAt)}</span> : "never expires"}
                    </div>
                  </div>
                  <Button size="sm" variant="outline-danger" onClick={() => setRevoking(t)}>
                    Revoke
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card title="Using a token with git">
        <div className="space-y-3 text-sm text-fg2">
          <p>When git asks for a username and password over HTTPS, enter any username and the token as the password. To keep it, store it with a credential helper:</p>
          <CodeBlock code={`git config --global credential.helper store   # or: osxkeychain, manager, libsecret\ngit clone ${config?.baseUrl ?? "https://git.example.com"}/<owner>/<repo>.git`} />
          <p>
            More options on the <Link to="/connect" className="text-accent underline">Connect</Link> page{host ? ` for ${host}` : ""}.
          </p>
        </div>
      </Card>
      <CreateTokenDialog
        open={creating}
        onOpenChange={setCreating}
        isAdmin={me.user.role === "admin"}
        onCreated={(t) => {
          setCreated(t);
          qc.invalidateQueries({ queryKey: ["tokens"] });
        }}
      />
      <Dialog
        open={!!created}
        onOpenChange={(o) => !o && setCreated(null)}
        title="Copy your new token"
        description="It won't be shown again. Store it in a password manager or credential helper."
        footer={
          <Button variant="primary" onClick={() => setCreated(null)}>
            Done
          </Button>
        }
      >
        {created && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-lg border border-line bg-subtle p-2">
              <code className="min-w-0 flex-1 font-mono text-[13px] break-all" data-testid="new-token">
                {created.token}
              </code>
              <CopyButton text={created.token} size="icon-sm" label="Copy token" />
            </div>
            <p className="text-xs text-muted">Scopes: {created.apiToken.scopes.join(", ")}</p>
          </div>
        )}
      </Dialog>
      <ConfirmDialog
        open={!!revoking}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke ${revoking?.name}?`}
        confirmLabel="Revoke token"
        danger
        onConfirm={async () => {
          await api.del(`/api/me/tokens/${revoking!.id}`);
          qc.invalidateQueries({ queryKey: ["tokens"] });
          toast.success("Token revoked");
        }}
      >
        Scripts, git remotes and agents using this token stop working right away.
      </ConfirmDialog>
    </>
  );
}

function CreateTokenDialog({ open, onOpenChange, isAdmin, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; isAdmin: boolean; onCreated: (t: CreatedApiToken) => void }) {
  const [name, setName] = useState("");
  const [write, setWrite] = useState(true);
  const [admin, setAdmin] = useState(false);
  const [expiry, setExpiry] = useState("90");
  const create = useMutation({
    mutationFn: () =>
      api.post<CreatedApiToken>("/api/me/tokens", {
        name: name.trim(),
        scopes: ["read", ...(write ? ["write"] : []), ...(admin ? ["admin"] : [])] as TokenScope[],
        expiresInDays: expiry === "never" ? null : Number(expiry),
      }),
    onSuccess: (t) => {
      onOpenChange(false);
      setName("");
      setAdmin(false);
      onCreated(t);
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="New personal access token"
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" form="token-form" type="submit" loading={create.isPending}>
            Create token
          </Button>
        </>
      }
    >
      <form
        id="token-form"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <Field label="Name" htmlFor="t-name" hint="What it's for, e.g. “laptop git” or “CI”.">
          <Input id="t-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus required />
        </Field>
        <fieldset className="space-y-2">
          <legend className="mb-1 text-[13px] font-medium text-fg2">Scopes</legend>
          <Checkbox checked disabled onChange={() => {}} label={<span><span className="font-medium">read</span> <span className="text-muted">— {SCOPE_TEXT.read}</span></span>} />
          <Checkbox checked={write} onChange={setWrite} label={<span><span className="font-medium">write</span> <span className="text-muted">— {SCOPE_TEXT.write}</span></span>} />
          {isAdmin && <Checkbox checked={admin} onChange={setAdmin} label={<span><span className="font-medium">admin</span> <span className="text-muted">— {SCOPE_TEXT.admin}</span></span>} />}
        </fieldset>
        <Field label="Expires" htmlFor="t-exp">
          <Select id="t-exp" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
            <option value="7">In 7 days</option>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In one year</option>
            <option value="never">Never</option>
          </Select>
        </Field>
        {create.error && <p className="text-sm text-danger" role="alert">{errorMessage(create.error)}</p>}
        <p className="text-xs text-muted">Tokens start with {API_TOKEN_PREFIX}. The token is shown once, right after you create it.</p>
      </form>
    </Dialog>
  );
}

function AppsSettings() {
  const qc = useQueryClient();
  const apps = useQuery({ queryKey: ["apps"], queryFn: () => api.get<AuthorizedAppsResponse>("/api/me/apps").then((r) => r.apps) });
  const [revoking, setRevoking] = useState<{ clientId: string; clientName: string } | null>(null);
  return (
    <>
      <Card title="Authorized apps" description="AI agents and other MCP clients you have signed in to with OAuth.">
        {apps.isLoading ? (
          <PageLoader />
        ) : apps.isError ? (
          <ErrorState error={apps.error} />
        ) : apps.data!.length === 0 ? (
          <EmptyState icon={<AppWindow />} title="No authorized apps">
            Connect an MCP client from the <Link to="/connect" className="text-accent underline">Connect</Link> page.
          </EmptyState>
        ) : (
          <ul className="-my-2 divide-y divide-line">
            {apps.data!.map((a) => (
              <li key={a.clientId} className="flex flex-wrap items-center gap-3 py-3">
                <AppWindow className="size-5 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{a.clientName}</span>
                    {a.scopes.map((s) => (
                      <Badge key={s} tone={s === "write" ? "warn" : "neutral"}>
                        {s}
                      </Badge>
                    ))}
                  </div>
                  <div className="text-xs text-muted">
                    authorized {formatDate(a.authorizedAt)} · {a.lastUsedAt ? <>last used <RelativeTime at={a.lastUsedAt} /></> : "never used"}
                  </div>
                </div>
                <Button size="sm" variant="outline-danger" onClick={() => setRevoking(a)}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <ConfirmDialog
        open={!!revoking}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke ${revoking?.clientName}?`}
        confirmLabel="Revoke access"
        danger
        onConfirm={async () => {
          await api.del(`/api/me/apps/${encodeURIComponent(revoking!.clientId)}`);
          qc.invalidateQueries({ queryKey: ["apps"] });
          qc.invalidateQueries({ queryKey: ["tokens"] });
          toast.success("Access revoked");
        }}
      >
        The app's tokens stop working; it has to ask you again to reconnect.
      </ConfirmDialog>
    </>
  );
}

function InvitationsSettings() {
  const inv = useInvitations();
  return (
    <section className="rounded-xl border border-line bg-panel">
      <div className="border-b border-line px-4 py-3">
        <h2 className="text-[15px] font-semibold">Repository invitations</h2>
        <p className="text-sm text-muted">Invitations to private repositories, waiting for your answer.</p>
      </div>
      {inv.isLoading ? (
        <PageLoader />
      ) : inv.isError ? (
        <ErrorState error={inv.error} retry={() => inv.refetch()} />
      ) : inv.data!.length === 0 ? (
        <EmptyState icon={<Mail />} title="No pending invitations" />
      ) : (
        <InvitationList invitations={inv.data!} />
      )}
    </section>
  );
}
