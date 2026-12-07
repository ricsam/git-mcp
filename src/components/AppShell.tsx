/**
 * The app frame: top bar (logo, global search, New menu, invitations indicator, user menu or sign-in) and the page.
 * Exports: AppShell({ children }). Every route except /setup, /login and /oauth/consent renders inside it, including
 * the repository pages (src/repo).
 */
import { useQueryClient } from "@tanstack/react-query";
import { BookPlus, Compass, LogOut, Mail, Plug, Plus, Search, Settings, Shield, User, UsersRound } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { PRODUCT_NAME } from "../../shared/brand";
import { api } from "../lib/api";
import { cn } from "../lib/format";
import { useConfig, useMeOptional } from "../lib/queries";
import { Logo } from "./Logo";
import { Avatar, Button, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tooltip } from "./ui";

function GlobalSearch() {
  const navigate = useNavigate();
  const loc = useLocation();
  const [params] = useSearchParams();
  const onSearch = loc.pathname === "/search";
  const [value, setValue] = useState(onSearch ? (params.get("q") ?? "") : "");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!onSearch) setValue("");
    else setValue(params.get("q") ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onSearch]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable;
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <form
      role="search"
      className="relative w-full max-w-md"
      onSubmit={(e) => {
        e.preventDefault();
        const q = value.trim();
        const type = onSearch ? (params.get("type") ?? "") : "";
        navigate(`/search?q=${encodeURIComponent(q)}${type ? `&type=${type}` : ""}`);
        inputRef.current?.blur();
      }}
    >
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
      <input
        ref={inputRef}
        type="search"
        value={value}
        aria-label="Search repositories and code"
        placeholder="Search repositories and code…"
        onChange={(e) => setValue(e.target.value)}
        className="h-9 w-full rounded-lg border border-line bg-subtle pr-10 pl-9 text-sm placeholder:text-muted focus:border-accent focus:bg-panel focus:outline-none focus:ring-2 focus:ring-accent/25"
      />
      <kbd className="pointer-events-none absolute top-1/2 right-2.5 hidden -translate-y-1/2 rounded border border-line px-1.5 font-mono text-[11px] text-muted sm:block">/</kbd>
    </form>
  );
}

function TopLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <NavLink to={to} className={({ isActive }) => cn("rounded-lg px-2.5 py-1.5 text-sm font-medium text-fg2 hover:bg-hover hover:text-fg", isActive && "text-fg")}>
      {children}
    </NavLink>
  );
}

function UserArea() {
  const me = useMeOptional().data;
  const config = useConfig().data;
  const navigate = useNavigate();
  const loc = useLocation();
  const qc = useQueryClient();
  if (!me) {
    const onAuthPage = loc.pathname === "/login";
    return onAuthPage ? null : (
      <Link to={`/login?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`}>
        <Button variant="primary" size="sm">
          Sign in
        </Button>
      </Link>
    );
  }
  const isAdmin = me.user.role === "admin";
  const canCreateGroup = isAdmin || config?.groupCreation === "everyone";
  return (
    <div className="flex items-center gap-1">
      <Menu>
        <MenuTrigger asChild>
          <Button variant="ghost" size="sm" aria-label="Create new">
            <Plus />
            <span className="hidden sm:inline">New</span>
          </Button>
        </MenuTrigger>
        <MenuContent>
          <MenuItem icon={<BookPlus />} onSelect={() => navigate("/new")}>
            New repository
          </MenuItem>
          {canCreateGroup && (
            <MenuItem icon={<UsersRound />} onSelect={() => navigate("/groups/new")}>
              New group
            </MenuItem>
          )}
        </MenuContent>
      </Menu>
      <Tooltip content={me.pendingInvitations ? `${me.pendingInvitations} pending invitation${me.pendingInvitations === 1 ? "" : "s"}` : "Invitations"}>
        <Link
          to="/settings/invitations"
          className="relative inline-flex size-8 items-center justify-center rounded-lg text-fg2 hover:bg-hover hover:text-fg"
          aria-label={me.pendingInvitations ? `Invitations (${me.pendingInvitations} pending)` : "Invitations"}
        >
          <Mail className="size-4" />
          {me.pendingInvitations > 0 && (
            <span className="absolute -top-0.5 -right-0.5 flex min-w-4 items-center justify-center rounded-full bg-accent-solid px-1 text-[10px] font-semibold text-white">
              {me.pendingInvitations}
            </span>
          )}
        </Link>
      </Tooltip>
      <Menu>
        <MenuTrigger asChild>
          <button className="ml-1 rounded-full focus-visible:outline-2" aria-label="Account menu">
            <Avatar name={me.user.name} />
          </button>
        </MenuTrigger>
        <MenuContent className="w-60">
          <MenuLabel>
            Signed in as <span className="font-medium text-fg">@{me.user.handle}</span>
          </MenuLabel>
          <MenuSeparator />
          <MenuItem icon={<User />} onSelect={() => navigate(`/${me.user.handle}`)}>
            Your profile
          </MenuItem>
          <MenuItem icon={<Settings />} onSelect={() => navigate("/settings")}>
            Settings
          </MenuItem>
          <MenuItem icon={<Plug />} onSelect={() => navigate("/connect")}>
            Connect git &amp; MCP
          </MenuItem>
          {isAdmin && (
            <MenuItem icon={<Shield />} onSelect={() => navigate("/admin")}>
              Administration
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem
            icon={<LogOut />}
            onSelect={async () => {
              await api.post("/api/auth/logout", undefined, { noAuthRedirect: true }).catch(() => {});
              qc.clear();
              window.location.href = "/login";
            }}
          >
            Sign out
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col">
      <header className="sticky top-0 z-30 border-b border-line bg-panel/95 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-[1400px] items-center gap-3 px-3 sm:px-5">
          <Link to="/" className="flex shrink-0 items-center gap-2 rounded-lg pr-1" aria-label={`${PRODUCT_NAME} home`}>
            <Logo />
            <span className="hidden text-[15px] font-semibold tracking-tight md:inline">{PRODUCT_NAME}</span>
          </Link>
          <GlobalSearch />
          <nav className="hidden items-center lg:flex" aria-label="Main">
            <TopLink to="/explore">
              <span className="inline-flex items-center gap-1.5">
                <Compass className="size-4" />
                Explore
              </span>
            </TopLink>
          </nav>
          <div className="ml-auto">
            <UserArea />
          </div>
        </div>
      </header>
      <main className="flex-1">{children}</main>
    </div>
  );
}
