/**
 * Commit statuses in the web app: StatusIcon (one state), CommitStatusIcon (a commit's combined state with a popover of its
 * checks, for commit and branch lists), useCombinedStatuses (GET …/statuses?shas= for a list), ChecksList, CommitChecks
 * (the commit page) and ChangeChecks (the checks panel of merge and pull requests).
 */
import * as Popover from "@radix-ui/react-popover";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, CircleSlash, X } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { Link } from "react-router-dom";
import type { ChangeRequest, CombinedStatus, CombinedStatusState, CommitStatus, CommitStatusState } from "../../shared/types";
import { api } from "../lib/api";
import { cn, pluralize } from "../lib/format";
import { SafeText } from "../lib/unicode";
import { Badge, RelativeTime } from "../components/ui";
import { ShaLink, useRepo } from "./common";

export const STATE_LABELS: Record<CommitStatusState, string> = { pending: "Pending", running: "Running", success: "Successful", failure: "Failing", error: "Error", cancelled: "Cancelled" };

const SUMMARY: Record<CombinedStatusState, string> = {
  success: "All checks have passed",
  failure: "Some checks were not successful",
  pending: "Some checks haven't completed yet",
  none: "No checks",
};

/** A small icon for a state: green check, red cross (an alert for errors), amber dot while pending, blue while running, grey when cancelled. */
export function StatusIcon({ state, className }: { state: CommitStatusState | CombinedStatusState; className?: string }) {
  const dot = (color: string, pulse = false) => (
    <span aria-hidden className={cn("inline-flex size-4 shrink-0 items-center justify-center", className)}>
      <span className={cn("size-2 rounded-full", color, pulse && "animate-pulse")} />
    </span>
  );
  switch (state) {
    case "success":
      return <Check aria-hidden className={cn("size-4 shrink-0 text-success", className)} />;
    case "failure":
      return <X aria-hidden className={cn("size-4 shrink-0 text-danger", className)} />;
    case "error":
      return <CircleAlert aria-hidden className={cn("size-4 shrink-0 text-danger", className)} />;
    case "cancelled":
      return <CircleSlash aria-hidden className={cn("size-4 shrink-0 text-muted", className)} />;
    case "running":
      return dot("bg-accent", true);
    case "pending":
      return dot("bg-amber-500");
    default:
      return null;
  }
}

/** "2 successful, 1 failing, 1 pending" for a list of statuses. */
export function statusCounts(statuses: Pick<CommitStatus, "state">[]): string {
  const counts = new Map<CommitStatusState, number>();
  for (const status of statuses) counts.set(status.state, (counts.get(status.state) ?? 0) + 1);
  const order: CommitStatusState[] = ["failure", "error", "cancelled", "running", "pending", "success"];
  return order.filter((state) => counts.get(state)).map((state) => `${counts.get(state)} ${STATE_LABELS[state].toLowerCase()}`).join(", ");
}

/** A link to a status's details: only http(s) addresses (the server allows nothing else either). */
function DetailsLink({ url }: { url: string | null }) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="shrink-0 text-xs text-accent hover:underline" title={url}>
      Details
    </a>
  );
}

/**
 * The statuses of a commit, one row each: state, context, description, who reported it and when, a link to the details.
 * `required` marks the contexts branch protection requires; required contexts that have not reported get a row of their own.
 */
