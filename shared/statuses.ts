/**
 * Commit statuses (results that CI/CD tools report on commits): states, limits, validation and the combined state, shared
 * by the server, the web app and the MCP tools. The DTOs are in shared/types/statuses.ts.
 */
import type { CombinedStatusState, CommitStatusState } from "./types/statuses";

export const COMMIT_STATUS_STATES = ["pending", "running", "success", "failure", "error", "cancelled"] as const satisfies readonly CommitStatusState[];

/** States that make a commit's combined state failure. */
export const FAILED_STATUS_STATES: readonly CommitStatusState[] = ["failure", "error", "cancelled"];
/** States of checks that have not finished: they make the combined state pending. */
export const PENDING_STATUS_STATES: readonly CommitStatusState[] = ["pending", "running"];

export const MAX_STATUS_CONTEXT_LENGTH = 100;
export const MAX_STATUS_DESCRIPTION_LENGTH = 300;
export const MAX_STATUS_TARGET_URL_LENGTH = 2000;
/** Statuses one commit can collect in a repository, its history included. */
export const MAX_STATUSES_PER_COMMIT = 1000;
/** Distinct contexts that can report on one commit in a repository. */
export const MAX_CONTEXTS_PER_COMMIT = 100;
/** Contexts one branch protection rule can require. */
export const MAX_REQUIRED_STATUS_CHECKS = 20;

/**
 * Characters that have no place in a one-line label: control characters (C0, DEL, C1), line and paragraph separators,
 * bidirectional controls and invisible characters (they would let one context look like another).
 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b\u200e\u200f\u061c\u2060\ufeff]/;

function lineProblem(what: string, value: unknown, max: number, required: boolean): string | null {
  if (typeof value !== "string") return `${what} must be a string`;
  if (required && value.length === 0) return `${what} cannot be empty`;
  if (value.length > max) return `${what} cannot be longer than ${max} characters`;
  if (/[\r\n\u2028\u2029]/.test(value)) return `${what} must be a single line`;
  if (UNPRINTABLE.test(value)) return `${what} cannot contain control characters or invisible formatting characters`;
  return null;
}

/** Why a context (already trimmed) is not acceptable: 1–100 printable characters on one line. Null when it is fine. */
export function statusContextProblem(context: string): string | null {
  return lineProblem("The context", context, MAX_STATUS_CONTEXT_LENGTH, true);
}

/** Why a description (already trimmed) is not acceptable: at most 300 printable characters on one line. */
export function statusDescriptionProblem(description: string): string | null {
  return lineProblem("The description", description, MAX_STATUS_DESCRIPTION_LENGTH, false);
}

/** Why a target URL is not acceptable: an absolute http or https URL of at most 2000 characters, without credentials. */
export function statusTargetUrlProblem(url: string): string | null {
  if (typeof url !== "string") return "The target URL must be a string";
  if (url.length > MAX_STATUS_TARGET_URL_LENGTH) return `The target URL cannot be longer than ${MAX_STATUS_TARGET_URL_LENGTH} characters`;
  if (/\s/.test(url) || UNPRINTABLE.test(url)) return "The target URL cannot contain spaces or control characters";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "The target URL must be an absolute http or https URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "The target URL must be an http or https URL";
  if (!parsed.hostname) return "The target URL must name a host";
  if (parsed.username || parsed.password) return "The target URL cannot contain a user name or password";
  return null;
}

/**
 * The combined state of a commit's current statuses: failure when any failed, errored or was cancelled; else pending
 * when any is pending or running; else success when there is at least one; none when there is none.
 */
export function combineStatusStates(states: Iterable<CommitStatusState>): CombinedStatusState {
  let any = false;
  let pending = false;
  for (const state of states) {
    any = true;
    if (FAILED_STATUS_STATES.includes(state)) return "failure";
    if (PENDING_STATUS_STATES.includes(state)) pending = true;
  }
  return pending ? "pending" : any ? "success" : "none";
}
