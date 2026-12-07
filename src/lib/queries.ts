/**
 * TanStack Query client and hooks shared by every page.
 * Exports: queryClient; useConfig (PublicConfig); useMeOptional (Me | null, never redirects); useMe (inside signed-in
 * routes); useGroups(scope); useGroup(slug); useNamespace(path); useRepos(params) (infinite Page<RepoSummary>);
 * useNamespaceRepos(path, params); useInvitations; flattenPages; useInvalidate(keys).
 * Query keys: ["config"], ["me"], ["groups", scope, q], ["group", slug], ["namespace", path], ["repos", params],
 * ["namespace-repos", path, params], ["invitations"], ["users", q].
 */
import { QueryClient, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { Group, GroupDetail, Me, NamespaceDetail, Page, PublicConfig, RepoInvitation, RepoSummary, Visibility } from "../../shared/types";
import { api, ApiError } from "./api";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
    },
  },
});

export function useConfig() {
  return useQuery({ queryKey: ["config"], queryFn: () => api.get<PublicConfig>("/api/config", { noAuthRedirect: true }), staleTime: 60_000 });
}

/** The signed-in user, or null when signed out (never redirects). */
export function useMeOptional() {
  return useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      try {
        return await api.get<Me>("/api/me", { noAuthRedirect: true });
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || e.code === "setup_required")) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
}

/** Use inside routes wrapped in RequireAuth, where me is loaded. */
export function useMe(): Me {
  const { data } = useMeOptional();
  if (!data) throw new Error("useMe outside of a signed-in route");
  return data;
}

export function useGroups(scope: "mine" | "all" = "mine", q = "", enabled = true) {
  return useQuery({ queryKey: ["groups", scope, q], queryFn: () => api.get<Group[]>("/api/groups", { query: { scope, q } }), enabled });
}

export function useGroup(slug: string) {
  return useQuery({ queryKey: ["group", slug], queryFn: () => api.get<GroupDetail>(`/api/groups/${encodeURIComponent(slug)}`, { noAuthRedirect: true }) });
}

export function useNamespace(path: string) {
  return useQuery({ queryKey: ["namespace", path], queryFn: () => api.get<NamespaceDetail>(`/api/namespaces/${encodeURIComponent(path)}`, { noAuthRedirect: true }) });
}

export interface RepoListParams {
  scope?: "explore" | "mine" | "member";
  q?: string;
  visibility?: Visibility | "";
  sort?: "updated" | "name" | "created" | "pushed";
  limit?: number;
}

export function useRepos(params: RepoListParams = {}, enabled = true) {
  return useInfiniteQuery({
    queryKey: ["repos", params],
    queryFn: ({ pageParam }) => api.get<Page<RepoSummary>>("/api/repos", { query: { ...params, cursor: pageParam }, noAuthRedirect: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
  });
}

export function useNamespaceRepos(path: string, params: Omit<RepoListParams, "scope" | "visibility"> = {}) {
  return useInfiniteQuery({
    queryKey: ["namespace-repos", path, params],
    queryFn: ({ pageParam }) =>
      api.get<Page<RepoSummary>>(`/api/namespaces/${encodeURIComponent(path)}/repos`, { query: { ...params, cursor: pageParam }, noAuthRedirect: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useInvitations(enabled = true) {
  return useQuery({ queryKey: ["invitations"], queryFn: () => api.get<RepoInvitation[]>("/api/me/invitations"), enabled });
}

export function flattenPages<T>(data: InfiniteData<Page<T>> | undefined): T[] {
  return data?.pages.flatMap((p) => p.items) ?? [];
}

/** Returns a function invalidating the given query key prefixes. */
export function useInvalidate() {
  const qc = useQueryClient();
  return (...keys: string[]) => {
    for (const key of keys) qc.invalidateQueries({ queryKey: [key] });
  };
}
