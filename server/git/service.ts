/**
 * Runs git's transport services for an authenticated principal, for both git over HTTP (server/git/http.ts) and over
 * SSH (server/ssh). Authorization is decided here, once, with server/access.ts; push rules run in the pre-receive hook
 * through the push context registered by spawnGitService (see runtime.ts, receive.ts).
 */
import { atLeast } from "../../shared/roles";
import { type Principal, repoAccess } from "../access";
import type { AppContext } from "../http";
import type { RepoRow } from "../repos-core";
import { getInstanceSettings } from "../settings-core";
import { gitLimiter, limitClient } from "./limits";
import { gitRuntime, type PushContext } from "./runtime";

export type GitService = "upload-pack" | "receive-pack" | "upload-archive";

export interface GitServiceRequest {
  repo: RepoRow;
  /** A user (with token scopes, if any) or a deploy key. */
  principal: Principal;
  service: GitService;
  transport: "http" | "ssh";
  /** Value for GIT_PROTOCOL (e.g. "version=2"), from the Git-Protocol header or the SSH env request. */
  gitProtocol?: string | null;
  /** The client's address: what anonymous requests are counted by (see limits.ts), and recorded in the audit log. */
  remoteAddress?: string | null;
  /** The access token the request authenticated with (HTTP), for the audit log of risky pushes. */
  tokenId?: string | null;
  /** The SSH key the connection authenticated with (SSH; a deploy key is the principal itself), for the audit log. */
  sshKeyId?: string | null;
}

export type GitServiceAuthorization =
  | { ok: true }
  /**
   * 401: anonymous and not allowed (HTTP asks for credentials); 403: may read but not push (or lacks the write scope);
   * 404: the principal cannot read the repository. `message` is safe to show to the client.
   */
  | { ok: false; status: 401 | 403 | 404; message: string }
  /**
   * 503: allowed, but the server (or this client) already runs as many git processes as GIT_MAX_CONCURRENCY and
   * GIT_MAX_CONCURRENCY_PER_CLIENT allow (see limits.ts); asking again in `retryAfter` seconds may work. HTTP answers 503
   * with Retry-After, SSH prints `message` on stderr and exits with status 1. `message` is safe to show to the client.
   */
  | { ok: false; status: 503; message: string; retryAfter: number };

/**
 * Whether the principal may run the service on the repository:
 * - fetch and archive need read: anonymous callers only for public repositories (and only while public repositories
 *   are allowed), signed-in users for internal ones, members for private ones;
 * - push needs write (a deploy key that is not read-only, a user with the write role or better), the `write` scope for
 *   token-authenticated users, and a repository that is not archived. Anonymous callers are asked to sign in.
 * Callers who cannot read the repository never learn that it exists: anonymous callers are asked for credentials (401,
 * also when the repository does not exist), signed-in ones get 404.
 * Only a request that is allowed is told that the server is busy (503): see limits.ts. The slot itself is taken by
 * spawnGitService, which the caller runs right after this without waiting in between.
 */
export function authorizeGitService(ctx: AppContext, request: GitServiceRequest): GitServiceAuthorization {
  const { repo, principal, service } = request;
  const pushing = service === "receive-pack";
  if (principal.kind === "anonymous" && pushing) return unreadable(principal, service);
  const access = repoAccess(ctx.db, principal, repo);
  if (access.level === null) return unreadable(principal, service);
  if (principal.kind === "user" && principal.scopes) {
    const scope = pushing ? "write" : "read";
    if (!principal.scopes.includes(scope)) {
      return { ok: false, status: 403, message: `This access token lacks the ${scope} scope: create a token with the ${scope} scope to ${pushing ? "push" : "fetch"}` };
    }
  }
  if (pushing) {
    if (repo.archived_at) return { ok: false, status: 403, message: "This repository is archived and read-only" };
    if (!atLeast(access.level, "write")) {
      return {
        ok: false,
        status: 403,
        message: principal.kind === "deploy_key" ? "This deploy key is read-only" : `You need write access to push to this repository (your access: ${access.level})`,
      };
    }
  }
  const busy = gitLimiter(ctx).peek(limitClient(principal, request.remoteAddress), describeRequest(request));
  if (busy) return { ok: false, status: 503, message: busy.message, retryAfter: busy.retryAfterSeconds };
  return { ok: true };
}

/** What a log line says about a request: the service, the transport and the repository (no names, no credentials). */
function describeRequest(request: GitServiceRequest): string {
  return `${request.service} over ${request.transport} of repository ${request.repo.id}`;
}

/**
 * The answer for a repository the principal cannot use because it cannot read it (or, for anonymous callers pushing,
 * because pushing needs an account): anonymous callers are asked to sign in, signed-in ones are told it does not exist.
 * Also what callers answer for a repository that does not exist, so the two cases look the same.
 */
export function unreadable(principal: Principal, service: GitService): GitServiceAuthorization {
  if (principal.kind !== "anonymous") return { ok: false, status: 404, message: "Repository not found" };
  return {
    ok: false,
    status: 401,
    message: service === "receive-pack" ? "Authentication required: pushing needs an account; use a personal access token as the password" : "Authentication required: use your handle and a personal access token as the password",
  };
}

