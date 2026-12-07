/**
 * Git smart HTTP: `GET /<owner>/<repo>[.git]/info/refs?service=git-upload-pack|git-receive-pack` and
 * `POST /<owner>/<repo>[.git]/git-upload-pack|git-receive-pack` (shapes in server/git/paths.ts, routed here by
 * server/index.ts). Clients authenticate with HTTP Basic (a personal access token as the password; the standard
 * middleware sets the actor, session cookies are ignored on these paths). Authorization is decided by
 * authorizeGitService, git itself runs through spawnGitService (the same runner SSH uses), and request and response
 * bodies stream between the connection and the git process. No dumb HTTP protocol.
 *
 * Errors are plain text: git clients show a text/plain body of a failed request as `remote: …`.
 */
import { AUTH_REALM } from "../../shared/brand";
import { principal as requestPrincipal } from "../access";
import { type App, type AppC, type AppContext, actor, clientIp } from "../http";
import { findRepo } from "../repos-core";
import { getInstanceSettings } from "../settings-core";
import { GitBusyError } from "./limits";
import { type GitHttpEndpoint, parseGitHttpPath } from "./paths";
import { authorizeGitService, type GitService, type GitServiceRequest, type SpawnedGitService, spawnGitService, unreadable } from "./service";

const SERVICES: Record<string, GitService | undefined> = { "git-upload-pack": "upload-pack", "git-receive-pack": "receive-pack" };

/**
 * Request size limits. A fetch request lists wants and haves (even for repositories with very many refs, a few megabytes);
 * a push request is ref update commands followed by a pack, and the pack itself is limited by the instance setting
 * maxPushBytes (git's receive.maxInputSize), so the request only gets some room for the commands on top of it.
 * Mutable so tests can use small values.
 */
export const limits = { fetchRequestBytes: 64 * 1024 * 1024, pushCommandAllowance: 4 * 1024 * 1024 };

/** What git says on stderr when the request it was given is not valid. */
const CLIENT_FAULT = /protocol error|unexpected EOF|early EOF|bad line length|not our ref|hung up unexpectedly/i;

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${Math.round((bytes / 1024 / 1024 / 1024) * 10) / 10} GiB`;
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MiB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

const NO_CACHE = { "Cache-Control": "no-cache", Expires: "Fri, 01 Jan 1980 00:00:00 GMT", Pragma: "no-cache" };

function plain(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(message.endsWith("\n") ? message : `${message}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_CACHE, ...headers } });
}

/** 401 asking git for credentials. */
function unauthorized(message: string): Response {
  return plain(401, message, { "WWW-Authenticate": `Basic realm="${AUTH_REALM}"` });
}

/** 503 for a server (or client) that already runs as many git processes as it may: git shows the text as `remote: …`. */
function busy(message: string, retryAfterSeconds: number): Response {
  return plain(503, message, { "Retry-After": String(retryAfterSeconds) });
}

/** pkt-line: four hex digits of the total length, then the payload. */
function pktLine(text: string): Uint8Array<ArrayBuffer> {
  const payload = new TextEncoder().encode(text);
  const header = (payload.length + 4).toString(16).padStart(4, "0");
  const out = new Uint8Array(payload.length + 4);
  out.set(new TextEncoder().encode(header));
  out.set(payload, 4);
  return out;
}

const FLUSH: Uint8Array<ArrayBuffer> = new TextEncoder().encode("0000") as Uint8Array<ArrayBuffer>;

/** The protocol version a Git-Protocol header asks for (the highest `version=` it names; 0 when absent). */
export function requestedProtocolVersion(header: string | null | undefined): number {
  let version = 0;
  for (const item of (header ?? "").split(":")) {
    const match = /^version=([012])$/.exec(item.trim());
    if (match) version = Math.max(version, Number(match[1]));
  }
  return version;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** The last bytes of a stream as text (git's complaints, for the log). */
async function tail(stream: ReadableStream<Uint8Array>, limit = 8192): Promise<string> {
  let kept: Uint8Array = new Uint8Array(0);
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      kept = concat(kept, value);
      if (kept.length > limit) kept = kept.subarray(kept.length - limit);
    }
  } catch {
    // the process was killed
  }
  return new TextDecoder().decode(kept);
}

export interface PumpOptions {
  /** Inflate the body (Content-Encoding: gzip) before it reaches git. */
  gunzip: boolean;
  /** Largest number of bytes (after inflating) to hand to git. */
  maxBytes: number;
  message: string;
  /** True once git has ended: nothing written to it matters any more. */
  stopped(): boolean;
}

/**
 * Streams the request body into git's stdin, with back-pressure, then closes it. Resolves with a response to send
 * instead of git's when the body is unusable (too large, malformed), otherwise null.
 *
 * Git may end while the client is still sending (a push it refuses, a pack beyond the limit, a request it cannot
 * parse): writing to its closed input then fails with EPIPE. `write()` can return a promise that rejects with it, and a
 * rejection nobody handles ends the whole Bun process, so every promise the sink returns is awaited here. A write that
 * fails means git is gone: the rest of the body is dropped and git's own output decides what the client sees.
 */
