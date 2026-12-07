/** Request parsing helpers shared by the repos routes: JSON bodies, query parameters, field schemas. */
import { z } from "zod";
import { type AppC, fail } from "../http";

/** Bodies of the repos routes are tiny; anything larger is refused before it is parsed. */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Reads and validates a small JSON body: 413 when it is larger than MAX_BODY_BYTES (counted while reading, whatever
 * the headers say), 400 for bad JSON or a wrong shape. `emptyAs` is validated instead when the request has no body.
 */
export async function readBody<S extends z.ZodType>(c: AppC, schema: S, options: { emptyAs?: unknown } = {}): Promise<z.infer<S>> {
  const declared = Number(c.req.header("Content-Length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw fail.tooLarge("Request body too large");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stream = c.req.raw.body;
  if (stream) {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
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

/** Query parameters with empty values dropped (`?q=&sort=` means "not given"), validated against the schema. */
export function readQuery<S extends z.ZodType>(c: AppC, schema: S): z.infer<S> {
  const raw: Record<string, string> = {};
  for (const [key, value] of Object.entries(c.req.query())) if (value !== "") raw[key] = value;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw fail.invalid(z.prettifyError(parsed.error), parsed.error.issues);
  return parsed.data;
}

/** A page size: an integer clamped to 1..100, 30 when missing. */
export const limitParam = z
  .string()
  .regex(/^\d{1,9}$/, "Expected a positive integer")
  .optional()
  .transform((value) => (value === undefined ? 30 : Math.min(100, Math.max(1, Number(value)))));

/** Control characters except tab and line breaks, plus the Unicode line and paragraph separators. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/;

/** A description: line breaks are kept (as \n), the whole is trimmed, at most 1000 characters, no other control characters. */
export const descriptionField = z
  .string()
  .max(4000, "Description is too long")
  .transform((value) => value.replace(/\r\n?/g, "\n").trim())
  .refine((value) => value.length <= 1000, "Description cannot be longer than 1000 characters")
  .refine((value) => !CONTROL_CHARACTERS.test(value), "Description cannot contain control characters");

export const visibilityField = z.enum(["private", "internal", "public"]);
export const roleField = z.enum(["read", "write", "maintain", "admin"]);
export const mergeMethodField = z.enum(["merge", "squash", "fast_forward", "rebase"]);

/** Whether a database error is a UNIQUE constraint violation. */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
