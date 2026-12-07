import { useQuery } from "@tanstack/react-query";
import { FileCode } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import type { CodeSearchResult } from "../../shared/types";
import { api } from "../lib/api";
import { flattenPages, useMeOptional, useRepos } from "../lib/queries";
import { RepoList } from "../components/RepoList";
import { Container, ErrorState, LoadMore, Spinner, Tabs } from "../components/ui";

function encodePath(p: string) {
  return p.split("/").map(encodeURIComponent).join("/");
}

/** /search?q=&type=code|repositories: repositories by name and code across readable repositories. */
export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const q = (params.get("q") ?? "").trim();
  const type = params.get("type") === "code" ? "code" : "repositories";
  const me = useMeOptional().data;
  const repos = useRepos({ scope: "explore", q, sort: "updated" }, type === "repositories" && !!q);
  const code = useQuery({
    queryKey: ["code-search", q],
    queryFn: () => api.get<CodeSearchResult>("/api/search/code", { query: { q, limit: 50 }, noAuthRedirect: true }),
    enabled: type === "code" && q.length >= 2,
  });
  return (
    <Container className="max-w-4xl">
      <h1 className="mb-4 text-xl font-semibold">{q ? <>Results for “{q}”</> : "Search"}</h1>
      <Tabs
        value={type}
        onValueChange={(v) => setParams({ q, ...(v === "code" ? { type: "code" } : {}) }, { replace: true })}
        tabs={[
          { value: "repositories", label: "Repositories" },
          { value: "code", label: "Code" },
        ]}
      >
        <div className="mt-4 rounded-xl border border-line bg-panel">
          {!q ? (
            <p className="px-4 py-10 text-center text-sm text-muted">Type in the search box at the top to search {me ? "the repositories you can see" : "public repositories"}.</p>
          ) : type === "repositories" ? (
            repos.isError ? (
              <ErrorState error={repos.error} />
            ) : (
              <>
                <RepoList repos={flattenPages(repos.data)} loading={repos.isLoading} empty={<p className="px-4 py-10 text-center text-sm text-muted">No repositories match “{q}”.</p>} />
                <LoadMore hasMore={!!repos.hasNextPage} loading={repos.isFetchingNextPage} onLoad={() => repos.fetchNextPage()} />
              </>
            )
          ) : q.length < 2 ? (
            <p className="px-4 py-10 text-center text-sm text-muted">Type at least two characters to search code.</p>
          ) : code.isLoading ? (
            <div className="flex justify-center py-10">
              <Spinner />
            </div>
          ) : code.isError ? (
            <ErrorState error={code.error} retry={() => code.refetch()} />
          ) : code.data && code.data.hits.length > 0 ? (
            <>
              <ul className="divide-y divide-line">
                {code.data.hits.map((h, i) => (
                  <li key={`${h.repo.id}:${h.path}:${h.line}:${i}`} className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-1.5 text-sm">
                      <FileCode className="size-4 text-muted" />
                      <Link to={`/${h.repo.fullName}`} className="text-fg2 hover:text-accent hover:underline">
                        {h.repo.fullName}
                      </Link>
                      <span className="text-muted">·</span>
                      <Link to={`/${h.repo.fullName}/blob/${encodePath(h.ref)}/${encodePath(h.path)}#L${h.line}`} className="font-medium text-accent hover:underline">
                        {h.path}
                      </Link>
                    </div>
                    <pre className="mt-1.5 overflow-x-auto rounded-lg bg-subtle px-3 py-1.5 font-mono text-[12.5px]">
                      <span className="mr-3 text-muted select-none">{h.line}</span>
                      {h.preview}
                    </pre>
                  </li>
                ))}
              </ul>
              {code.data.truncated && <p className="border-t border-line px-4 py-2.5 text-xs text-muted">More results exist; refine your search to narrow them down.</p>}
            </>
          ) : (
            <p className="px-4 py-10 text-center text-sm text-muted">No code matches “{q}” on the default branches you can see.</p>
          )}
        </div>
      </Tabs>
    </Container>
  );
}
