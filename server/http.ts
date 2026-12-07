import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { AUTH_REALM } from "../shared/brand";
import type { ErrorCode, GroupRole, TokenScope } from "../shared/types";
import type { Config } from "./config";
import type { DB } from "./db";
import type { EventBus } from "./events";
import { isGitHttpPath } from "./git/paths";
import { GitError } from "./git/exec";
import type { RepoStore } from "./git/store";
import type { UserRow } from "./users-core";

export interface AppContext {
  config: Config;
  db: DB;
  /** Bare repositories on disk (server/git/store.ts). */
  repos: RepoStore;
  /** In-process events between modules (pushes, repository lifecycle); see server/events.ts. */
  events: EventBus;
}

export interface AnonymousActor {
  kind: "anonymous";
}

export interface UserActor {
  kind: "user";
  user: UserRow;
  via: "session" | "token";
  /** Session-authenticated requests carry every scope; token requests carry the token's scopes. */
  scopes: TokenScope[];
  sessionId: string | null;
  tokenId: string | null;
  /** Set when the token was issued to an OAuth (MCP) client. */
  oauthClientId: string | null;
  /** Lazily loaded group memberships (group id -> role); see groupRoles() in server/access.ts. */
  groupRoles?: Map<string, GroupRole>;
}

export type Actor = AnonymousActor | UserActor;

export type AppEnv = {
  Variables: { actor: Actor; ctx: AppContext };
  Bindings: {
    remoteAddress?: string;
    /**
     * Set only on the MCP tools' in-process calls to the REST API (server/mcp/rest.ts); never on network requests.
     * OAuth tokens issued to MCP clients are accepted at /mcp and on these calls only (see authenticate()).
     */
    mcpTool?: boolean;
  };
};

export type App = Hono<AppEnv>;
export type AppC = Context<AppEnv>;

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  invalid_request: 400,
  payload_too_large: 413,
  rate_limited: 429,
  setup_required: 503,
  precondition_failed: 412,
  internal: 500,
};

/** Throw from any handler; rendered as {error:{code,message,details}} with the matching status. */
export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export const fail = {
  unauthorized: (message = "Sign in or provide a valid API token") => new ApiError("unauthorized", message),
  forbidden: (message = "You do not have permission to do this") => new ApiError("forbidden", message),
  notFound: (message = "Not found") => new ApiError("not_found", message),
  conflict: (message: string, details?: unknown) => new ApiError("conflict", message, details),
  invalid: (message: string, details?: unknown) => new ApiError("invalid_request", message, details),
  tooLarge: (message = "Request too large") => new ApiError("payload_too_large", message),
  rateLimited: (message = "Too many requests; try again later") => new ApiError("rate_limited", message),
  precondition: (message: string, details?: unknown) => new ApiError("precondition_failed", message, details),
};

export function errorResponse(c: Context, error: unknown): Response {
  // A NUL byte in a git argument is user input that escaped validation: a bad request, not a server error.
  if (error instanceof GitError && error.reason === "invalid_argument") error = new ApiError("invalid_request", "Invalid character in input");
  if (error instanceof ApiError) {
    if (error.code === "unauthorized" && !c.res.headers.has("WWW-Authenticate")) c.header("WWW-Authenticate", `Bearer realm="${AUTH_REALM}"`);
    // git clients show a plain-text error body as `remote: …` and cannot read JSON.
    if (isGitHttpPath(c.req.path)) return c.text(`${error.message}\n`, error.status as never);
    return c.json({ error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } }, error.status as never);
  }
  if (error instanceof z.ZodError) {
    return c.json({ error: { code: "invalid_request", message: z.prettifyError(error), details: error.issues } }, 400);
  }
  if (error instanceof HTTPException) {
    const code: ErrorCode = error.status === 413 ? "payload_too_large" : error.status === 401 ? "unauthorized" : error.status === 403 ? "forbidden" : error.status === 404 ? "not_found" : error.status >= 500 ? "internal" : "invalid_request";
    return c.json({ error: { code, message: error.message || "Request failed" } }, error.status);
  }
  console.error("Unhandled error", error);
  return c.json({ error: { code: "internal", message: "Internal server error" } }, 500);
}

export function actor(c: AppC): Actor {
  return c.get("actor") ?? { kind: "anonymous" };
}

/** The signed-in user, requiring the given token scope (sessions have every scope). */
export function requireUser(c: AppC, scope: TokenScope = "read"): UserActor {
  const current = actor(c);
  if (current.kind !== "user") throw fail.unauthorized();
  if (!current.scopes.includes(scope)) throw fail.forbidden(`This token lacks the ${scope} scope`);
  return current;
}

/** An instance administrator; tokens additionally need the admin scope. */
export function requireAdmin(c: AppC): UserActor {
  const current = requireUser(c, "read");
  if (current.user.role !== "admin") throw fail.forbidden("Administrator access required");
  if (!current.scopes.includes("admin")) throw fail.forbidden("This token lacks the admin scope");
  return current;
}

/**
 * For mutations by possibly anonymous callers: requires the scope when the caller is a token-authenticated user.
 * (Anonymous callers are rejected later by the access checks.)
 */
export function requireScope(c: AppC, scope: TokenScope) {
  const current = actor(c);
  if (current.kind === "user" && !current.scopes.includes(scope)) throw fail.forbidden(`This token lacks the ${scope} scope`);
}

/** Parse and validate a JSON body. */
export async function jsonBody<S extends z.ZodType>(c: AppC, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw fail.invalid("Expected a JSON body");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw fail.invalid(z.prettifyError(parsed.error), parsed.error.issues);
  return parsed.data;
}

/** Parse and validate query parameters. */
export function queryParams<S extends z.ZodType>(c: AppC, schema: S): z.infer<S> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw fail.invalid(z.prettifyError(parsed.error), parsed.error.issues);
  return parsed.data;
}

/**
 * The client's IP address. Behind trusted proxies (TRUST_PROXY = number of proxy hops, true = 1), the address is
 * taken from X-Forwarded-For counting hops from the right, so addresses a client prepends itself are ignored.
 */
export function clientIp(c: AppC): string | null {
  const ctx = c.get("ctx");
  const hops = ctx?.config.trustedProxyHops ?? 0;
  if (hops > 0) {
    const entries = (c.req.header("X-Forwarded-For") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (entries.length) return entries[Math.max(0, entries.length - hops)]!;
  }
  return c.env?.remoteAddress ?? null;
}

export const uuid = z.uuid();
