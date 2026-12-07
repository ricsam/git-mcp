/**
 * Repository list rows. Exports: RepoRow({ repo, showOwner }), RepoList({ repos, showOwner, empty }),
 * RepoFilters (search + sort + visibility controls) and GroupRow.
 */
import { SafeText } from "../lib/unicode";
import { GitFork, GitMerge, GitPullRequest, UsersRound, Archive, BookMarked } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Group, RepoSummary, Visibility } from "../../shared/types";
import { pluralize } from "../lib/format";
import type { RepoListParams } from "../lib/queries";
import { Avatar, Badge, Input, RelativeTime, Select, Skeleton, VisibilityBadge } from "./ui";

export function RepoRow({ repo, showOwner = true }: { repo: RepoSummary; showOwner?: boolean }) {
  return (
    <li className="flex flex-col gap-1.5 px-4 py-3.5 hover:bg-subtle/60">
      <div className="flex flex-wrap items-center gap-2">
        <BookMarked className="size-4 shrink-0 text-muted" />
        <Link to={`/${repo.fullName}`} className="font-semibold text-accent hover:underline">
          {showOwner ? (
            <>
              <span className="font-normal">{repo.owner.path} / </span>
              {repo.name}
            </>
          ) : (
            repo.name
          )}
        </Link>
        <VisibilityBadge visibility={repo.visibility} />
        {repo.archived && (
          <Badge tone="warn">
            <Archive />
            Archived
          </Badge>
        )}
      </div>
      {repo.parent && (
        <div className="flex items-center gap-1 text-xs text-muted">
          <GitFork className="size-3" /> Forked from{" "}
          <Link to={`/${repo.parent.fullName}`} className="hover:text-accent hover:underline">
            {repo.parent.fullName}
          </Link>
        </div>
      )}
      {repo.description && <p className="text-sm text-fg2"><SafeText text={repo.description} /></p>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        {repo.openMergeRequests > 0 && (
          <span className="inline-flex items-center gap-1">
            <GitMerge className="size-3.5" />
            {pluralize(repo.openMergeRequests, "merge request")}
          </span>
        )}
        {repo.openPullRequests > 0 && (
          <span className="inline-flex items-center gap-1">
            <GitPullRequest className="size-3.5" />
            {pluralize(repo.openPullRequests, "pull request")}
          </span>
        )}
        {repo.empty ? <span>Empty repository</span> : <span>Updated <RelativeTime at={repo.pushedAt ?? repo.updatedAt} /></span>}
      </div>
    </li>
  );
}

export function RepoList({ repos, showOwner = true, loading, empty }: { repos: RepoSummary[]; showOwner?: boolean; loading?: boolean; empty?: ReactNode }) {
  if (loading)
    return (
      <div className="space-y-3 p-4">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-14" />
        ))}
      </div>
    );
  if (repos.length === 0) return <>{empty ?? <p className="px-4 py-8 text-center text-sm text-muted">No repositories.</p>}</>;
  return (
    <ul className="divide-y divide-line">
      {repos.map((r) => (
        <RepoRow key={r.id} repo={r} showOwner={showOwner} />
      ))}
    </ul>
  );
}

export function RepoFilters({ value, onChange, showVisibility = true }: { value: RepoListParams; onChange: (v: RepoListParams) => void; showVisibility?: boolean }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Input
        type="search"
        aria-label="Find a repository"
        placeholder="Find a repository…"
        className="min-w-48 flex-1"
        value={value.q ?? ""}
        onChange={(e) => onChange({ ...value, q: e.target.value })}
      />
      {showVisibility && (
        <Select aria-label="Visibility" value={value.visibility ?? ""} onChange={(e) => onChange({ ...value, visibility: e.target.value as Visibility | "" })}>
          <option value="">Any visibility</option>
          <option value="public">Public</option>
          <option value="internal">Internal</option>
          <option value="private">Private</option>
        </Select>
      )}
      <Select aria-label="Sort" value={value.sort ?? "updated"} onChange={(e) => onChange({ ...value, sort: e.target.value as RepoListParams["sort"] })}>
        <option value="updated">Recently updated</option>
        <option value="pushed">Recently pushed</option>
        <option value="created">Newest</option>
        <option value="name">Name</option>
      </Select>
    </div>
  );
}

export function GroupRow({ group }: { group: Group }) {
  return (
    <li className="flex items-center gap-3 px-4 py-3 hover:bg-subtle/60">
      <Avatar name={group.name} className="size-9 rounded-lg" />
      <div className="min-w-0 flex-1">
        <Link to={`/${group.slug}`} className="font-semibold hover:text-accent hover:underline">
          {group.name}
        </Link>
        <span className="ml-2 text-xs text-muted">@{group.slug}</span>
        {group.description && <p className="truncate text-sm text-fg2">{group.description}</p>}
      </div>
      <div className="hidden shrink-0 items-center gap-3 text-xs text-muted sm:flex">
        <span className="inline-flex items-center gap-1">
          <UsersRound className="size-3.5" />
          {pluralize(group.memberCount, "member")}
        </span>
        <span>{pluralize(group.repoCount, "repository", "repositories")}</span>
        {group.myRole && <Badge tone="accent">{group.myRole}</Badge>}
      </div>
    </li>
  );
}