export interface SpawnedGitService {
  /**
   * The git process; stdin/stdout/stderr are pipes the caller connects to the client. Git can end while the client is
   * still sending (a refused push, an oversize pack): writing to `proc.stdin` then fails with EPIPE, as a thrown error
   * or as a rejected promise from `write()`, `flush()` or `end()`. Await each of them inside try/catch (as the HTTP
   * transport's `pumpBody` does); a rejection nobody handles ends the whole Bun process.
   */
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  /** Resolves with git's exit code once the process ended and post-push processing (if any) finished. */
  done: Promise<number>;
  /**
   * The client went away. Fetches and archives are stopped at once. A push is not torn down mid-update: git's input is
   * closed (an incomplete push fails by itself, nothing is changed), while a push that was received completely finishes
   * its ref updates and post-receive processing, so the repository, the database and the merge requests stay consistent;
   * only a push that is still running after a long grace period is killed. Keep reading (and discarding) stdout and
   * stderr until `done` resolves, or git may block writing to them.
   */
  kill(): void;
}

/** Protocol requests from clients are passed on only in the shape git itself sends: `version=2`, `version=2:object-format=sha1`… */
const GIT_PROTOCOL = /^[a-z0-9_.-]+(?:=[A-Za-z0-9_.-]*)?(?::[a-z0-9_.-]+(?:=[A-Za-z0-9_.-]*)?)*$/;

export function sanitizeGitProtocol(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length <= 128 && GIT_PROTOCOL.test(trimmed) ? trimmed : null;
}

/** How long a process gets to clean up after SIGTERM (git stops its own children then) before it is killed for good. */
const KILL_GRACE_MS = 5_000;
/** How long a push whose client went away may keep running (hooks, connectivity checks) before it is stopped. */
export const ABANDONED_PUSH_GRACE_MS = 10 * 60_000;

/**
 * Starts the service for an already authorized request. HTTP uses statelessRpc (and advertiseRefs for info/refs);
 * SSH runs the plain service. For a push, registers the push context the hooks need (its token and the hook socket go
 * to git in the environment) and releases it when the process ended; `done` resolves after the push's post-receive
 * processing (default branch, `push` event) finished. The caller must drain stdout and stderr.
 * Takes one of the server's git process slots (limits.ts) until the process ends; throws GitBusyError, with a message
 * that is safe to show to the client, when there is none for this client (authorizeGitService reports that first, as a
 * 503, so callers that authorize right before spawning only see it when something else slipped in between).
 */
export function spawnGitService(ctx: AppContext, request: GitServiceRequest, opts: { statelessRpc: boolean; advertiseRefs?: boolean }): SpawnedGitService {
  const { repo, service } = request;
  // The process limits come first: nothing is allocated for a request that is refused. Throws GitBusyError.
  const taken = gitLimiter(ctx).tryAcquire(limitClient(request.principal, request.remoteAddress), describeRequest(request));
  if (!("release" in taken)) throw taken;
  const slot = taken;
  const gitDir = ctx.repos.path(repo.id);
  const args: string[] = [service];
  if (opts.statelessRpc) args.push("--stateless-rpc");
  if (opts.advertiseRefs) args.push("--advertise-refs");
  args.push(gitDir);

  const config: Record<string, string> = {
    "uploadpack.allowFilter": "true",
    // A quiet phase (preparing a large pack, checking a large push) must not look like a hung connection.
    "uploadpack.keepAlive": "5",
    "receive.keepAlive": "5",
    "receive.fsckObjects": "true",
    // Branch rules are enforced by the pre-receive hook, not by git.
    "receive.denyNonFastForwards": "false",
    "receive.denyDeletes": "false",
  };
  const env: Record<string, string> = {};
  const protocol = sanitizeGitProtocol(request.gitProtocol);
  if (protocol) env.GIT_PROTOCOL = protocol;

  const runtime = gitRuntime(ctx);
  let push: PushContext | null = null;
  // Only a push needs the hooks (advertising refs runs none).
  if (service === "receive-pack" && !opts.advertiseRefs) {
    runtime.ensureStarted();
    // Only the server's hooks ever run, never anything inside the repository.
    config["core.hooksPath"] = runtime.hooksDir;
    push = runtime.register({
      repoId: repo.id,
      principal: request.principal,
      transport: request.transport,
      remoteAddress: request.remoteAddress,
      tokenId: request.tokenId,
      sshKeyId: request.sshKeyId,
    });
    env.GITMCP_PUSH_TOKEN = push.token;
    env.GITMCP_HOOK_SOCKET = runtime.socketPath;
    const { maxPushBytes } = getInstanceSettings(ctx.db);
    if (maxPushBytes) config["receive.maxInputSize"] = String(maxPushBytes);
  }

  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = ctx.repos.git.spawn(args, { cwd: gitDir, env, config });
  } catch (error) {
    slot.release();
    if (push) void runtime.release(push).catch(() => {});
    throw error;
  }

  const running = () => proc.exitCode === null && proc.signalCode === null;
  const signal = (name: "SIGTERM" | "SIGKILL") => {
    try {
      proc.kill(name);
    } catch {
      // it ended in the meantime
    }
  };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, action: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (running()) action();
    }, ms);
    timer.unref?.();
    timers.add(timer);
  };
  const terminate = () => {
    signal("SIGTERM");
    later(KILL_GRACE_MS, () => signal("SIGKILL"));
  };
  const kill = () => {
    if (!running()) return;
    if (service !== "receive-pack") return terminate();
    try {
      // Closing git's input can fail (it is gone already): a rejection nobody handles would end the process.
      void Promise.resolve(proc.stdin.end()).catch(() => {});
    } catch {
      // already closed
    }
    later(ABANDONED_PUSH_GRACE_MS, terminate);
  };
  const finish = async (code: number) => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    slot.release(); // the process is gone; the post-receive work below is not a git process
    if (push) await runtime.release(push);
    return code;
  };
  const done = proc.exited.then(finish, () => finish(1));
  return { proc, done, kill };
}