export async function pumpBody(body: ReadableStream<Uint8Array> | null, sink: Pick<Bun.FileSink, "write" | "flush" | "end">, opts: PumpOptions): Promise<Response | null> {
  let failure: Response | null = null;
  let total = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let complete = false;
  try {
    if (body) {
      const source: ReadableStream<Uint8Array> = opts.gunzip ? body.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>) : body;
      reader = source.getReader();
      for (;;) {
        let result: Awaited<ReturnType<typeof reader.read>>;
        try {
          result = await reader.read();
        } catch {
          failure = plain(400, "The request body could not be read (it is cut off or not valid gzip data)");
          break;
        }
        if (result.done) {
          complete = true;
          break;
        }
        if (opts.stopped()) break;
        total += result.value.byteLength;
        if (total > opts.maxBytes) {
          failure = plain(413, opts.message);
          break;
        }
        try {
          await sink.write(result.value);
          await sink.flush();
        } catch {
          break; // git stopped reading
        }
      }
    }
  } catch {
    // setting up the stream failed: treated like a body that cannot be read
    failure ??= plain(400, "The request body could not be read");
  } finally {
    // Whatever is left of the body is not needed any more.
    if (reader && !complete) void reader.cancel().catch(() => {});
  }
  try {
    await sink.end();
  } catch {
    // already closed
  }
  return failure;
}

interface RunOptions {
  service: GitService;
  advertise: boolean;
  body: ReadableStream<Uint8Array> | null;
  gunzip: boolean;
  maxBodyBytes: number;
  tooLargeMessage: string;
  contentType: string;
  /** Written before git's output. */
  prefix?: Uint8Array<ArrayBuffer>;
}

/** Runs a git service for the request and streams its output as the response. */
async function runGit(c: AppC, ctx: AppContext, request: GitServiceRequest, opts: RunOptions): Promise<Response> {
  let spawned: SpawnedGitService;
  try {
    spawned = spawnGitService(ctx, request, { statelessRpc: true, advertiseRefs: opts.advertise });
  } catch (error) {
    if (error instanceof GitBusyError) return busy(error.message, error.retryAfterSeconds);
    console.error(`Could not start git ${request.service}`, error);
    return plain(500, "The repository could not be read");
  }
  const { proc } = spawned;
  const stderr = tail(proc.stderr);
  // The client went away: stop the work (a push that was received completely still finishes, see SpawnedGitService.kill).
  let abandoned = false;
  c.req.raw.signal.addEventListener(
    "abort",
    () => {
      abandoned = true;
      spawned.kill();
    },
    { once: true },
  );

  // The body streams into git first (git answers a stateless request only after reading all of it); if it turns out to be
  // unusable the client gets that error instead of whatever git says about the part it received.
  const failure = opts.advertise
    ? await pumpBody(null, proc.stdin, { gunzip: false, maxBytes: 0, message: "", stopped: () => false })
    : await pumpBody(opts.body, proc.stdin, { gunzip: opts.gunzip, maxBytes: opts.maxBodyBytes, message: opts.tooLargeMessage, stopped: () => proc.exitCode !== null || proc.signalCode !== null });
  const reader = proc.stdout.getReader();
  /** Reads and discards the rest of git's output, so it never blocks writing to a client that is gone. */
  const drain = async () => {
    try {
      while (!(await reader.read()).done);
    } catch {
      // the process ended
    }
  };
  if (failure) {
    spawned.kill();
    void drain();
    return failure;
  }
  const first = { chunk: await reader.read() };
  if (abandoned) {
    void drain();
    return plain(499, "The client closed the connection");
  }
  const headers = { "Content-Type": opts.contentType, ...NO_CACHE };
  const finished = spawned.done.then(async (code) => {
    // Complaints about the client's own requests are not the server's trouble.
    if (code !== 0 && !abandoned && !CLIENT_FAULT.test(await stderr)) console.error(`git ${request.service} exited with ${code} for repository ${request.repo.id}: ${(await stderr).trim().slice(-500)}`);
    return code;
  });
  if (first.chunk.done) {
    // Git ended without output: fine for an empty request, an error otherwise.
    const code = await finished;
    if (code !== 0) return CLIENT_FAULT.test(await stderr) ? plain(400, "The request is not valid git protocol data") : plain(500, "The repository could not be read");
    return new Response(opts.prefix ? new Blob([opts.prefix]) : null, { status: 200, headers });
  }
  const firstChunk = first.chunk.value;
  const prefix = opts.prefix;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (prefix) controller.enqueue(prefix);
      controller.enqueue(firstChunk);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      abandoned = true;
      spawned.kill();
      void drain();
    },
  });
  return new Response(stream, { status: 200, headers });
}

