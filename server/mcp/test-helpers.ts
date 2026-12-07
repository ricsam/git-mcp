/** Test helpers for the OAuth flow (used by oauth.test.ts and mcp.test.ts). */
import { createHash, randomBytes } from "node:crypto";
import { type TestApp, type TestUser, TEST_BASE_URL } from "../test-utils";

export const REDIRECT = "http://127.0.0.1:8123/callback";

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export async function registerClient(t: TestApp, body: Record<string, unknown> = {}) {
  const res = await t.request("/oauth/register", {
    method: "POST",
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], ...body }),
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { client_id: string; redirect_uris: string[]; client_name: string };
}

export function authorizeUrl(params: Record<string, string | undefined>) {
  const url = new URL("/oauth/authorize", TEST_BASE_URL);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.pathname + url.search;
}

export interface Authorized {
  clientId: string;
  code: string;
  verifier: string;
  redirectUri: string;
  requestId: string;
  redirectTo: string;
}

/** Runs register-less authorize → consent → approve for a signed-in user and returns the authorization code. */
export async function authorize(
  t: TestApp,
  user: TestUser,
  options: { clientId: string; redirectUri?: string; scope?: string; state?: string; scopes?: string[]; resource?: string | null } ,
): Promise<Authorized> {
  const { verifier, challenge } = pkce();
  const redirectUri = options.redirectUri ?? REDIRECT;
  const res = await t.request(
    authorizeUrl({
      response_type: "code",
      client_id: options.clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: options.scope,
      state: options.state ?? "xyz",
      resource: options.resource === null ? undefined : (options.resource ?? `${TEST_BASE_URL}/mcp`),
    }),
    { headers: user.sessionHeaders() },
  );
  if (res.status !== 302) throw new Error(`authorize failed: ${res.status} ${await res.text()}`);
  const location = new URL(res.headers.get("Location")!);
  const requestId = location.searchParams.get("request");
  if (location.pathname !== "/oauth/consent" || !requestId) throw new Error(`unexpected redirect ${location.href}`);
  const decision = await t.request("/oauth/authorize/decision", {
    method: "POST",
    headers: user.sessionHeaders(),
    body: JSON.stringify({ requestId, approve: true, scopes: options.scopes }),
  });
  if (decision.status !== 200) throw new Error(`decision failed: ${decision.status} ${await decision.text()}`);
  const { redirectTo } = (await decision.json()) as { redirectTo: string };
  const code = new URL(redirectTo).searchParams.get("code");
  if (!code) throw new Error(`no code in ${redirectTo}`);
  return { clientId: options.clientId, code, verifier, redirectUri, requestId, redirectTo };
}

export function tokenRequest(t: TestApp, form: Record<string, string | undefined>) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(form)) if (value !== undefined) body.set(key, value);
  return t.request("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

export async function exchange(t: TestApp, auth: Authorized, overrides: Record<string, string | undefined> = {}) {
  return tokenRequest(t, {
    grant_type: "authorization_code",
    client_id: auth.clientId,
    code: auth.code,
    redirect_uri: auth.redirectUri,
    code_verifier: auth.verifier,
    ...overrides,
  });
}

/** Register, authorize and exchange: a user's complete OAuth sign-in as an MCP client does it. */
export async function signInClient(t: TestApp, user: TestUser, options: { scope?: string; scopes?: string[]; name?: string } = {}) {
  const client = await registerClient(t, options.name ? { client_name: options.name } : {});
  const auth = await authorize(t, user, { clientId: client.client_id, scope: options.scope, scopes: options.scopes });
  const res = await exchange(t, auth);
  if (res.status !== 200) throw new Error(`token failed: ${res.status} ${await res.text()}`);
  const tokens = (await res.json()) as Tokens;
  return { client, tokens };
}

// ---------------------------------------------------------------------------------------------------------------
// MCP client for tests

export type Protocol = "2025-03-26" | "2025-06-18" | "2026-07-28";

/** One JSON-RPC request to /mcp, spoken in the given protocol revision. */
export function mcpRpc(t: TestApp, bearer: string | undefined, method: string, params: Record<string, unknown> = {}, protocol: Protocol = "2025-06-18", extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": protocol, ...extraHeaders };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (protocol === "2026-07-28") {
    headers["Mcp-Method"] = method;
    if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
  }
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: protocol === "2026-07-28" ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": protocol, "io.modelcontextprotocol/clientCapabilities": {} } } : params,
  };
  return t.request("/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}

export interface ToolResult {
  isError?: boolean;
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  structuredContent?: Record<string, any>;
}

/** A tiny MCP client bound to one bearer token: calls tools and returns their results. */
export function mcpClient(t: TestApp, who: { token: string } | string, protocol: Protocol = "2025-06-18") {
  const token = typeof who === "string" ? who : who.token;
  const client = {
    /** The raw tools/call result (throws on JSON-RPC level errors). */
    async call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
      const res = await mcpRpc(t, token, "tools/call", { name, arguments: args }, protocol);
      if (res.status !== 200) throw new Error(`tools/call ${name} -> HTTP ${res.status}: ${await res.text()}`);
      const body = (await res.json()) as { result?: ToolResult; error?: unknown };
      if (body.error) throw new Error(`tools/call ${name} -> JSON-RPC error ${JSON.stringify(body.error)}`);
      return body.result!;
    },
    /** The text of a successful call (its first content block). */
    async text(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const result = await client.call(name, args);
      const first = result.content[0];
      if (result.isError || first?.type !== "text") throw new Error(`tool ${name} failed: ${JSON.stringify(result.content)}`);
      return first.text;
    },
    /** The structured content of a successful call. */
    async data<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await client.call(name, args);
      if (result.isError) throw new Error(`tool ${name} failed: ${JSON.stringify(result.content)}`);
      return result.structuredContent as T;
    },
    /** The error text of a call that must fail (as a tool error or a protocol error). */
    async fails(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const res = await mcpRpc(t, token, "tools/call", { name, arguments: args }, protocol);
      const body = (await res.json()) as { result?: ToolResult; error?: { message?: string } };
      if (body.error) return `protocol error: ${body.error.message ?? JSON.stringify(body.error)}`;
      const first = body.result!.content[0];
      if (!body.result!.isError || first?.type !== "text") throw new Error(`tool ${name} was expected to fail but returned ${JSON.stringify(body.result)}`);
      return first.text;
    },
  };
  return client;
}
