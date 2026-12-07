/** Validation shared by the server, web UI and MCP tools. */

// ---------------------------------------------------------------------------------------------------------------
// Namespaces: user handles and group slugs share one namespace (a group cannot take a user's handle and vice
// versa), because both appear as the first URL segment: https://host/<namespace>/<repo>.

/**
 * 2–39 characters: lowercase letters and digits, with single dots, dashes or underscores between them
 * (no leading, trailing or doubled separators). Examples: "alice", "design-team", "j.doe".
 */
export const NAMESPACE_PATTERN = /^[a-z0-9](?:[a-z0-9]|[._-](?=[a-z0-9])){1,38}$/;

/** First URL segments used by the app itself (web routes, API, git and well-known paths) and other confusing names. */
export const RESERVED_NAMESPACES = new Set([
  "about", "admin", "api", "assets", "connect", "dashboard", "docs", "downloads", "explore", "favicon.ico", "git",
  "groups", "healthz", "help", "index.html", "internal", "invitations", "login", "logout", "mcp", "me", "new",
  "notifications", "oauth", "org", "orgs", "private", "public", "raw", "readyz", "repos", "robots.txt", "root",
  "search", "security", "settings", "setup", "signin", "signout", "signup", "sitemap.xml", "ssh", "static", "status",
  "support", "system", "user", "users", "www",
]);

export function namespaceProblem(path: string): string | null {
  if (!NAMESPACE_PATTERN.test(path))
    return "Use 2–39 lowercase letters and digits, optionally separated by single dots, dashes or underscores";
  if (RESERVED_NAMESPACES.has(path)) return `"${path}" is reserved`;
  return null;
}

/** User handles are namespaces. */
export const handleProblem = namespaceProblem;
/** Group slugs are namespaces. */
export const slugProblem = namespaceProblem;

/** A namespace path derived from an email address or display name, e.g. "Jane Doe" -> "jane-doe". May need a suffix. */
export function namespaceFrom(value: string, fallback = "user"): string {
  const local = value.includes("@") ? value.split("@")[0]! : value;
  let base = local
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[._-]{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 39)
    .replace(/[._-]+$/g, "");
  if (base.length < 2) base = `${fallback}-${base || "x"}`.slice(0, 39);
  if (RESERVED_NAMESPACES.has(base)) base = `${base}-${fallback}`.slice(0, 39);
  return base;
}

/** A user handle derived from an email address or name. */
export const handleFrom = (value: string) => namespaceFrom(value, "user");
/** A group slug derived from a display name. */
export const slugify = (value: string) => namespaceFrom(value, "group");

// ---------------------------------------------------------------------------------------------------------------
// Repository names: the second URL segment. Case is preserved for display; uniqueness and lookups ignore case.

export const MAX_REPO_NAME_LENGTH = 100;
export const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

export function repoNameProblem(name: string): string | null {
  if (typeof name !== "string" || name.length === 0) return "Repository name cannot be empty";
  if (name.length > MAX_REPO_NAME_LENGTH) return `Repository name cannot be longer than ${MAX_REPO_NAME_LENGTH} characters`;
  if (!REPO_NAME_PATTERN.test(name)) return "Use letters, digits, dots, dashes and underscores";
  if (name.startsWith(".") || name.startsWith("-")) return "Repository name cannot start with a dot or a dash";
  if (/\.git$/i.test(name)) return 'Repository name cannot end with ".git"';
  if (name.endsWith(".")) return "Repository name cannot end with a dot";
  if (/\.\./.test(name)) return "Repository name cannot contain ..";
  return null;
}

/** The key repository names are unique by within a namespace. */
export function repoNameKey(name: string): string {
  return name.toLowerCase();
}

/** "My Project!" -> "My-Project" (a suggestion for the new-repository form). */
export function repoNameFrom(value: string): string {
  const base = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .replace(/\.git$/i, "")
    .slice(0, MAX_REPO_NAME_LENGTH);
  return base || "repository";
}

/** Strip a trailing ".git" from a repository URL segment (clone URLs may carry it). */
export function stripDotGit(segment: string): string {
  return segment.replace(/\.git$/i, "");
}

// ---------------------------------------------------------------------------------------------------------------
// People

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Display names: 1–100 characters after trimming, no control characters. */
export function displayNameProblem(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "Name cannot be empty";
  if (name.length > 100) return "Name cannot be longer than 100 characters";
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) return "Name cannot contain control characters";
  return null;
}
