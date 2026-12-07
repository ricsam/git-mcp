/** Git ref names and branch-protection patterns, shared by the server, web UI and MCP tools. */

export const HEADS = "refs/heads/";
export const TAGS = "refs/tags/";
/** Server-managed refs: the head of merge request N (same-repository source) and pull request N (fork source). */
export const MERGE_REQUEST_REFS = "refs/merge-requests/";
export const PULL_REQUEST_REFS = "refs/pull/";

export const MAX_REF_NAME_LENGTH = 250;

/**
 * Why a branch or tag name (without refs/heads/ or refs/tags/) is invalid, or null. Follows `git check-ref-format`
 * plus two stricter rules: no leading dash (so a name can never be mistaken for an option) and at most 250 characters.
 */
export function refNameProblem(name: string): string | null {
  if (typeof name !== "string" || name.length === 0) return "Name cannot be empty";
  if (name.length > MAX_REF_NAME_LENGTH) return `Name cannot be longer than ${MAX_REF_NAME_LENGTH} characters`;
  if (name.startsWith("-")) return "Name cannot start with a dash";
  if (name === "@" || name === "HEAD") return `"${name}" is not allowed`;
  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(name)) return "Name cannot contain spaces, control characters or any of ~ ^ : ? * [ \\";
  if (name.includes("..")) return "Name cannot contain ..";
  if (name.includes("@{")) return "Name cannot contain @{";
  if (name.includes("//")) return "Name cannot contain //";
  if (name.startsWith("/") || name.endsWith("/")) return "Name cannot start or end with /";
  if (name.endsWith(".")) return "Name cannot end with a dot";
  for (const part of name.split("/")) {
    if (part.startsWith(".")) return "No part of the name may start with a dot";
    if (part.endsWith(".lock")) return 'No part of the name may end with ".lock"';
  }
  if (name.startsWith("refs/")) return 'Name cannot start with "refs/"';
  return null;
}

export const isValidRefName = (name: string) => refNameProblem(name) === null;

/** Full hex object ID (SHA-1; SHA-256 repositories are not supported). */
export const SHA_PATTERN = /^[0-9a-f]{40}$/;
/** An abbreviated or full object ID as users type it. */
export const SHORT_SHA_PATTERN = /^[0-9a-f]{4,40}$/i;
export const ZERO_SHA = "0000000000000000000000000000000000000000";

export function branchRef(branch: string): string {
  return HEADS + branch;
}

export function tagRef(tag: string): string {
  return TAGS + tag;
}

/** "refs/heads/main" -> "main"; null for other refs. */
export function branchOf(ref: string): string | null {
  return ref.startsWith(HEADS) ? ref.slice(HEADS.length) : null;
}

/** "refs/tags/v1" -> "v1"; null for other refs. */
export function tagOf(ref: string): string | null {
  return ref.startsWith(TAGS) ? ref.slice(TAGS.length) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Branch-protection patterns: an exact branch name, or a glob where `*` matches within one path segment
// (no "/") and `**` matches across segments. Examples: "main", "release/*", "release/**", "*".

export function patternProblem(pattern: string): string | null {
  if (typeof pattern !== "string" || pattern.length === 0) return "Pattern cannot be empty";
  if (pattern.length > MAX_REF_NAME_LENGTH) return `Pattern cannot be longer than ${MAX_REF_NAME_LENGTH} characters`;
  // A pattern is a branch name in which * is allowed.
  return refNameProblem(pattern.replace(/\*+/g, "x")) ? "Use a branch name, optionally with * (one segment) or ** (any depth)" : null;
}

const compiled = new Map<string, RegExp>();

export function patternRegExp(pattern: string): RegExp {
  let regex = compiled.get(pattern);
  if (!regex) {
    let source = "";
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!;
      if (ch === "*") {
        if (pattern[i + 1] === "*") {
          source += ".*";
          i++;
        } else source += "[^/]*";
      } else source += ch.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
    regex = new RegExp(`^${source}$`);
    compiled.set(pattern, regex);
  }
  return regex;
}

export function matchesPattern(pattern: string, branch: string): boolean {
  return pattern === branch || patternRegExp(pattern).test(branch);
}

/** Patterns without wildcards outrank wildcard patterns; among equals the longer (more specific) pattern wins. */
export function patternSpecificity(pattern: string): number {
  return (pattern.includes("*") ? 0 : 100_000) + pattern.replace(/\*/g, "").length;
}
