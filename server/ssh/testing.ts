/**
 * Helpers for tests that use the system's `ssh`, `ssh-keygen` and `git` against the SSH server on a random port.
 */
import { connect } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GitClient, gitClient, type GitOptions, type GitRun } from "../git/testing";
import { type TestApp, testApp } from "../test-utils";
import { sshListenPort, sshModule } from "./index";
import type { SshServerOptions } from "./server";
import { startSshServer } from "./server";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout and stderr, for assertions on what the user sees. */
  output: string;
}

/** Runs a program with a small environment and captures its output. */
export async function run(argv: string[], options: { cwd?: string; env?: Record<string, string>; input?: string; timeoutMs?: number } = {}): Promise<RunResult> {
  const proc = Bun.spawn(argv, {
    cwd: options.cwd,
    env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", ...options.env },
    stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), options.timeoutMs ?? 60_000);
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, stdout, stderr, output: `${stdout}${stderr}` };
}

/** The identification line a server sends first (e.g. "SSH-2.0-git-mcp"). */
export function readBanner(port: number, host = "127.0.0.1"): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let text = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("no identification line"));
    }, 5_000);
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\n");
      if (end >= 0) {
        clearTimeout(timer);
        socket.destroy();
        resolve(text.slice(0, end).replace(/\r$/, ""));
      }
    });
    socket.on("error", reject);
  });
}

export interface TestKey {
  /** Path of the private key (the public key is next to it, with .pub). */
  path: string;
  /** The public key line, with its comment. */
  publicKey: string;
  type: string;
}

export type KeyKind = "ed25519" | "rsa" | "ecdsa";

let keyCounter = 0;

/** Generates an unencrypted key pair with ssh-keygen. */
export async function generateKey(dir: string, kind: KeyKind = "ed25519", options: { bits?: number; comment?: string; name?: string } = {}): Promise<TestKey> {
  const path = join(dir, options.name ?? `key-${++keyCounter}-${kind}`);
  const args = ["ssh-keygen", "-q", "-t", kind, "-N", "", "-C", options.comment ?? `${kind}@test`, "-f", path];
  if (options.bits) args.push("-b", String(options.bits));
  const result = await run(args);
  if (result.code !== 0) throw new Error(`ssh-keygen failed: ${result.output}`);
  const publicKey = (await readFile(`${path}.pub`, "utf8")).trim();
  return { path, publicKey, type: publicKey.split(" ")[0]! };
}

export const SSH_OPTIONS = [
  "-F",
  "/dev/null",
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "BatchMode=yes",
  "-o",
  "LogLevel=ERROR",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "ServerAliveInterval=0",
];

export interface SshTestbed {
  t: TestApp;
  port: number;
  git: GitClient;
  /** A directory for keys. */
  keysDir: string;
  /** Generates a key pair. */
  key(kind?: KeyKind, options?: { bits?: number; comment?: string }): Promise<TestKey>;
  /** `ssh -i <key> … -p <port>`: the value for GIT_SSH_COMMAND. */
  sshCommand(key: TestKey, extra?: string[]): string;
  /** Runs `ssh git@127.0.0.1 <args>` with the key. */
  ssh(key: TestKey, args: string[], options?: { sshOptions?: string[]; user?: string; input?: string; timeoutMs?: number }): Promise<RunResult>;
  /** Runs git with the key as the SSH identity (`ssh`: more options for the ssh command). */
  gitAs(key: TestKey, args: string[], options?: GitOptions & { ssh?: string[] }): Promise<GitRun>;
  /** ssh://git@127.0.0.1:<port>/<owner>/<repo>.git */
  url(fullName: string): string;
  /** Stops the SSH server and removes everything. */
  cleanup(): Promise<void>;
}

/**
 * A test app with its SSH server listening on 127.0.0.1 (a random port). `options` tune the limits of the server (and
 * start it directly instead of through the module).
 */
export async function sshTestbed(env: Record<string, string> = {}, options?: SshServerOptions): Promise<SshTestbed> {
  const t = await testApp({ SSH_HOST: "127.0.0.1", ...env });
  let stop: () => void | Promise<void>;
  let port: number;
  if (options) {
    const server = await startSshServer(t.ctx, options);
    port = server.port;
    stop = () => server.stop();
  } else {
    stop = (await sshModule.start!(t.ctx)) as () => Promise<void>;
    port = sshListenPort(t.ctx)!;
  }
  const git = await gitClient();
  const keysDir = await mkdtemp(join(tmpdir(), "git-mcp-ssh-keys-"));
  const bed: SshTestbed = {
    t,
    port,
    git,
    keysDir,
    key: (kind, keyOptions) => generateKey(keysDir, kind, keyOptions),
    sshCommand: (key, extra = []) => ["ssh", ...SSH_OPTIONS, "-i", key.path, ...extra, "-p", String(port)].join(" "),
    ssh: (key, args, sshOptions = {}) =>
      run(["ssh", ...SSH_OPTIONS, ...(sshOptions.sshOptions ?? []), "-i", key.path, "-p", String(port), `${sshOptions.user ?? "git"}@127.0.0.1`, ...args], { input: sshOptions.input, timeoutMs: sshOptions.timeoutMs }),
    gitAs: (key, args, { ssh, ...gitOptions } = {}) => git.git(args, { ...gitOptions, env: { ...gitOptions.env, GIT_SSH_COMMAND: bed.sshCommand(key, ssh) } }),
    url: (fullName) => `ssh://git@127.0.0.1:${port}/${fullName}.git`,
    async cleanup() {
      await stop();
      await git.cleanup();
      await rm(keysDir, { recursive: true, force: true });
      await t.cleanup();
    },
  };
  return bed;
}