interface Target {
  request: GitServiceRequest;
}

/** Finds the repository and authorizes the service; a response when the request is refused. */
function authorize(c: AppC, ctx: AppContext, endpoint: GitHttpEndpoint, service: GitService): Target | Response {
  const target = parseGitHttpPath(new URL(c.req.url).pathname);
  if (!target || target.endpoint !== endpoint) return plain(404, "Not found");
  const principal = requestPrincipal(c);
  const repo = findRepo(ctx.db, target.owner, target.repo);
  const refusal = (result: ReturnType<typeof authorizeGitService>) => {
    if (result.ok) return null;
    if (result.status === 401) return unauthorized(result.message);
    if (result.status === 503) return busy(result.message, result.retryAfter);
    return plain(result.status, result.message);
  };
  if (!repo) return refusal(unreadable(principal, service))!;
  const current = actor(c);
  const request: GitServiceRequest = {
    repo,
    principal,
    service,
    transport: "http",
    gitProtocol: c.req.header("Git-Protocol") ?? null,
    remoteAddress: clientIp(c),
    tokenId: current.kind === "user" ? current.tokenId : null,
  };
  return refusal(authorizeGitService(ctx, request)) ?? { request };
}

async function infoRefs(c: AppC, ctx: AppContext): Promise<Response> {
  const name = c.req.query("service");
  const service = name ? SERVICES[name] : undefined;
  // Only the smart protocol exists here; nothing about the repository is revealed to clients that ask for the dumb one.
  if (!service) return plain(403, "git-mcp supports git's smart HTTP protocol only: clone with git 1.6.6 or newer");
  const result = authorize(c, ctx, "info/refs", service);
  if (result instanceof Response) return result;
  const { request } = result;
  // Protocol v0/v1 advertisements are announced with a "# service=…" line; v2 (upload-pack only: push has no v2) is not.
  const announce = !(service === "upload-pack" && requestedProtocolVersion(request.gitProtocol) === 2);
  return runGit(c, ctx, request, {
    service,
    advertise: true,
    body: null,
    gunzip: false,
    maxBodyBytes: 0,
    tooLargeMessage: "",
    contentType: `application/x-git-${service}-advertisement`,
    prefix: announce ? concat(pktLine(`# service=git-${service}\n`), FLUSH) : undefined,
  });
}

async function rpc(c: AppC, ctx: AppContext, service: "upload-pack" | "receive-pack"): Promise<Response> {
  const result = authorize(c, ctx, `git-${service}`, service);
  if (result instanceof Response) return result;
  const { request } = result;
  const type = (c.req.header("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== `application/x-git-${service}-request`) return plain(415, `Content-Type must be application/x-git-${service}-request`);
  const encoding = (c.req.header("Content-Encoding") ?? "identity").trim().toLowerCase();
  if (!["identity", "gzip", "x-gzip"].includes(encoding)) return plain(415, "Unsupported Content-Encoding: only gzip is supported");

  let maxBodyBytes = limits.fetchRequestBytes;
  let tooLargeMessage = `The request is larger than ${formatBytes(limits.fetchRequestBytes)}`;
  if (service === "receive-pack") {
    const { maxPushBytes } = getInstanceSettings(ctx.db);
    maxBodyBytes = maxPushBytes ? maxPushBytes + limits.pushCommandAllowance : Number.POSITIVE_INFINITY;
    tooLargeMessage = `The push is larger than this server accepts (${maxPushBytes ? formatBytes(maxPushBytes) : "no limit"}); push less at a time or ask an administrator to raise the limit`;
  }
  // Say so at once when the request announces its size (git's chunked uploads do not: those are counted as they arrive).
  const declared = Number(c.req.header("Content-Length"));
  if (encoding === "identity" && Number.isFinite(declared) && declared > maxBodyBytes) return plain(413, tooLargeMessage);
  return runGit(c, ctx, request, {
    service,
    advertise: false,
    body: c.req.raw.body,
    gunzip: encoding !== "identity",
    maxBodyBytes,
    tooLargeMessage,
    contentType: `application/x-git-${service}-result`,
  });
}

/** Registers the smart HTTP routes. */
export function registerGitHttp(app: App, ctx: AppContext) {
  app.get("/:owner/:repo/info/refs", (c) => infoRefs(c, ctx));
  app.post("/:owner/:repo/git-upload-pack", (c) => rpc(c, ctx, "upload-pack"));
  app.post("/:owner/:repo/git-receive-pack", (c) => rpc(c, ctx, "receive-pack"));
  app.all("/:owner/:repo/info/refs", () => plain(405, "Use GET", { Allow: "GET" }));
  app.all("/:owner/:repo/git-upload-pack", () => plain(405, "Use POST", { Allow: "POST" }));
  app.all("/:owner/:repo/git-receive-pack", () => plain(405, "Use POST", { Allow: "POST" }));
}
