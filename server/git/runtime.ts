/**
 * The push pipeline's moving parts, one per AppContext:
 * - the hook scripts git runs (`pre-receive`, `post-receive`), written into DATA_DIR/hooks;
 * - a tiny HTTP server on a Unix socket (DATA_DIR/run/hooks.sock) the hooks call back into;
 * - the registry of pushes in progress: every receive-pack gets a random context token (passed to the hooks in the
 *   environment) that tells the server which repository is updated and by whom.
 * Everything starts lazily and synchronously on the first push (tests never call a module's start()), and the module's
 * start() just does it early so configuration problems show at startup.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Principal } from "../access";
import type { AppContext } from "../http";
import { postReceive, preReceive } from "./receive";

/** Absolute path of the hook program (server/git/hook.ts), which the generated scripts start with bun. */
const HOOK_ENTRY = join(import.meta.dir, "hook.ts");

export const HOOK_NAMES = ["pre-receive", "post-receive"] as const;
export type HookName = (typeof HOOK_NAMES)[number];

/** One push (a receive-pack process) in progress. */
export interface PushContext {
  /** The secret the hooks present; random per push. */
  readonly token: string;
  readonly repoId: string;
  readonly principal: Principal;
  readonly transport: "http" | "ssh";
  readonly remoteAddress: string | null;
  /** The access token (HTTP) or the SSH key the push authenticated with, for the audit log. */
  readonly tokenId: string | null;
  readonly sshKeyId: string | null;
  /** For every branch update pre-receive looked at (by `updateKey`): whether it is a force push, not a fast-forward. Post-receive audits them. */
  readonly forced: Map<string, boolean>;
  /** Hook calls (with the event handlers they run) that are still being processed. */
  readonly pending: Set<Promise<unknown>>;
}

/** Identifies one ref update of a push. */
export const updateKey = (update: HookUpdate) => `${update.ref}\0${update.oldSha}\0${update.newSha}`;

export interface HookUpdate {
  oldSha: string;
  newSha: string;
  ref: string;
}

export interface HookRequest {
  token: string;
  updates: HookUpdate[];
  /** GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES and GIT_QUARANTINE_PATH as the pre-receive hook saw them. */
  env: Record<string, string>;
}

export type HookResult = { ok: true; notes?: string[] } | { ok: false; message: string };

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const hookRequest = z.object({
  token: z.string().min(16).max(256),
  updates: z
    .array(z.object({ oldSha: sha, newSha: sha, ref: z.string().min(1).max(4096).refine((ref) => !/[\u0000-\u001f\u007f]/.test(ref), "invalid ref name") }))
    .max(200_000),
  env: z.record(z.string().max(64), z.string().max(8192)).default({}),
});

/** Unix socket paths are limited to about 100 bytes; long data directories get a short path in the temp directory. */
const MAX_SOCKET_PATH_BYTES = 100;

const sq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The hook script: starts the hook program with a fixed working directory (bun looks for .env and bunfig.toml in the
 * working directory, and git runs hooks inside the repository) and without automatic dependency installs.
 */
export function hookScript(name: HookName, hooksDir: string, bun: string, entry: string): string {
  return `#!/bin/sh\n# Written by git-mcp when it starts (server/git/runtime.ts); changes are overwritten.\ncd ${sq(hooksDir)} || exit 1\nexec ${sq(bun)} --no-env-file --no-install ${sq(entry)} ${name}\n`;
}

function writeIfChanged(path: string, content: string) {
  try {
    if (readFileSync(path, "utf8") === content) {
      chmodSync(path, 0o755);
      return;
    }
  } catch {
    // missing: write it
  }
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o755 });
  chmodSync(temporary, 0o755);
  renameSync(temporary, path);
}

export class GitRuntime {
  /** Pushes in progress by context token. */
  readonly pushes = new Map<string, PushContext>();
  /** Stops accepting new pushes (their pre-receive says so); see stop(). */
  private draining = false;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private tempDir: string | null = null;
  private socket: string | null = null;
  private directory: string | null = null;
  private exitCleanup: (() => void) | null = null;

  constructor(readonly ctx: AppContext) {}

  /** Where the hook scripts live (valid after ensureStarted). */
  get hooksDir(): string {
    if (!this.directory) throw new Error("The git runtime has not been started");
    return this.directory;
  }

  /** The Unix socket the hooks call (valid after ensureStarted). */
  get socketPath(): string {
    if (!this.socket) throw new Error("The git runtime has not been started");
    return this.socket;
  }

  get running(): boolean {
    return this.server !== null;
  }

  /** Whether the server is shutting down: pushes that already passed pre-receive still complete, new ones are refused. */
  get isDraining(): boolean {
    return this.draining;
  }

