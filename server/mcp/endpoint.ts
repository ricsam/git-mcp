/**
 * POST /mcp: the stateless Streamable HTTP MCP endpoint. Every request builds a fresh MCP server whose tools call the
 * REST API with the caller's own bearer token (see rest.ts), so there is no session state and no second permission model.
 */
import { type AuthInfo, McpServer, WebStandardStreamableHTTPServerTransport, createMcpHandler, isLegacyRequest } from "@modelcontextprotocol/server";
import { bodyLimit } from "hono/body-limit";
import { PRODUCT_NAME } from "../../shared/brand";
import { type App, type AppContext, actor } from "../http";
import { oauthUrls } from "./oauth";
import { urlsFor } from "./render";
import { createRestClient } from "./rest";
import { instructionsFor, registerTools } from "./tools";

/** 10 MiB of base64 content plus the JSON-RPC envelope. */
export const MAX_MCP_BODY = 16 * 1024 * 1024;

/** Who is calling: the bearer token the tools pass on to the REST API, and what it may do. */
interface Caller {
  authorization: string;
  scopes: string[];
  remoteAddress?: string;
  forwardedFor: string | null;
}

export function registerMcpEndpoint(app: App, ctx: AppContext) {
  const urls = oauthUrls(ctx.config.baseUrl);
  const challenge = (extra = "") => `Bearer realm="${PRODUCT_NAME}", resource_metadata="${urls.resourceMetadata}"${extra}`;

  function buildServer(caller: Caller): McpServer {
    const server = new McpServer({ name: PRODUCT_NAME, version: ctx.config.version }, { instructions: instructionsFor(caller.scopes) });
    // mcpTool marks these in-process calls: OAuth tokens are accepted on them (and at /mcp) but nowhere else.
    const rest = createRestClient(app, { authorization: caller.authorization, env: { remoteAddress: caller.remoteAddress, mcpTool: true }, forwardedFor: caller.forwardedFor });
    registerTools(server, { rest, baseUrl: ctx.config.baseUrl, urls: urlsFor(ctx.config.baseUrl) }, caller.scopes);
    return server;
  }

  // The 2026-07-28 protocol revision is served by the SDK's handler. The caller travels in authInfo (pass-through: the
  // SDK never derives it from headers), so one handler serves every request and each gets its own server instance.
  const warn = console.warn;
  console.warn = () => {}; // createMcpHandler warns that responseMode "json" drops notifications; none are ever sent here.
  const modern = (() => {
    try {
      return createMcpHandler(
        (request) => {
          const extra = request.authInfo?.extra as { authorization: string; remoteAddress?: string; forwardedFor: string | null } | undefined;
          if (!request.authInfo || !extra) throw new Error("MCP request without caller");
          return buildServer({ authorization: extra.authorization, scopes: request.authInfo.scopes, remoteAddress: extra.remoteAddress, forwardedFor: extra.forwardedFor });
        },
        { legacy: "reject", responseMode: "json", maxRequestBodySize: MAX_MCP_BODY },
      );
    } finally {
      console.warn = warn;
    }
  })();

  app.use(
    "/mcp",
    bodyLimit({ maxSize: MAX_MCP_BODY, onError: (c) => c.json({ error: { code: "payload_too_large", message: "The request is larger than 16 MiB" } }, 413) }),
  );

  app.all("/mcp", async (c) => {
    c.header("Cache-Control", "no-store");
    const current = actor(c);
    // Only a bearer token authenticates /mcp: a session cookie alone never does (no ambient authority).
    if (current.kind !== "user" || current.via !== "token") {
      c.header("WWW-Authenticate", challenge(`, scope="read write"`));
      return c.json({ error: { code: "unauthorized", message: "Send a bearer token: a personal API token, or sign in with OAuth (see /.well-known/oauth-protected-resource)" } }, 401);
    }
    if (!current.scopes.includes("read")) {
      c.header("WWW-Authenticate", challenge(`, error="insufficient_scope", scope="read"`));
      return c.json({ error: { code: "forbidden", message: "This token lacks the read scope" } }, 403);
    }
    if (c.req.method !== "POST") {
      c.header("Allow", "POST");
      return c.json({ error: { code: "invalid_request", message: "This MCP endpoint is stateless: use POST" } }, 405);
    }

    const caller: Caller = {
      authorization: c.req.header("Authorization")!,
      scopes: current.scopes,
      remoteAddress: c.env?.remoteAddress,
      forwardedFor: ctx.config.trustProxy ? (c.req.header("X-Forwarded-For") ?? null) : null,
    };

    // Plain JSON clients often omit text/event-stream from Accept; the SDK's transports insist on both.
    let request = c.req.raw;
    if (!/text\/event-stream/i.test(request.headers.get("Accept") ?? "")) {
      const headers = new Headers(request.headers);
      headers.set("Accept", "application/json, text/event-stream");
      request = new Request(request, { headers });
    }

    let response: Response;
    // The SDK's own legacy fallback answers with SSE: compose its official transport so both eras get finite JSON responses.
    if (await isLegacyRequest(request, undefined, { maxRequestBodySize: MAX_MCP_BODY })) {
      const server = buildServer(caller);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MAX_MCP_BODY });
      try {
        await server.connect(transport);
        response = await transport.handleRequest(request);
      } finally {
        await server.close();
      }
    } else {
      const authInfo: AuthInfo = {
        token: caller.authorization.replace(/^Bearer\s+/i, ""),
        clientId: current.oauthClientId ?? "personal",
        scopes: caller.scopes,
        extra: { authorization: caller.authorization, remoteAddress: caller.remoteAddress, forwardedFor: caller.forwardedFor },
      };
      response = await modern.fetch(request, { authInfo });
    }
    const out = new Response(response.body, response);
    out.headers.set("Cache-Control", "no-store");
    out.headers.set("X-Content-Type-Options", "nosniff");
    return out;
  });
}
