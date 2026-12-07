/**
 * Running git safely. Every git invocation in the server goes through Git.run/text/spawn:
 * - a sanitized environment: no inherited GIT_* variables, no system or global config, no prompts, UTC, a private HOME;
 * - literal pathspecs (GIT_LITERAL_PATHSPECS=1), so user-supplied paths are never globs or pathspec magic;
 * - a timeout (the whole process group is killed) and a cap on captured output.
 * Callers must keep user input out of option positions: validate refs (shared/refs.ts), put `--end-of-options`
 * before revisions where git supports it and `--` before paths.
 */
import { mkdirSync } from "node:fs";

export interface GitOptions {
  /** The (bare) repository, passed as --git-dir. */
  gitDir?: string;
  cwd?: string;
  input?: string | Uint8Array;
  /** Extra environment (e.g. GIT_AUTHOR_NAME), merged over the sanitized base. */
  env?: Record<string, string | undefined>;
  /** Extra configuration as `-c key=value`. */
  config?: Record<string, string>;
  /** Default 60 s. */
  timeoutMs?: number;
  /** Captured stdout limit; default 64 MiB. Exceeding it fails with GitError("output_limit") unless truncate is set. */
  maxOutputBytes?: number;
  /** Return the first maxOutputBytes bytes (truncated: true) instead of failing. */
  truncate?: boolean;
  /** Exit codes that count as success; default [0]. */
  okCodes?: number[];
}

export interface GitResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
  truncated: boolean;
}

export class GitError extends Error {
  constructor(
    message: string,
    /** invalid_argument: an argument contained a NUL byte (user input that slipped through validation; a 400). */
    readonly reason: "exit" | "timeout" | "output_limit" | "spawn" | "invalid_argument",
    readonly code: number | null,
    readonly stderr: string,
    readonly args: string[],
  ) {
    super(message);
  }
}

const decoder = new TextDecoder();

export function decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export class Git {
  constructor(
    readonly bin: string,
    /** Private HOME for git (no user config is read from it; it only has to exist). */
    readonly homeDir: string,
  ) {
    mkdirSync(homeDir, { recursive: true });
  }

  /** The sanitized environment for git processes. */
  env(extra: Record<string, string | undefined> = {}): Record<string, string> {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: this.homeDir,
      LANG: "C.UTF-8",
      TZ: "UTC",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    };
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  }

  argv(args: string[], opts: GitOptions = {}): string[] {
    const argv = [this.bin];
    // Never let a repository's own config or attributes surprise us; core.quotePath=false keeps UTF-8 paths readable.
    argv.push("-c", "core.quotePath=false");
    for (const [key, value] of Object.entries(opts.config ?? {})) argv.push("-c", `${key}=${value}`);
    if (opts.gitDir) argv.push(`--git-dir=${opts.gitDir}`);
    argv.push(...args);
    // Arguments cannot carry NUL bytes (the OS refuses them); one here is user input that escaped validation.
    if (argv.some((arg) => arg.includes("\0"))) throw new GitError("Invalid character in input", "invalid_argument", null, "", args);
    return argv;
  }

  /** Runs git and captures its output. */
  async run(args: string[], opts: GitOptions = {}): Promise<GitResult> {
    const argv = this.argv(args, opts);
    const max = opts.maxOutputBytes ?? 64 * 1024 * 1024;
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(argv, {
        cwd: opts.cwd ?? opts.gitDir ?? this.homeDir,
        env: this.env(opts.env),
        stdin: opts.input === undefined ? "ignore" : new Blob([opts.input as BlobPart]),
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      throw new GitError(`Could not run git: ${(error as Error).message}`, "spawn", null, "", args);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, opts.timeoutMs ?? 60_000);
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    let overLimit = false;
    const stderrPromise = new Response(proc.stderr as ReadableStream).text();
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (size + chunk.length > max) {
          if (opts.truncate) {
            chunks.push(chunk.subarray(0, max - size));
            size = max;
            truncated = true;
          } else overLimit = true;
          proc.kill("SIGKILL");
          void reader.cancel().catch(() => {});
          break;
        }
        chunks.push(chunk);
        size += chunk.length;
      }
    } finally {
      clearTimeout(timer);
    }
    const code = await proc.exited;
    const stderr = (await stderrPromise).slice(0, 16_384);
    if (timedOut) throw new GitError(`git ${args[0]} timed out`, "timeout", code, stderr, args);
    if (overLimit) throw new GitError(`git ${args[0]} produced too much output`, "output_limit", code, stderr, args);
    const stdout = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      stdout.set(chunk, offset);
      offset += chunk.length;
    }
    if (!truncated && !(opts.okCodes ?? [0]).includes(code))
      throw new GitError(`git ${args[0]} failed (exit ${code}): ${stderr.trim().split("\n").slice(-3).join(" ")}`, "exit", code, stderr, args);
    return { code, stdout, stderr, truncated };
  }

  /** Runs git and returns stdout as UTF-8 text. */
  async text(args: string[], opts: GitOptions = {}): Promise<string> {
    return decode((await this.run(args, opts)).stdout);
  }

  /** Runs git and returns exit-code success (for commands like merge-base --is-ancestor or rev-parse --verify). */
  async test(args: string[], opts: GitOptions = {}): Promise<boolean> {
    const result = await this.run(args, { ...opts, okCodes: [0, 1, 128] });
    return result.code === 0;
  }

  /** The installed git version, e.g. [2, 47, 1]. */
  async version(): Promise<[number, number, number]> {
    const out = await this.text(["--version"]);
    const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
    if (!match) throw new Error(`Unrecognized git version: ${out.trim()}`);
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  }

  /**
   * Starts a long-running git process with piped stdio (upload-pack, receive-pack, archive). The caller owns the
   * process: stream its stdio and kill it when the client goes away.
   */
  spawn(args: string[], opts: Omit<GitOptions, "input" | "maxOutputBytes" | "truncate" | "okCodes" | "timeoutMs"> = {}) {
    return Bun.spawn(this.argv(args, opts), {
      cwd: opts.cwd ?? opts.gitDir ?? this.homeDir,
      env: this.env(opts.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  }
}
