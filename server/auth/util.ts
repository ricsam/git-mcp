import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { EMAIL_PATTERN, handleProblem, normalizeEmail } from "../../shared/names";
import type { TokenScope } from "../../shared/types";
import { type AppC, type UserActor, actor, clientIp, fail, requireAdmin, requireUser } from "../http";
import { looksLikeUuid } from "../groups-core";
import { sha256Hex } from "./core";

// ---------------------------------------------------------------------------------------------------------------
// Request bodies

/** Auth bodies are tiny; refuse anything larger before parsing (the endpoints are reachable anonymously). */
export const MAX_JSON_BYTES = 64 * 1024;

export interface ReadJsonOptions {
  maxBytes?: number;
  /** Validate this instead when the request has no body at all (for routes whose body is optional). */
  emptyAs?: unknown;
}

/** Reads and validates a small JSON body. 413 for oversized bodies, 400 `invalid_request` for bad JSON or shape. */
export async function readJson<S extends z.ZodType>(c: AppC, schema: S, options: ReadJsonOptions = {}): Promise<z.infer<S>> {
  const maxBytes = options.maxBytes ?? MAX_JSON_BYTES;
  const declared = Number(c.req.header("Content-Length") ?? 0);
  if (declared > maxBytes) throw fail.tooLarge("Request body too large");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stream = c.req.raw.body;
  if (stream) {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw fail.tooLarge("Request body too large");
      }
      chunks.push(value);
    }
  }
  let raw: unknown;
  if (size === 0 && "emptyAs" in options) raw = options.emptyAs;
  else {
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw fail.invalid("Expected a JSON body");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw fail.invalid(z.prettifyError(parsed.error), parsed.error.issues);
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------------------------
// Field schemas shared by the routes

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
export const hasNoControlChars = (value: string) => !CONTROL_CHARS.test(value);

/** A display name: trimmed, 1–100 characters, no control characters. */
export const nameField = z.string().trim().min(1, "Name is required").max(100, "Name is too long (100 characters at most)").refine(hasNoControlChars, "Name cannot contain control characters");

export const emailField = z
  .string()
  .trim()
  .max(254, "Email is too long")
  .transform(normalizeEmail)
  .refine((email) => EMAIL_PATTERN.test(email), "Enter a valid email address");

/** Why a user handle or group slug cannot be used, or null. Beyond the shared rules it may not look like an ID. */
export function namespaceNameProblem(value: string): string | null {
  return handleProblem(value) ?? (looksLikeUuid(value) ? "A name cannot look like an ID" : null);
}

/**
 * A user handle or group slug: trimmed and lowercased (namespaces are case-insensitive), then checked with the shared
 * rules (shared/names.ts) and against looking like an ID, so that /api/groups/:idOrSlug stays unambiguous.
 */
export const namespaceField = z
  .string()
  .trim()
  .max(100, "Name is too long")
  .transform((value) => value.toLowerCase())
  .superRefine((value, ctx) => {
    const problem = namespaceNameProblem(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

export const MIN_PASSWORD_LENGTH = 10;
/** Not trimmed: spaces are legitimate password characters. */
export const passwordField = z.string().min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`).max(1024, "Password is too long (1024 characters at most)");

export const scopeField = z.enum(["read", "write", "admin"]);

/** The scopes a credential gets: read is always included (a token that cannot read cannot use the API). */
export function normalizeScopes(scopes: TokenScope[]): TokenScope[] {
  const set = new Set<TokenScope>(scopes);
  set.add("read");
  return (["read", "write", "admin"] as const).filter((scope) => set.has(scope));
}

/** Whether the database refused a write because of a UNIQUE constraint. */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

// ---------------------------------------------------------------------------------------------------------------
// Passwords (Argon2id through Bun.password)

/**
 * OWASP's Argon2id baseline (19 MiB, 2 iterations, 1 lane) rather than Bun's 64 MiB default: several logins can hash
 * in parallel and the container's memory limit is modest. Existing hashes keep verifying whatever their parameters.
 */
const PASSWORD_HASH_OPTIONS = { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 } as const;

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, PASSWORD_HASH_OPTIONS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false; // malformed stored hash
  }
}

let dummyHash: Promise<string> | undefined;
/** Verifying against this keeps the response time of unknown accounts close to that of known ones. */
export function verifyAgainstDummy(password: string): Promise<boolean> {
  dummyHash ??= hashPassword(crypto.randomUUID());
  return dummyHash.then((hash) => verifyPassword(password, hash));
}

/** Constant-time string comparison that does not leak the length (both sides are hashed first). */
export function secretsEqual(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(sha256Hex(a)), Buffer.from(sha256Hex(b)));
}

// ---------------------------------------------------------------------------------------------------------------
// Actors

/** The signed-in user, authenticated by the browser session cookie (not by a token). */
export function requireSession(c: AppC): UserActor {
  const current = actor(c);
  if (current.kind !== "user") throw fail.unauthorized();
  if (current.via !== "session") throw fail.forbidden("This action needs a signed-in browser session; API tokens cannot do it");
  return current;
}

/** An administrator for a route that changes something: admin powers plus the `write` scope for tokens. */
export function requireAdminWrite(c: AppC): UserActor {
  const current = requireAdmin(c);
  requireUser(c, "write");
  return current;
}

/**
 * Whether the caller may use administrator powers outside /api/admin (managing any group): an administrator, and for
 * tokens one that carries the `admin` scope (a plain write token of an administrator is just a user).
 */
export function hasAdminPowers(current: UserActor): boolean {
  return current.user.role === "admin" && current.scopes.includes("admin");
}

/** Key for per-client rate limits; the first X-Forwarded-For address only when TRUST_PROXY is set (see clientIp). */
export function ipKey(c: AppC): string {
  return clientIp(c) ?? "unknown";
}

export const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

// ---------------------------------------------------------------------------------------------------------------
// Logging

/** Warns about an operational problem without ever including request data, secrets or provider response bodies. */
export function logWarn(message: string, error?: unknown) {
  if (process.env.NODE_ENV === "test") return;
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : error === undefined ? "" : String(error);
  console.warn(`[auth] ${message}${detail ? ` (${detail.slice(0, 300)})` : ""}`);
}
