/**
 * Shared UI primitives (used by src/pages and src/repo). Keep exports stable.
 * Form: Button (variant primary|secondary|ghost|danger|outline-danger, size sm|md|icon|icon-sm, loading), Input, Textarea,
 *   Select (native), Field (label/hint/error), Checkbox, RoleSelect (RepoRole ladder with descriptions).
 * Feedback: Badge (tone), VisibilityBadge, Spinner, Skeleton, EmptyState, ErrorState, PageLoader.
 * Overlays: Dialog, ConfirmDialog (confirmText = typed confirmation), Menu/MenuTrigger/MenuContent/MenuItem/MenuSeparator/
 *   MenuLabel (Radix dropdown), Tooltip (needs <TooltipProvider>, mounted in App).
 * Layout: Tabs/TabPanel (Radix), PageHeader, Card, Avatar (initials), Container.
 * Misc: CopyButton, copyText, CodeBlock, RelativeTime, LoadMore (cursor pagination), UserPicker (GET /api/users).
 */
import * as RDialog from "@radix-ui/react-dialog";
import * as RMenu from "@radix-ui/react-dropdown-menu";
import * as RTabs from "@radix-ui/react-tabs";
import * as RTooltip from "@radix-ui/react-tooltip";
import { Check, Copy, Globe, Loader2, Lock, Building2, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { DirectoryUser, RepoRole, Visibility } from "../../shared/types";
import { REPO_ROLES, ROLE_DESCRIPTIONS, ROLE_LABELS } from "../../shared/roles";
import { api } from "../lib/api";
import { forwardRef, useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { toast } from "sonner";
import { cn, formatDateTime, formatRelative } from "../lib/format";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "outline-danger";
type Size = "sm" | "md" | "icon" | "icon-sm";

const variants: Record<Variant, string> = {
  primary: "bg-accent-solid text-white hover:bg-accent-solid-hover border border-transparent",
  secondary: "bg-panel text-fg border border-line hover:bg-hover",
  ghost: "text-fg2 hover:bg-hover hover:text-fg border border-transparent",
  danger: "bg-danger-solid text-white hover:opacity-90 border border-transparent",
  "outline-danger": "bg-panel text-danger border border-line hover:bg-danger-surface",
};
const sizes: Record<Size, string> = {
  sm: "h-8 px-2.5 text-[13px] gap-1.5",
  md: "h-9 px-3.5 text-sm gap-2",
  icon: "h-9 w-9 justify-center",
  "icon-sm": "h-7 w-7 justify-center",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", loading, className, children, disabled, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={cn(
        "inline-flex shrink-0 items-center rounded-lg font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4",
        variants[variant],
        sizes[size],
        className,
      )}
      {...rest}
    >
      {loading && <Loader2 className="animate-spin" />}
      {children}
    </button>
  );
});

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return (
    <input
      ref={ref}
      className={cn(
        "h-9 w-full rounded-lg border border-line bg-panel px-3 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25 disabled:opacity-60",
        className,
      )}
      {...rest}
    />
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return (
    <textarea
      ref={ref}
      className={cn(
        "w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25",
        className,
      )}
      {...rest}
    />
  );
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, ...rest }, ref) {
  return (
    <select
      ref={ref}
      className={cn(
        "h-9 rounded-lg border border-line bg-panel px-2.5 text-sm text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25 disabled:opacity-60",
        className,
      )}
      {...rest}
    />
  );
});

export function Field({ label, hint, error, children, htmlFor }: { label: ReactNode; hint?: ReactNode; error?: string | null; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-[13px] font-medium text-fg2">
        {label}
      </label>
      {children}
      {error ? <p className="text-xs text-danger">{error}</p> : hint ? <p className="text-xs text-muted">{hint}</p> : null}
    </div>
  );
}

