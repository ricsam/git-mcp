/**
 * An SSH exec request: parse the command, find the repository, authorize it like git over HTTP does (through the
 * shared service runner, server/git/service.ts) and connect the channel to the git process.
 *
 * The channel and the process are wired both ways with back-pressure (a slow client slows git down, never fills the
 * memory), the process is killed when the client goes away, and the exit status is git's, sent after every byte of
 * output went out.
 */
import { Writable } from "node:stream";
import type { ServerChannel } from "ssh2";
import { authorizeGitService, type GitServiceRequest, type SpawnedGitService, spawnGitService } from "../git/service";
import type { AppContext } from "../http";
import { findRepo, repoFullName } from "../repos-core";
import { parseGitCommand } from "./command";
import { currentPrincipal, type Identity } from "./identity";

export const NOT_FOUND = "Repository not found.";
/** How long a process that exited may leave its output pipes open and silent before we stop waiting for them. */
const SOURCE_SILENT_MS = 3_000;
/** How long the last error text may take to go out before the channel closes anyway. */
const FLUSH_MS = 5_000;

export interface RunningCommand {
  kill(): void;
}

export interface ExecEnvironment {
  ctx: AppContext;
  identity: Identity;
  /** Who is connected, for log lines. */
  name: string;
  remoteAddress: string | null;
  /** The value of the session's GIT_PROTOCOL environment request, if it sent one. */
  gitProtocol: string | null;
  /** Commands in progress on the connection; a command registers itself while it runs. */
  commands: Set<RunningCommand>;
  /** The server is shutting down: no new commands. */
  stopping(): boolean;
  /** Called whenever bytes move, so the connection does not look idle. */
  activity(): void;
  log(message: string): void;
}

const noop = () => {};

/** Errors on a channel (the client vanishing mid-write) must never become uncaught exceptions. */
export function guard(channel: ServerChannel) {
  channel.on("error", noop);
  channel.stderr.on("error", noop);
}

/** Settles with the promise's value, or "timeout" after `ms`, without leaving a timer behind. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve("timeout");
      },
    );
  });
}

/** Writes a message for the user on stderr, reports exit status 1 and closes the channel. */
export function refuse(channel: ServerChannel, message: string) {
  try {
    channel.stderr.write(`${message}\n`);
    channel.exit(1);
    channel.end();
  } catch {
    // the channel is already gone
  }
}

/**
 * git's stdin as a Node writable. Every chunk is flushed before the next is taken, so a git that reads slowly slows the
 * client down (the SSH window closes) instead of buffering the push in memory.
 *
 * Both write() and flush() of a Bun FileSink may return a promise, and a promise that rejects (EPIPE: git exited while
 * the client was still sending, which is what a refused push looks like) with nobody waiting for it is an unhandled
 * rejection, which ends the whole process under Bun. So every result is awaited, inside one async function whose own
 * promise never rejects.
 */
function stdinOf(sink: Bun.FileSink, activity: () => void): Writable {
  let broken = false;
  return new Writable({
    highWaterMark: 64 * 1024,
    write(chunk: Buffer, _encoding, callback) {
      activity();
      if (broken) return callback();
      void (async () => {
        try {
          await sink.write(chunk);
          await sink.flush();
        } catch {
          broken = true; // git stopped reading: its answer and exit status say why
        }
      })().then(() => callback());
    },
    final(callback) {
      void (async () => {
        try {
          await sink.end();
        } catch {
          // already closed
        }
      })().then(() => callback());
    },
  });
}

/**
 * Moves a process output into a channel stream, waiting for the stream to drain when it is full. It knows whether it
 * waits for the process or for the client, so that a process that ended but left a pipe open can be told from a slow
 * client.
 */
class Pump {
  state: "reading" | "writing" | "done" = "reading";
  since = Date.now();
  readonly finished: Promise<void>;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(
    source: ReadableStream<Uint8Array>,
    private readonly target: Writable,
    private readonly isClosed: () => boolean,
    private readonly closed: Promise<void>,
    private readonly activity: () => void,
    private readonly transform: (chunk: Uint8Array) => Uint8Array = (chunk) => chunk,
  ) {
    this.reader = source.getReader();
    this.finished = this.run();
  }

  private set(state: Pump["state"]) {
    this.state = state;
    this.since = Date.now();
  }

  private async run() {
    try {
      for (;;) {
        this.set("reading");
        const { done, value } = await this.reader.read();
        if (done) break;
        if (this.isClosed() || !this.target.writable) continue; // the client is gone: keep draining so git can end, send nothing
        this.activity();
        this.set("writing");
        if (!this.target.write(this.transform(value))) {
          await Promise.race([new Promise<void>((resolve) => this.target.once("drain", resolve)), this.closed]);
        }
      }
    } catch {
      // cancelled, or the pipe broke: the process's exit status says what happened
    } finally {
      this.set("done");
    }
  }

