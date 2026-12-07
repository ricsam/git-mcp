/**
 * The MCP tools' window on the REST API: every call goes through the real app with the caller's own Authorization
 * header, so access control, validation, quotas, audit and error semantics live in exactly one place. Cookies and
 * the original Origin are never forwarded.
 */
import type { ErrorCode } from "../../shared/types";
import type { App } from "../http";

/** A non-2xx answer of the REST API (the {error: {code, message, details}} envelope). */
export class RestError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | "unknown",
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface RestRequest {
  query?: Record<string, string | number | boolean | undefined | null>;
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
}

export interface RestClient {
  /** The raw response; throws RestError for non-2xx statuses. */
  request(method: string, path: string, options?: RestRequest): Promise<Response>;
  /** The JSON body of a successful response (undefined for 204). */
  json<T>(method: string, path: string, options?: RestRequest): Promise<T>;
}

export function queryString(query: RestRequest["query"]): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function createRestClient(app: App, caller: { authorization: string; env: { remoteAddress?: string; mcpTool?: boolean }; forwardedFor?: string | null }): RestClient {
  async function request(method: string, path: string, options: RestRequest = {}): Promise<Response> {
    const headers = new Headers(options.headers);
    // Only this exact bearer is forwarded; the MCP request's cookies, Origin and Host never are.
    headers.set("Authorization", caller.authorization);
    if (caller.forwardedFor) headers.set("X-Forwarded-For", caller.forwardedFor);
    let body = options.body;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers.set("Content-Type", "application/json");
    }
    const response = await app.request(path + queryString(options.query), { method, headers, body }, caller.env);
    if (response.ok) return response;
    let error: { code?: string; message?: string; details?: unknown } = {};
    try {
      error = ((await response.json()) as { error?: typeof error }).error ?? {};
    } catch {
      // Not a JSON error body: fall back to the status.
    }
    throw new RestError(response.status, (error.code as ErrorCode | undefined) ?? "unknown", error.message ?? `Request failed with status ${response.status}`, error.details);
  }
  return {
    request,
    async json<T>(method: string, path: string, options?: RestRequest) {
      const response = await request(method, path, options);
      return (response.status === 204 ? undefined : await response.json()) as T;
    },
  };
}