  /** Writes the hooks and starts the socket server unless that already happened. Synchronous, idempotent. */
  ensureStarted(): void {
    if (this.server) return;
    this.draining = false;
    const { dataDir } = this.ctx.config;
    const hooksDir = join(dataDir, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    for (const name of HOOK_NAMES) writeIfChanged(join(hooksDir, name), hookScript(name, hooksDir, process.execPath, HOOK_ENTRY));
    this.directory = hooksDir;

    // The socket lives in DATA_DIR/run. Socket addresses are short (about 100 bytes) and some file systems cannot hold
    // sockets: then a private directory in the temp directory is used.
    const preferred = join(dataDir, "run", "hooks.sock");
    if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) {
      try {
        this.listen(preferred);
        return;
      } catch (error) {
        console.warn(`Could not listen on ${preferred} (${(error as Error).message}); using the temp directory instead`);
      }
    }
    const dir = mkdtempSync(join(tmpdir(), "git-mcp-"));
    this.tempDir = dir;
    this.exitCleanup = () => rmSync(dir, { recursive: true, force: true });
    process.once("exit", this.exitCleanup);
    this.listen(join(dir, "hooks.sock"));
  }

  private listen(socket: string) {
    const dir = dirname(socket);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    rmSync(socket, { force: true }); // left over from a previous run
    const server = Bun.serve({ unix: socket, fetch: (request) => this.handle(request) });
    // The main server keeps the process alive; this listener must not (tests, shutdown).
    server.unref();
    chmodSync(socket, 0o600);
    this.server = server;
    this.socket = socket;
  }

  /**
   * Shuts the hook server down. Pushes in progress get `graceMs` to finish first (new pushes are refused meanwhile), so a
   * push that already updated refs still records itself; whatever is left is rejected by its hooks (fail closed).
   */
  async stop(options: { graceMs?: number } = {}): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.draining = true;
    const deadline = Date.now() + (options.graceMs ?? 30_000);
    while (this.pushes.size && Date.now() < deadline) await Bun.sleep(25);
    this.server = null;
    await server.stop(true);
    if (this.socket) rmSync(this.socket, { force: true });
    if (this.tempDir) {
      rmSync(this.tempDir, { recursive: true, force: true });
      if (this.exitCleanup) process.removeListener("exit", this.exitCleanup);
    }
    this.tempDir = null;
    this.exitCleanup = null;
    this.socket = null;
    this.directory = null;
    this.draining = false;
  }

  /** Registers a push; its token goes to the hooks in the environment. Call release() when the process ended. */
  register(init: Pick<PushContext, "repoId" | "principal" | "transport"> & { remoteAddress?: string | null; tokenId?: string | null; sshKeyId?: string | null }): PushContext {
    const push: PushContext = {
      token: randomBytes(24).toString("base64url"),
      repoId: init.repoId,
      principal: init.principal,
      transport: init.transport,
      remoteAddress: init.remoteAddress ?? null,
      tokenId: init.tokenId ?? null,
      sshKeyId: init.sshKeyId ?? null,
      forced: new Map(),
      pending: new Set(),
    };
    this.pushes.set(push.token, push);
    return push;
  }

  /** Waits for the push's hook calls to finish processing, then forgets it. */
  async release(push: PushContext): Promise<void> {
    while (push.pending.size) await Promise.allSettled([...push.pending]);
    this.pushes.delete(push.token);
  }

  private async handle(request: Request): Promise<Response> {
    const json = (body: HookResult | { ok: false; message: string }, status = 200) => Response.json(body, { status });
    const name = new URL(request.url).pathname.slice(1) as HookName;
    if (request.method !== "POST" || !HOOK_NAMES.includes(name)) return json({ ok: false, message: "not a hook" }, 404);
    let body: HookRequest;
    try {
      body = hookRequest.parse(await request.json());
    } catch {
      return json({ ok: false, message: "the hook sent a malformed request" }, 400);
    }
    const push = this.pushes.get(body.token);
    if (!push) return json({ ok: false, message: "this push is no longer in progress" }, 403);
    if (this.draining && name === "pre-receive") return json({ ok: false, message: "The server is shutting down; try again in a moment" });
    const work = (async (): Promise<HookResult> => {
      try {
        return name === "pre-receive" ? await preReceive(this.ctx, push, body) : await postReceive(this.ctx, push, body);
      } catch (error) {
        console.error(`git ${name} failed`, error);
        return { ok: false, message: "internal error while processing the push" };
      }
    })();
    push.pending.add(work);
    void work.finally(() => push.pending.delete(work));
    return json(await work);
  }
}

const runtimes = new WeakMap<AppContext, GitRuntime>();

/** The git runtime of a context (created on first use; nothing starts until ensureStarted). */
export function gitRuntime(ctx: AppContext): GitRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = new GitRuntime(ctx);
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

/** Stops the context's hook server (tests call it before removing the data directory). */
export async function stopGitRuntime(ctx: AppContext, options?: { graceMs?: number }): Promise<void> {
  await runtimes.get(ctx)?.stop(options);
}