export function ChecksList({ statuses, required = [], compact = false }: { statuses: CommitStatus[]; required?: string[]; compact?: boolean }) {
  const reported = new Set(statuses.map((status) => status.context));
  const missing = required.filter((context) => !reported.has(context));
  return (
    <ul className="divide-y divide-line" aria-label="Checks">
      {statuses.map((status) => (
        <li key={status.id} className={cn("flex items-start gap-2", compact ? "px-1.5 py-1.5" : "px-2 py-2")}>
          <span className="mt-0.5" title={STATE_LABELS[status.state]}>
            <StatusIcon state={status.state} />
          </span>
          <div className="min-w-0 flex-1 text-sm">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-medium break-all">
                <SafeText text={status.context} />
              </span>
              {required.includes(status.context) && <Badge tone="accent">Required</Badge>}
              {status.description && (
                <span className="text-xs break-words text-fg2">
                  <SafeText text={status.description} />
                </span>
              )}
            </div>
            {!compact && (
              <p className="mt-0.5 text-xs text-muted">
                {STATE_LABELS[status.state]}
                {status.creator && (
                  <>
                    {" "}
                    · reported by{" "}
                    <Link to={`/${status.creator.handle}`} className="hover:underline">
                      {status.creator.handle}
                    </Link>
                  </>
                )}{" "}
                · <RelativeTime at={status.createdAt} />
              </p>
            )}
          </div>
          <DetailsLink url={status.targetUrl} />
        </li>
      ))}
      {missing.map((context) => (
        <li key={`missing:${context}`} className={cn("flex items-start gap-2", compact ? "px-1.5 py-1.5" : "px-2 py-2")}>
          <span className="mt-0.5" title="Expected">
            <StatusIcon state="pending" />
          </span>
          <div className="min-w-0 flex-1 text-sm">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="font-medium break-all">
                <SafeText text={context} />
              </span>
              <Badge tone="accent">Required</Badge>
            </div>
            <p className="mt-0.5 text-xs text-muted">Expected — waiting for the status to be reported</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * The combined statuses of a list of commits (GET …/statuses?shas=, 100 at a time), by SHA. Keeps showing what it had
 * while a longer list loads.
 */
export function useCombinedStatuses(apiBase: string, shas: string[]): Map<string, CombinedStatus> {
  const unique = useMemo(() => [...new Set(shas)], [shas.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  const q = useQuery({
    queryKey: ["statuses", apiBase, unique.join(",")],
    queryFn: async () => {
      const chunks: string[][] = [];
      for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
      const pages = await Promise.all(chunks.map((chunk) => api.get<CombinedStatus[]>(`${apiBase}/statuses`, { query: { shas: chunk.join(",") }, noAuthRedirect: true })));
      return pages.flat();
    },
    enabled: unique.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  return useMemo(() => new Map((q.data ?? []).map((status) => [status.sha, status])), [q.data]);
}

/** A commit's combined state as a small icon; clicking it lists the checks. Nothing when nothing reported. */
export function CommitStatusIcon({ status, className }: { status: CombinedStatus | undefined; className?: string }) {
  if (!status || status.state === "none") return null;
  const label = `${SUMMARY[status.state]}: ${statusCounts(status.statuses)}`;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded hover:bg-hover", className)} aria-label={label} title={label}>
          <StatusIcon state={status.state} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={4} className="z-50 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-panel p-2 shadow-pop">
          <p className="px-1.5 pb-1 text-xs font-semibold">{SUMMARY[status.state]}</p>
          <p className="px-1.5 pb-1.5 text-xs text-muted">{statusCounts(status.statuses)}</p>
          <div className="max-h-80 overflow-y-auto border-t border-line">
            <ChecksList statuses={status.statuses} compact />
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function useCombinedStatus(apiBase: string, sha: string) {
  return useQuery({
    queryKey: ["commit-status", apiBase, sha],
    queryFn: () => api.get<CombinedStatus>(`${apiBase}/commits/${sha}/status`, { noAuthRedirect: true }),
    // Checks that are still running report again soon.
    refetchInterval: (query) => (query.state.data?.state === "pending" ? 10_000 : false),
    staleTime: 10_000,
  });
}

/** The Checks section of the commit page; nothing when no tool reported on the commit. */
export function CommitChecks({ sha }: { sha: string }) {
  const { apiBase } = useRepo();
  const q = useCombinedStatus(apiBase, sha);
  const status = q.data;
  if (!status || status.totalCount === 0) return null;
  return (
    <section className="rounded-xl border border-line bg-panel" aria-label="Commit checks">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <StatusIcon state={status.state} />
        <h2 className="text-sm font-semibold">Checks</h2>
        <span className="text-xs text-muted">
          {SUMMARY[status.state]} — {statusCounts(status.statuses)}
        </span>
      </div>
      <div className="px-2">
        <ChecksList statuses={status.statuses} />
      </div>
    </section>
  );
}

/**
 * The checks of a merge or pull request's head commit, with the contexts the target branch requires. When the combined
 * state changes, the change is fetched again, since its merge blockers depend on it.
 */
export function ChangeChecks({ c }: { c: ChangeRequest }) {
  const { apiBase } = useRepo();
  const qc = useQueryClient();
  const q = useCombinedStatus(apiBase, c.headSha);
  const required = c.protection?.requiredStatusChecks ?? [];
  const status = q.data;
  const state = status?.state;
  const previous = useRef(state);
  useEffect(() => {
    if (previous.current !== undefined && state !== undefined && previous.current !== state) qc.invalidateQueries({ queryKey: ["change", apiBase, String(c.number)] });
    previous.current = state;
  }, [state, apiBase, c.number, qc]);
  if (!status || (status.totalCount === 0 && !required.length)) return null;
  const reported = new Set(status.statuses.map((s) => s.context));
  const missing = required.filter((context) => !reported.has(context));
  const failingRequired = status.statuses.filter((s) => required.includes(s.context) && s.state !== "success");
  // Required checks that have not reported keep a change from merging even when everything else passed.
  const shown: CombinedStatusState = status.state === "failure" ? "failure" : missing.length || status.state === "pending" ? "pending" : status.state === "none" ? "pending" : "success";
  const title = shown === "pending" && status.state !== "pending" ? "Required checks haven't reported yet" : SUMMARY[shown];
  const counts = [statusCounts(status.statuses), missing.length ? `${missing.length} expected` : ""].filter(Boolean).join(", ");
  return (
    <div className="rounded-xl border border-line bg-panel" aria-label="Checks">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <StatusIcon state={shown} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{title}</p>
          <p className="text-xs text-muted">
            {counts}
            {required.length > 0 && <> · {pluralize(required.length, "required check")}{failingRequired.length + missing.length === 0 ? " passed" : ""}</>} · on <ShaLink sha={c.headSha} />
          </p>
        </div>
      </div>
      <div className="px-2">
        <ChecksList statuses={status.statuses} required={required} />
      </div>
    </div>
  );
}