export function Checkbox({ checked, onChange, label, disabled, id }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean; id?: string }) {
  return (
    <label className={cn("inline-flex cursor-pointer items-center gap-2 text-sm", disabled && "cursor-not-allowed opacity-60")}>
      <input id={id} type="checkbox" className="size-4 accent-[var(--accent-solid)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function Badge({ children, tone = "neutral", className, title }: { children: ReactNode; tone?: "neutral" | "accent" | "success" | "warn" | "danger"; className?: string; title?: string }) {
  const tones = {
    neutral: "bg-subtle text-fg2 border-line",
    accent: "bg-selected text-accent border-transparent",
    success: "bg-success-surface text-success border-transparent",
    warn: "bg-warn-surface text-warn border-transparent",
    danger: "bg-danger-surface text-danger border-transparent",
  };
  return (
    <span title={title} className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap [&_svg]:size-3", tones[tone], className)}>
      {children}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn("size-5 animate-spin text-muted", className)} aria-label="Loading" />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-md bg-hover", className)} />;
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
      {icon && <div className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-subtle text-muted [&_svg]:size-7">{icon}</div>}
      <h3 className="text-base font-semibold">{title}</h3>
      {children && <div className="mt-1 max-w-md text-sm text-muted">{children}</div>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="m-6 rounded-xl border border-line bg-danger-surface p-4 text-sm text-danger">
      {error instanceof Error ? error.message : String(error)}
      {retry && (
        <Button size="sm" className="ml-3" onClick={retry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1px]" />
        <RDialog.Content
          className={cn(
            "fixed top-1/2 left-1/2 z-50 flex max-h-[88vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col rounded-2xl border border-line bg-panel shadow-pop focus:outline-none",
            className,
          )}
          aria-describedby={description ? undefined : undefined}
        >
          <div className="flex items-start justify-between gap-4 px-5 pt-5 pb-3">
            <div className="min-w-0">
              <RDialog.Title className="text-base font-semibold break-words">{title}</RDialog.Title>
              {description ? <RDialog.Description className="mt-1 text-sm text-muted">{description}</RDialog.Description> : <RDialog.Description className="sr-only">Dialog</RDialog.Description>}
            </div>
            <RDialog.Close asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Close">
                <X />
              </Button>
            </RDialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">{children}</div>
          {footer && <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  confirmLabel = "Confirm",
  danger,
  onConfirm,
  confirmText,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: ReactNode;
  children?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<unknown> | void;
  /** Require typing this text to confirm. */
  confirmText?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) setTyped("");
        onOpenChange(o);
      }}
      title={title}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            variant={danger ? "danger" : "primary"}
            loading={busy}
            disabled={confirmText !== undefined && typed !== confirmText}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
                onOpenChange(false);
                setTyped("");
              } catch (e) {
                toast.error(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-fg2">
        {children}
        {confirmText !== undefined && (
          <Field label={<>Type <span className="font-mono font-semibold text-fg">{confirmText}</span> to confirm</>}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus aria-label="Confirmation" />
          </Field>
        )}
      </div>
    </Dialog>
  );
}

export const Menu = RMenu.Root;
export const MenuTrigger = RMenu.Trigger;

export function MenuContent({ children, align = "end", className }: { children: ReactNode; align?: "start" | "end" | "center"; className?: string }) {
  return (
    <RMenu.Portal>
      <RMenu.Content align={align} sideOffset={4} className={cn("z-50 min-w-48 rounded-xl border border-line bg-panel p-1 shadow-pop", className)}>
        {children}
      </RMenu.Content>
    </RMenu.Portal>
  );
}

export const menuItemClass =
  "flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm text-fg outline-none select-none data-[highlighted]:bg-hover data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 [&_svg]:size-4 [&_svg]:text-muted";

export function MenuItem({ children, onSelect, danger, disabled, icon }: { children: ReactNode; onSelect?: () => void; danger?: boolean; disabled?: boolean; icon?: ReactNode }) {
  return (
    <RMenu.Item className={cn(menuItemClass, danger && "text-danger [&_svg]:text-danger")} onSelect={onSelect} disabled={disabled}>
      {icon}
      {children}
    </RMenu.Item>
  );
}

export function MenuSeparator() {
  return <RMenu.Separator className="my-1 h-px bg-line" />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <RMenu.Label className="px-2.5 py-1 text-xs text-muted">{children}</RMenu.Label>;
}

export function Tabs({ value, onValueChange, tabs, children }: { value: string; onValueChange: (v: string) => void; tabs: { value: string; label: ReactNode }[]; children: ReactNode }) {
  return (
    <RTabs.Root value={value} onValueChange={onValueChange}>
      <RTabs.List className="flex gap-1 border-b border-line">
        {tabs.map((t) => (
          <RTabs.Trigger
            key={t.value}
            value={t.value}
            className="-mb-px border-b-2 border-transparent px-3 py-2 text-sm font-medium text-muted hover:text-fg data-[state=active]:border-accent data-[state=active]:text-fg"
          >
            {t.label}
          </RTabs.Trigger>
        ))}
      </RTabs.List>
      {children}
    </RTabs.Root>
  );
}
export const TabPanel = RTabs.Content;

export function Tooltip({ content, children }: { content: ReactNode; children: ReactNode }) {
  return (
    <RTooltip.Root delayDuration={400}>
      <RTooltip.Trigger asChild>{children}</RTooltip.Trigger>
      <RTooltip.Portal>
        <RTooltip.Content sideOffset={4} className="z-50 rounded-md bg-[#172033] px-2 py-1 text-xs text-white shadow-pop">
          {content}
        </RTooltip.Content>
      </RTooltip.Portal>
    </RTooltip.Root>
  );
}

export async function copyText(text: string, label = "Copied to clipboard") {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(label);
  } catch {
    toast.error("Could not copy; select and copy manually");
  }
}

export function CopyButton({ text, label = "Copy", size = "sm" }: { text: string; label?: string; size?: Size }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size={size}
      aria-label={label}
      onClick={async () => {
        await copyText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? <Check /> : <Copy />}
      {size !== "icon" && size !== "icon-sm" && label}
    </Button>
  );
}

export function CodeBlock({ code, label }: { code: string; label?: string }) {
  return (
    <div className="group relative rounded-lg border border-line bg-subtle">
      {label && <div className="border-b border-line px-3 py-1.5 text-xs text-muted">{label}</div>}
      <pre className="overflow-x-auto p-3 pr-12 font-mono text-[13px] leading-relaxed whitespace-pre">{code}</pre>
      <div className="absolute top-1.5 right-1.5">
        <CopyButton text={code} size="icon-sm" label="Copy snippet" />
      </div>
    </div>
  );
}

export function PageHeader({ title, description, actions, children }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="border-b border-line bg-panel px-4 py-4 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{title}</h1>
          {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

export function Card({ title, description, children, className, actions }: { title?: ReactNode; description?: ReactNode; children: ReactNode; className?: string; actions?: ReactNode }) {
  return (
    <section className={cn("rounded-xl border border-line bg-panel", className)}>
      {(title || actions) && (
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-3.5">
          <div>
            {title && <h2 className="text-[15px] font-semibold">{title}</h2>}
            {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function Avatar({ name, className }: { name: string; className?: string }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span
      aria-hidden
      className={cn("inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white", className)}
      style={{ background: `hsl(${h} 55% 48%)` }}
    >
      {initials || "?"}
    </span>
  );
}

export { TooltipProvider } from "@radix-ui/react-tooltip";

export function Container({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("mx-auto w-full max-w-6xl px-4 py-6 sm:px-6", className)}>{children}</div>;
}

export function PageLoader() {
  return (
    <div className="flex justify-center py-20">
      <Spinner />
    </div>
  );
}

const VIS: Record<Visibility, { label: string; icon: ReactNode; title: string }> = {
  private: { label: "Private", icon: <Lock />, title: "Only people with access can see this repository" },
  internal: { label: "Internal", icon: <Building2 />, title: "Every signed-in user can see this repository" },
  public: { label: "Public", icon: <Globe />, title: "Anyone, including visitors who are not signed in, can see this repository" },
};
export const VISIBILITY_LABELS: Record<Visibility, string> = { private: "Private", internal: "Internal", public: "Public" };

export function VisibilityBadge({ visibility }: { visibility: Visibility }) {
  const v = VIS[visibility];
  return (
    <Badge tone={visibility === "public" ? "success" : visibility === "internal" ? "accent" : "neutral"} title={v.title}>
      {v.icon}
      {v.label}
    </Badge>
  );
}

/** "3 hours ago" with the exact time as a tooltip; re-renders every minute. */
export function RelativeTime({ at, className }: { at: string | null | undefined; className?: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!at) return <span className={className}>—</span>;
  return (
    <time dateTime={at} title={formatDateTime(at)} className={className}>
      {formatRelative(at)}
    </time>
  );
}

/** "Load more" button for useInfiniteQuery lists. */
export function LoadMore({ hasMore, loading, onLoad }: { hasMore: boolean; loading?: boolean; onLoad: () => void }) {
  if (!hasMore) return null;
  return (
    <div className="flex justify-center py-3">
      <Button size="sm" loading={loading} onClick={onLoad}>
        Load more
      </Button>
    </div>
  );
}

/** Native select over the role ladder; shows the selected role's description below when `describe` is set. */
export function RoleSelect({ value, onChange, describe, id, disabled, "aria-label": ariaLabel }: { value: RepoRole; onChange: (r: RepoRole) => void; describe?: boolean; id?: string; disabled?: boolean; "aria-label"?: string }) {
  return (
    <div className="space-y-1">
      <Select id={id} aria-label={ariaLabel ?? "Role"} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as RepoRole)}>
        {REPO_ROLES.map((r) => (
          <option key={r} value={r} title={ROLE_DESCRIPTIONS[r]}>
            {ROLE_LABELS[r]}
          </option>
        ))}
      </Select>
      {describe && <p className="text-xs text-muted">{ROLE_DESCRIPTIONS[value]}</p>}
    </div>
  );
}

/** Search users (GET /api/users?q=) and pick one. `exclude` hides user IDs (e.g. existing members). */
export function UserPicker({ onSelect, exclude = [], placeholder = "Search by name, handle or email", autoFocus }: { onSelect: (u: DirectoryUser) => void; exclude?: string[]; placeholder?: string; autoFocus?: boolean }) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const { data, isFetching } = useQuery({
    queryKey: ["users", debounced],
    queryFn: () => api.get<DirectoryUser[]>("/api/users", { query: { q: debounced, limit: 10 } }),
    enabled: debounced.length > 0,
  });
  const results = (data ?? []).filter((u) => !exclude.includes(u.id));
  const pick = (u: DirectoryUser) => {
    onSelect(u);
    setQ("");
    setOpen(false);
  };
  return (
    <div className="relative">
      <Input
        role="combobox"
        aria-expanded={open && results.length > 0}
        aria-label="Search users"
        placeholder={placeholder}
        value={q}
        autoFocus={autoFocus}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, results.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
          else if (e.key === "Enter" && results[active]) { e.preventDefault(); pick(results[active]!); }
          else if (e.key === "Escape") setOpen(false);
        }}
      />
      {open && debounced && (
        <ul role="listbox" className="absolute z-50 mt-1 max-h-72 w-full overflow-auto rounded-xl border border-line bg-panel p-1 shadow-pop">
          {isFetching && results.length === 0 && <li className="px-3 py-2 text-sm text-muted">Searching…</li>}
          {!isFetching && results.length === 0 && <li className="px-3 py-2 text-sm text-muted">No users found</li>}
          {results.map((u, i) => (
            <li
              key={u.id}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => { e.preventDefault(); pick(u); }}
              onMouseEnter={() => setActive(i)}
              className={cn("flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm", i === active && "bg-hover")}
            >
              <Avatar name={u.name} />
              <span className="min-w-0">
                <span className="block truncate font-medium">{u.name}</span>
                <span className="block truncate text-xs text-muted">@{u.handle}{u.email ? ` · ${u.email}` : ""}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
