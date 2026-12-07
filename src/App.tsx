import { QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { Toaster } from "sonner";
import { setUnauthorizedHandler } from "./lib/api";
import { queryClient, useConfig, useMeOptional } from "./lib/queries";
import { TooltipProvider } from "./components/ui";
import { AppShell } from "./components/AppShell";
import { FullPageSpinner } from "./components/FullPageSpinner";
import { NotFound } from "./components/NotFound";
import { LoginPage, SetupPage, ConsentPage, ChangePasswordPage } from "./pages/auth";

const named = <M extends Record<string, unknown>>(load: () => Promise<M>, key: keyof M) =>
  lazy(() => load().then((m) => ({ default: m[key] as ComponentType })));
const HomePage = named(() => import("./pages/home"), "HomePage");
const ExplorePage = named(() => import("./pages/home"), "ExplorePage");
const SearchPage = named(() => import("./pages/search"), "SearchPage");
const NewRepoPage = named(() => import("./pages/new"), "NewRepoPage");
const NewGroupPage = named(() => import("./pages/new"), "NewGroupPage");
const OwnerPage = named(() => import("./pages/owner"), "OwnerPage");
const SettingsApp = named(() => import("./pages/settings"), "SettingsApp");
const AdminApp = named(() => import("./pages/admin"), "AdminApp");
const ConnectPage = named(() => import("./pages/connect"), "ConnectPage");
const RepoApp = lazy(() => import("./repo/index"));

const loginPath = (loc: { pathname: string; search: string }) => `/login?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`;
const NO_REDIRECT = ["/login", "/setup", "/change-password"];

function GlobalHandlers() {
  const navigate = useNavigate();
  useEffect(() => {
    setUnauthorizedHandler(
      () => {
        const loc = window.location;
        if (NO_REDIRECT.some((p) => loc.pathname.startsWith(p))) return;
        queryClient.setQueryData(["me"], null);
        navigate(loginPath(loc), { replace: true });
      },
      () => {
        const loc = window.location;
        if (loc.pathname.startsWith("/change-password")) return;
        queryClient.invalidateQueries({ queryKey: ["me"] });
        navigate(`/change-password?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`, { replace: true });
      },
      () => {
        if (window.location.pathname !== "/setup") navigate("/setup", { replace: true });
      },
    );
  }, [navigate]);
  return null;
}

/** Frame for every app page: sends to /setup before the first account, and to /change-password when required. */
function Shell() {
  const config = useConfig();
  const me = useMeOptional();
  const loc = useLocation();
  if (config.isLoading || me.isLoading) return <FullPageSpinner />;
  if (config.data?.needsSetup) return <Navigate to="/setup" replace />;
  if (me.data?.user.mustChangePassword) return <Navigate to={`/change-password?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  return (
    <AppShell>
      <Suspense fallback={<FullPageSpinner />}>
        <Outlet />
      </Suspense>
    </AppShell>
  );
}

function RequireAuth() {
  const me = useMeOptional();
  const loc = useLocation();
  if (me.isLoading) return <FullPageSpinner />;
  if (!me.data) return <Navigate to={loginPath(loc)} replace />;
  return <Outlet />;
}

function RequireAdmin() {
  const me = useMeOptional();
  if (me.data?.user.role !== "admin") return <NotFound />;
  return <Outlet />;
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <BrowserRouter>
          <GlobalHandlers />
          <Suspense fallback={<FullPageSpinner />}>
            <Routes>
              <Route path="/setup" element={<SetupPage />} />
              <Route path="/login" element={<LoginPage />} />
              <Route path="/oauth/consent" element={<ConsentPage />} />
              <Route path="/change-password" element={<ChangePasswordPage />} />
              <Route element={<Shell />}>
                <Route path="/" element={<HomePage />} />
                <Route path="/explore" element={<ExplorePage />} />
                <Route path="/search" element={<SearchPage />} />
                <Route path="/connect" element={<ConnectPage />} />
                <Route element={<RequireAuth />}>
                  <Route path="/new" element={<NewRepoPage />} />
                  <Route path="/groups/new" element={<NewGroupPage />} />
                  <Route path="/settings/*" element={<SettingsApp />} />
                  <Route element={<RequireAdmin />}>
                    <Route path="/admin/*" element={<AdminApp />} />
                  </Route>
                </Route>
                <Route path="/:owner" element={<OwnerPage />} />
                <Route path="/:owner/:repo/*" element={<RepoApp />} />
                <Route path="*" element={<NotFound />} />
              </Route>
            </Routes>
          </Suspense>
        </BrowserRouter>
        <Toaster position="bottom-center" richColors closeButton />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export { NotFound };
