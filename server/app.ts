import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { authenticate, originCheck } from "./auth/core";
import { authModule } from "./auth";
import { browseModule } from "./browse";
import { changesModule } from "./changes";
import { type Config, loadConfig } from "./config";
import { migrate, openDatabase, registerMigrations } from "./db";
import { EventBus } from "./events";
import { gitModule } from "./git";
import { RepoStore } from "./git/store";
import { type App, type AppContext, type AppEnv, errorResponse } from "./http";
import { mcpModule } from "./mcp";
import type { ServerModule } from "./module";
import { reposModule } from "./repos";
import { sshModule } from "./ssh";

export const modules: ServerModule[] = [authModule, reposModule, browseModule, changesModule, gitModule, sshModule, mcpModule];

/** git merge-tree --write-tree (merging without a working tree) needs git 2.38; --merge-base needs 2.40. */
export const MIN_GIT_VERSION: [number, number] = [2, 40];

/** Opens (and migrates) the database and prepares the repository store for a configuration. */
export async function createContext(config: Config = loadConfig()): Promise<AppContext> {
  for (const module of modules) if (module.migrations) registerMigrations(module.migrations);
  mkdirSync(config.reposDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, "git-mcp.sqlite"));
  migrate(db);
  const repos = new RepoStore(config.reposDir, config.gitBin, join(config.dataDir, "home"));
  const [major, minor] = await repos.git.version();
  if (major < MIN_GIT_VERSION[0] || (major === MIN_GIT_VERSION[0] && minor < MIN_GIT_VERSION[1]))
    throw new Error(`git ${MIN_GIT_VERSION.join(".")} or newer is required (found ${major}.${minor})`);
  return { config, db, repos, events: new EventBus() };
}

export function createApp(ctx: AppContext): App {
  const app = new Hono<AppEnv>();
  app.onError((error, c) => errorResponse(c, error));
  app.use("*", async (c, next) => {
    c.set("ctx", ctx);
    await next();
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", (c) => {
    ctx.db.query("SELECT 1").get();
    return c.json({ ok: true, version: ctx.config.version });
  });
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });
  // JSON APIs have a body limit; git smart HTTP bodies are streamed and bounded by the git module.
  const limit = bodyLimit({ maxSize: ctx.config.maxApiBodyBytes, onError: (c) => c.json({ error: { code: "payload_too_large", message: "Request body too large" } }, 413) });
  app.use("/api/*", limit);
  app.use("/oauth/*", limit);
  app.use("/mcp", limit);
  app.use("*", authenticate(ctx));
  app.use("*", originCheck(ctx));
  for (const module of modules) module.register(app, ctx);
  app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "No such API endpoint" } }, 404));
  return app;
}

/** Starts every module's background work; resolves to a function stopping it all. */
export async function startBackgroundJobs(ctx: AppContext): Promise<() => Promise<void>> {
  await ctx.repos.emptyTrash();
  const stops: (() => void | Promise<void>)[] = [];
  for (const module of modules) {
    const stop = await module.start?.(ctx);
    if (stop) stops.push(stop);
  }
  return async () => {
    for (const stop of stops.reverse()) await stop();
  };
}
