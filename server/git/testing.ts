/**
 * Helpers for tests that talk to the app with a real git client over a real HTTP server (Bun.serve on a random port).
 * `app.request()` bypasses the HTTP server; git's smart HTTP protocol (streaming bodies, chunked uploads,
 * Expect: 100-continue, gzip) needs the real thing.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestApp, TestUser } from "../test-utils";

export interface GitServer {
  port: number;
  /** http://127.0.0.1:<port> */
  origin: string;
  /** The clone URL of `owner/name` (with `.git`). */
  url(fullName: string, credentials?: string): string;
  stop(): Promise<void>;
}

/** Serves the test app on a random local port the way server/index.ts does. */
export function serveApp(t: TestApp, options: { idleTimeout?: number; maxRequestBodySize?: number } = {}): GitServer {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: options.idleTimeout ?? 60,
    maxRequestBodySize: options.maxRequestBodySize ?? 1024 * 1024 * 1024,
    fetch: (request, srv) => t.app.fetch(request, { remoteAddress: srv.requestIP(request)?.address }),
  });
  return {
    port: server.port!,
    origin: `http://127.0.0.1:${server.port}`,
    url: (fullName, credentials) => `http://${credentials ? `${credentials}@` : ""}127.0.0.1:${server.port}/${fullName}.git`,
    stop: () => server.stop(true),
  };
}

export interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout and stderr, for assertions on what the user sees. */
  output: string;
}

export interface GitOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string | Uint8Array;
  timeoutMs?: number;
  /** Authenticates as this user (HTTP Basic with their token, sent with every request). */
  as?: TestUser;
  /** `git -c key=value`, e.g. { "protocol.version": "0" }. */
  config?: Record<string, string>;
}

export interface GitClient {
  /** A directory for working copies. */
  dir: string;
  /** Runs git (a real git client with a sanitized environment) and captures its output. */
  git(args: string[], options?: GitOptions): Promise<GitRun>;
  /** Like git(), but throws with the output when git fails. */
  ok(args: string[], options?: GitOptions): Promise<GitRun>;
  /** Runs git and returns its standard output as bytes (for packs and other binary data); throws when git fails. */
  bytes(args: string[], options?: GitOptions): Promise<Uint8Array>;
  /** Creates a working copy directory (not a repository) named `name` under dir. */
  workdir(name: string): Promise<string>;
  cleanup(): Promise<void>;
}

/** A git client that never reads the user's or the system's configuration and never prompts. */
export async function gitClient(): Promise<GitClient> {
  const dir = await mkdtemp(join(tmpdir(), "git-mcp-client-"));
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test Pusher",
    GIT_AUTHOR_EMAIL: "pusher@example.com",
    GIT_COMMITTER_NAME: "Test Pusher",
    GIT_COMMITTER_EMAIL: "pusher@example.com",
    GIT_ASKPASS: "true",
  };
  const spawn = (args: string[], options: GitOptions) => {
    const config: Record<string, string> = { "init.defaultBranch": "main", "credential.helper": "", ...(options.as ? { "http.extraHeader": `Authorization: ${options.as.basicAuth()}` } : {}), ...options.config };
    return Bun.spawn(["git", ...Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...args], {
      cwd: options.cwd ?? dir,
      env: { ...baseEnv, ...options.env },
      stdin: options.input === undefined ? "ignore" : new Blob([options.input as BlobPart]),
      stdout: "pipe",
      stderr: "pipe",
    });
  };
  const git: GitClient["git"] = async (args, options = {}) => {
    const proc = spawn(args, options);
    const timer = setTimeout(() => proc.kill("SIGKILL"), options.timeoutMs ?? 60_000);
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    clearTimeout(timer);
    return { code, stdout, stderr, output: `${stdout}${stderr}` };
  };
  return {
    dir,
    git,
    async ok(args, options) {
      const result = await git(args, options);
      if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed (${result.code}):\n${result.output}`);
      return result;
    },
    async bytes(args, options = {}) {
      const proc = spawn(args, options);
      const timer = setTimeout(() => proc.kill("SIGKILL"), options.timeoutMs ?? 60_000);
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text()]);
      const code = await proc.exited;
      clearTimeout(timer);
      if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}):\n${stderr}`);
      return new Uint8Array(stdout);
    },
    async workdir(name) {
      const path = join(dir, name);
      await mkdir(path, { recursive: true });
      return path;
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
