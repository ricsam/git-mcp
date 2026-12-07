import { extname, resolve, sep } from "node:path";
import { countUsers } from "./users-core";
import { createApp, createContext, startBackgroundJobs } from "./app";
import { loadConfig } from "./config";
import { isGitHttpPath } from "./git/paths";

export { createApp, createContext } from "./app";

/** Headers for the web app's own HTML/JS/CSS. Raw file routes set their own stricter policy. */
export const securityHeaders: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
};

export function secureResponse(response: Response): Response {
  for (const [name, value] of Object.entries(securityHeaders)) if (!response.headers.has(name)) response.headers.set(name, value);
  return response;
}

const API_PREFIXES = ["/api/", "/oauth/", "/.well-known/"];
const API_PATHS = new Set(["/api", "/mcp", "/healthz", "/readyz"]);
/** Web app pages that live under an API prefix (the OAuth consent page under /oauth/). */
export const SPA_PATHS = new Set(["/oauth/consent"]);

/** Paths the Hono app answers: the API, OAuth, MCP, health checks and git smart HTTP. Everything else is the web app. */
export function isServerPath(pathname: string): boolean {
  if (SPA_PATHS.has(pathname)) return false;
  return API_PATHS.has(pathname) || API_PREFIXES.some((prefix) => pathname.startsWith(prefix)) || isGitHttpPath(pathname);
}

if (import.meta.main) {
  // Bun exits the process on an unhandled promise rejection or uncaught exception. One failed stream (a client that
  // disconnects mid-push, git exiting while a body is still being written) must never take every user down: log it
  // and keep serving. Code should still handle its own errors; this is the last line of defence.
  process.on("unhandledRejection", (reason) => console.error("Unhandled promise rejection (ignored):", reason));
  process.on("uncaughtException", (error) => console.error("Uncaught exception (ignored):", error));
  const config = loadConfig();
  const ctx = await createContext(config);
  const app = createApp(ctx);
  const stopJobs = await startBackgroundJobs(ctx);
  const dist = resolve("dist");

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    // Git pushes over HTTP can be large; the git module bounds them (instance setting maxPushBytes) and the API
    // routes have their own body limit (MAX_API_BODY_BYTES).
    maxRequestBodySize: 64 * 1024 * 1024 * 1024,
    // Long clones and pushes: git keeps the connection busy with keep-alive packets well within this.
    idleTimeout: 255,
    async fetch(request, srv) {
      const remoteAddress = srv.requestIP(request)?.address;
      let url = new URL(request.url);
      if (url.pathname === "/mcp/") {
        url = new URL(url);
        url.pathname = "/mcp";
        request = new Request(url, request);
      }
      if (isServerPath(url.pathname)) return secureResponse(await app.fetch(request, { remoteAddress }));
      if (!["GET", "HEAD"].includes(request.method)) return secureResponse(new Response("Not found", { status: 404 }));
      let path: string;
      try {
        path = resolve(dist, "." + decodeURIComponent(url.pathname));
      } catch {
        return secureResponse(new Response("Bad request", { status: 400 }));
      }
      if (!path.startsWith(dist + sep) && path !== dist) return secureResponse(new Response("Not found", { status: 404 }));
      const asset = Bun.file(path);
      // Assets are files with an extension under dist; every other path is a client-side route of the web app
      // (repository pages such as /owner/repo/blob/main/README.md included).
      const isAsset = url.pathname.startsWith("/assets/") || (extname(path) !== "" && path !== dist && (await asset.exists()));
      const file = isAsset ? asset : Bun.file(resolve(dist, "index.html"));
      if (!(await file.exists())) return secureResponse(new Response("Not found", { status: 404 }));
      const immutable = url.pathname.startsWith("/assets/");
      return secureResponse(
        new Response(request.method === "HEAD" ? null : file, {
          headers: {
            "Content-Type": file.type,
            "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
          },
        }),
      );
    },
  });

  console.log(`git-mcp ${config.version} listening on http://${server.hostname}:${server.port} (BASE_URL ${config.baseUrl})`);
  if (countUsers(ctx.db) === 0)
    console.log(`No administrator yet: open ${config.baseUrl}/setup to create the first account${config.setupToken ? " (the setup claim token is required)" : ""}.`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await stopJobs();
    server.stop();
    await ctx.events.drain();
    ctx.db.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
