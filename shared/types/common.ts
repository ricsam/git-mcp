/** Error envelope of every non-2xx JSON response. */
export type ErrorCode =
  | "unauthorized" // 401: no valid session or token
  | "forbidden" // 403: authenticated (or the resource is visible), but not allowed; also a token lacking a scope
  | "not_found" // 404: missing, or not visible to the caller (existence of private resources is never leaked)
  | "conflict" // 409: name taken, stale expectedHeadSha, last group admin, merge conflict, …
  | "invalid_request" // 400: validation failure
  | "payload_too_large" // 413
  | "rate_limited" // 429
  | "setup_required" // 503: no administrator yet; open /setup
  | "precondition_failed" // 412: a precondition such as a branch protection rule or mergeability is not met
  | "internal"; // 500

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/** Cursor pagination: pass nextCursor back as ?cursor= to continue; null when there is nothing more. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** ISO 8601 timestamp in UTC, e.g. 2026-01-31T12:00:00.000Z */
export type Timestamp = string;