  /** Stops reading: the process is gone and nothing more will come. */
  cancel() {
    void this.reader.cancel().catch(noop);
  }
}

/** Resolves when the pumps are done, or when the ones still running have waited for the process (not for the client) for a while. */
async function drained(pumps: Pump[]) {
  const all = Promise.all(pumps.map((pump) => pump.finished)).then(() => true);
  for (;;) {
    if ((await within(all, 250)) === true) return;
    const waiting = pumps.filter((pump) => pump.state !== "done");
    if (waiting.every((pump) => pump.state === "reading" && Date.now() - pump.since >= SOURCE_SILENT_MS)) {
      for (const pump of waiting) pump.cancel();
      await within(all, 250);
      return;
    }
  }
}

export async function handleExec(env: ExecEnvironment, channel: ServerChannel, command: string): Promise<void> {
  const { ctx } = env;
  guard(channel);
  const parsed = parseGitCommand(command);
  if (!parsed.ok) return refuse(channel, parsed.message);
  if (env.stopping()) return refuse(channel, "The server is shutting down. Try again in a moment.");
  const principal = currentPrincipal(ctx, env.identity);
  if (!principal) return refuse(channel, "Permission denied: this SSH key can no longer be used.");
  const repo = findRepo(ctx.db, parsed.owner, parsed.repo);
  if (!repo) return refuse(channel, NOT_FOUND);
  // A user's SSH key is named in the audit log of pushes that rewrite history; a deploy key is the principal itself.
  const sshKeyId = env.identity.kind === "user" ? env.identity.keyId : null;
  const request: GitServiceRequest = { repo, principal, service: parsed.service, transport: "ssh", gitProtocol: env.gitProtocol, remoteAddress: env.remoteAddress, sshKeyId };
  const decision = authorizeGitService(ctx, request);
  if (!decision.ok) return refuse(channel, decision.status === 404 ? NOT_FOUND : decision.message);

  let spawned: SpawnedGitService;
  try {
    spawned = spawnGitService(ctx, request, { statelessRpc: false });
  } catch (error) {
    env.log(`${env.name} ${request.service}: could not start git for repository ${repo.id}: ${(error as Error).message}`);
    return refuse(channel, "The repository could not be opened. Try again later.");
  }
  const startedAt = Date.now();
  const kill = () => {
    try {
      spawned.kill();
    } catch {
      // already gone
    }
  };
  const running: RunningCommand = { kill };
  env.commands.add(running);
  try {
    await serve(env, channel, request, spawned, kill, startedAt);
  } finally {
    env.commands.delete(running);
  }
}

/** Connects a started git process to the channel and finishes the command when git is done. */
async function serve(env: ExecEnvironment, channel: ServerChannel, request: GitServiceRequest, spawned: SpawnedGitService, kill: () => void, startedAt: number): Promise<void> {
  const { ctx } = env;
  const { repo } = request;
  const fullName = repoFullName(ctx.db, repo);

  let channelClosed = false;
  const closed = new Promise<void>((resolve) =>
    channel.once("close", () => {
      channelClosed = true;
      resolve();
    }),
  );
  // The client went away (or the channel was closed after the command): make sure git does not keep running.
  void closed.then(kill);

  // Client -> git. The writable ends git's stdin when the client sends EOF.
  const stdin = stdinOf(spawned.proc.stdin, env.activity);
  stdin.on("error", noop);
  channel.pipe(stdin);

  // git -> client. Paths of the server's file system never reach the client.
  const gitDir = ctx.repos.path(repo.id);
  const hidePath = (chunk: Uint8Array): Uint8Array => {
    const text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
    return text.includes(gitDir) ? Buffer.from(text.split(gitDir).join(`${fullName}.git`), "latin1") : chunk;
  };
  const isClosed = () => channelClosed;
  const out = new Pump(spawned.proc.stdout, channel as unknown as Writable, isClosed, closed, env.activity);
  const err = new Pump(spawned.proc.stderr, channel.stderr as unknown as Writable, isClosed, closed, env.activity, hidePath);

  let code = 1;
  try {
    code = await spawned.done;
  } catch (error) {
    env.log(`${env.name} ${request.service} ${fullName}: git failed: ${(error as Error).message}`);
  }
  await drained([out, err]);
  channel.unpipe(stdin);
  stdin.destroy();
  if (!channelClosed) {
    // stderr is a stream of its own: let it empty before the channel closes
    await within(Promise.race([closed, new Promise<void>((resolve) => channel.stderr.write(Buffer.alloc(0), () => resolve()))]), FLUSH_MS);
    try {
      channel.exit(Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1);
      channel.end();
    } catch {
      // the channel is gone
    }
  }
  env.log(`${env.name} ${request.service} ${fullName} exit ${code} in ${Date.now() - startedAt}ms${channelClosed ? " (client disconnected)" : ""}`);
}
