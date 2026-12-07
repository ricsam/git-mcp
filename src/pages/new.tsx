import { useMutation } from "@tanstack/react-query";
import { Building2, Globe, Lock } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { repoNameProblem, slugify, slugProblem } from "../../shared/names";
import { refNameProblem } from "../../shared/refs";
import type { Group, Repository, Visibility } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import { cn } from "../lib/format";
import { useConfig, useGroups, useInvalidate, useMe } from "../lib/queries";
import { Button, Card, Checkbox, Container, Field, Input, Select, Textarea } from "../components/ui";

function FormError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div role="alert" className="rounded-lg bg-danger-surface px-3 py-2 text-sm text-danger">
      {children}
    </div>
  );
}

const VIS_OPTIONS: { value: Visibility; label: string; icon: ReactNode; text: string }[] = [
  { value: "private", label: "Private", icon: <Lock />, text: "Only you, the owning group's members and people you invite can see it." },
  { value: "internal", label: "Internal", icon: <Building2 />, text: "Every signed-in user of this server can see it. You choose who can push." },
  { value: "public", label: "Public", icon: <Globe />, text: "Anyone can see and clone it, including visitors who are not signed in." },
];

export function VisibilityPicker({ value, onChange, allowPublic }: { value: Visibility; onChange: (v: Visibility) => void; allowPublic: boolean }) {
  return (
    <div role="radiogroup" aria-label="Visibility" className="space-y-2">
      {VIS_OPTIONS.map((o) => {
        const disabled = o.value === "public" && !allowPublic;
        return (
          <label
            key={o.value}
            className={cn(
              "flex gap-3 rounded-xl border p-3",
              disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              value === o.value ? "border-accent bg-selected/40" : "border-line hover:bg-hover",
            )}
          >
            <input type="radio" name="visibility" className="mt-1 accent-[var(--accent-solid)]" checked={value === o.value} disabled={disabled} onChange={() => onChange(o.value)} />
            <span className="text-muted [&_svg]:mt-0.5 [&_svg]:size-4">{o.icon}</span>
            <span>
              <span className="block text-sm font-medium">{o.label}</span>
              <span className="block text-xs text-muted">{disabled ? "Public repositories are turned off on this server by an administrator." : o.text}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

export function NewRepoPage() {
  const me = useMe();
  const config = useConfig().data;
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const isAdmin = me.user.role === "admin";
  const allGroups = useGroups("all", "", isAdmin);
  const groups: Group[] = isAdmin ? (allGroups.data ?? []) : me.groups.filter((g) => g.myRole === "maintain" || g.myRole === "admin");
  const [owner, setOwner] = useState(params.get("owner") ?? me.user.handle);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("private");
  const [initReadme, setInitReadme] = useState(true);
  const [defaultBranch, setDefaultBranch] = useState("");
  const [touched, setTouched] = useState(false);
  const nameProblem = name ? repoNameProblem(name) : null;
  const branchProblem = defaultBranch.trim() ? refNameProblem(defaultBranch.trim()) : null;
  const invalidate = useInvalidate();
  const create = useMutation({
    mutationFn: () =>
      api.post<Repository>("/api/repos", {
        namespace: owner,
        name,
        description: description.trim() || undefined,
        visibility,
        initReadme,
        defaultBranch: defaultBranch.trim() || undefined,
      }),
    onSuccess: (repo) => {
      invalidate("repos", "namespace-repos", "me");
      navigate(`/${repo.fullName}`);
    },
  });
  const ownerOptions = [{ path: me.user.handle, label: `${me.user.handle} (you)` }, ...groups.filter((g) => g.slug !== me.user.handle).map((g) => ({ path: g.slug, label: `${g.slug} — ${g.name}` }))];
  if (!ownerOptions.some((o) => o.path === owner)) ownerOptions.push({ path: owner, label: owner });
  return (
    <Container className="max-w-2xl">
      <h1 className="text-xl font-semibold">Create a repository</h1>
      <p className="mt-1 text-sm text-muted">A repository holds a project's files and their history. Already have one? Create it empty and push.</p>
      <form
        className="mt-6 space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (!name || nameProblem || branchProblem) return;
          create.mutate();
        }}
      >
        <Card>
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-[minmax(0,220px)_auto_minmax(0,1fr)] sm:items-start">
              <Field label="Owner" htmlFor="owner">
                <Select id="owner" className="w-full" value={owner} onChange={(e) => setOwner(e.target.value)}>
                  {ownerOptions.map((o) => (
                    <option key={o.path} value={o.path}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <span className="hidden pt-8 text-lg text-muted sm:block">/</span>
              <Field label="Repository name" htmlFor="name" error={(touched && !name ? "Enter a name" : null) ?? nameProblem} hint={name ? `${config?.baseUrl ?? ""}/${owner}/${name}` : "Letters, digits, dots, dashes and underscores."}>
                <Input id="name" value={name} onChange={(e) => setName(e.target.value)} autoFocus autoComplete="off" spellCheck={false} aria-invalid={!!nameProblem} />
              </Field>
            </div>
            <Field label={<>Description <span className="font-normal text-muted">(optional)</span></>} htmlFor="description">
              <Textarea id="description" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
          </div>
        </Card>
        <Card title="Visibility">
          <VisibilityPicker value={visibility} onChange={setVisibility} allowPublic={config?.allowPublicRepos ?? true} />
        </Card>
        <Card title="Initialize">
          <div className="space-y-4">
            <Checkbox checked={initReadme} onChange={setInitReadme} label={<span>Add a README.md <span className="text-muted">— so you can clone and browse it right away</span></span>} />
            <Field label="Default branch" htmlFor="branch" error={branchProblem} hint="Leave empty to use the server's default.">
              <Input id="branch" className="max-w-60 font-mono" placeholder={config?.defaultBranch ?? "main"} value={defaultBranch} onChange={(e) => setDefaultBranch(e.target.value)} spellCheck={false} />
            </Field>
          </div>
        </Card>
        <FormError>{create.error ? errorMessage(create.error) : null}</FormError>
        <div className="flex justify-end gap-2">
          <Button onClick={() => navigate(-1)}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create repository
          </Button>
        </div>
      </form>
    </Container>
  );
}

export function NewGroupPage() {
  const navigate = useNavigate();
  const me = useMe();
  const config = useConfig().data;
  const invalidate = useInvalidate();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [description, setDescription] = useState("");
  const effectiveSlug = slugEdited ? slug : name.trim() ? slugify(name) : "";
  const problem = effectiveSlug ? slugProblem(effectiveSlug) : null;
  const create = useMutation({
    mutationFn: () => api.post<Group>("/api/groups", { name: name.trim(), slug: effectiveSlug || undefined, description: description.trim() || undefined }),
    onSuccess: (g) => {
      invalidate("me", "groups");
      navigate(`/${g.slug}`);
    },
  });
  const allowed = me.user.role === "admin" || config?.groupCreation === "everyone";
  return (
    <Container className="max-w-2xl">
      <h1 className="text-xl font-semibold">Create a group</h1>
      <p className="mt-1 text-sm text-muted">Groups own repositories together. Members get a role (read, write, maintain or admin) on every repository in the group; you become its first admin.</p>
      {!allowed ? (
        <div className="mt-6 rounded-xl border border-line bg-warn-surface p-4 text-sm text-warn">Only administrators can create groups on this server.</div>
      ) : (
        <form
          className="mt-6 space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || problem) return;
            create.mutate();
          }}
        >
          <Card>
            <div className="space-y-4">
              <Field label="Group name" htmlFor="gname">
                <Input id="gname" value={name} onChange={(e) => setName(e.target.value)} autoFocus required />
              </Field>
              <Field label="URL" htmlFor="gslug" error={problem} hint={effectiveSlug ? `${config?.baseUrl ?? ""}/${effectiveSlug}` : "Derived from the name."}>
                <Input
                  id="gslug"
                  className="font-mono"
                  value={effectiveSlug}
                  onChange={(e) => {
                    setSlugEdited(true);
                    setSlug(e.target.value);
                  }}
                  spellCheck={false}
                />
              </Field>
              <Field label={<>Description <span className="font-normal text-muted">(optional)</span></>} htmlFor="gdesc">
                <Textarea id="gdesc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
              </Field>
            </div>
          </Card>
          <FormError>{create.error ? errorMessage(create.error) : null}</FormError>
          <div className="flex justify-end gap-2">
            <Button onClick={() => navigate(-1)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={create.isPending}>
              Create group
            </Button>
          </div>
        </form>
      )}
    </Container>
  );
}
