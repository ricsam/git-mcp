/**
 * The SSH server: git over SSH with public-key authentication (ssh2, in-process).
 *
 * - Clients authenticate with a key registered as a user's SSH key or as a repository's deploy key; any user name
 *   works. Passwords, keyboard-interactive and host-based authentication do not exist here.
 * - A connection may run git-upload-pack, git-receive-pack and git-upload-archive (see exec.ts); a shell request gets a
 *   greeting and exit status 1. Terminals, subsystems (sftp), port forwarding, X11 and agent forwarding are refused.
 * - Limits: time to authenticate, failed attempts, idle time, open connections (and unauthenticated ones), sessions
 *   per connection. See SshServerOptions.
 */
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { type AuthContext, type Connection, type ClientInfo, Server, type Session, utils } from "ssh2";
import { PRODUCT_NAME } from "../../shared/brand";
import type { AppContext } from "../http";
import { type ExecEnvironment, guard, handleExec, refuse, type RunningCommand } from "./exec";
import { identityName, type Identity, matchKey } from "./identity";
import { touchKey } from "./keys";
import { loadHostKeys } from "./host-keys";

export interface SshServerOptions {
  /** Time a client has to finish authenticating, from the moment it connects. Default 30 s. */
  handshakeTimeoutMs?: number;
  /** An authenticated connection without any traffic for this long is closed. Default 10 minutes. */
  idleTimeoutMs?: number;
  /** Failed authentication attempts before the connection is dropped (clients with many keys try each). Default 10. */
  maxAuthAttempts?: number;
  /** Open connections; further ones are dropped at once. Default 200. */
  maxConnections?: number;
  /** Connections that have not authenticated yet. Default 50. */
  maxUnauthenticated?: number;
  /** Connections from one address that have not authenticated yet (one client holding connections open cannot lock the others out). Default 20. */
  maxUnauthenticatedPerAddress?: number;
  /** Sessions (channels) open at once on one connection. Default 10. */
  maxSessionsPerConnection?: number;
  /** On shutdown, how long running git commands get to finish before they are killed. Default 5 s. */
  shutdownGraceMs?: number;
  /** Where log lines go (never key material). Default: the console, except in tests. */
  log?: (message: string) => void;
}

export interface RunningSshServer {
  host: string;
  /** The port actually bound (the configured port 0 picks a free one). */
  port: number;
  /** Open connections, authenticated or not. */
  connectionCount(): number;
  /** Stops listening, lets running commands finish for a moment, then disconnects everyone. */
  stop(): Promise<void>;
}

const DEFAULTS = {
  handshakeTimeoutMs: 30_000,
  idleTimeoutMs: 10 * 60_000,
  maxAuthAttempts: 10,
  maxConnections: 200,
  maxUnauthenticated: 50,
  maxUnauthenticatedPerAddress: 20,
  maxSessionsPerConnection: 10,
  shutdownGraceMs: 5_000,
};

/** How often the SSH layer pings an authenticated client, and how many unanswered pings end the connection. */
const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_COUNT_MAX = 4;
/** A disconnecting connection that does not close by itself is cut after this long. */
const CLOSE_GRACE_MS = 1_000;

const IDENT = "git-mcp";

/** The signature algorithm names RSA keys sign with (RFC 8332), by the hash ssh2 reports. */
const RSA_SHA2: Record<string, string> = { sha256: "rsa-sha2-256", sha512: "rsa-sha2-512" };

/**
 * Answers a public-key query ("would this key be accepted?") with USERAUTH_PK_OK. RFC 4252 says the answer echoes the
 * algorithm name from the request, but ssh2 1.17 replies with the key's type: for RSA keys "ssh-rsa" instead of the
 * requested "rsa-sha2-256"/"rsa-sha2-512". OpenSSH 10 checks that name against its accepted algorithms (where
 * "ssh-rsa" no longer is) and gives up on the key, so RSA keys could not sign in. Restore the requested name first.
 */
export function acceptQuery(auth: { key: { algo: string }; hashAlgo?: string; accept(): void }) {
  if (auth.key.algo === "ssh-rsa" && auth.hashAlgo && RSA_SHA2[auth.hashAlgo]) auth.key.algo = RSA_SHA2[auth.hashAlgo]!;
  auth.accept();
}

interface Conn {
  id: number;
  /** remoteAddress|remotePort, how ssh2's connection event is matched to the socket. */
  key: string;
  /** Still counted as not signed in. */
  pending: boolean;
  address: string;
  socket: Socket;
  remote: string;
  client: Connection | null;
  identity: Identity | null;
  name: string;
  failures: number;
  sessions: number;
  commands: Set<RunningCommand>;
  openedAt: number;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closing: boolean;
}

const noop = () => {};

function quietInTests(): (message: string) => void {
  return process.env.NODE_ENV === "test" ? noop : (message) => console.log(`ssh: ${message}`);
}

/** Starts the SSH server on ctx.config.ssh's address. Rejects when it cannot listen or the host keys are unusable. */
export async function startSshServer(ctx: AppContext, options: SshServerOptions = {}): Promise<RunningSshServer> {
  const config = ctx.config.ssh;
  if (!config) throw new Error("SSH is disabled (SSH_ENABLED=false)");
  const limits: typeof DEFAULTS = { ...DEFAULTS };
  for (const name of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) if (options[name] !== undefined) limits[name] = options[name]!;
  const log = options.log ?? quietInTests();
  const hostKeys = loadHostKeys(config.hostKeyDir);

  const records = new Set<Conn>();
  const byEndpoint = new Map<string, Conn>();
  let unauthenticated = 0;
  const unauthenticatedBy = new Map<string, number>();
  let nextId = 0;
  let stopping = false;

  const ssh = new Server({ hostKeys: hostKeys.map((key) => key.privateKey), ident: IDENT, keepaliveInterval: KEEPALIVE_INTERVAL_MS, keepaliveCountMax: KEEPALIVE_COUNT_MAX }, (client, info) => attach(client, info));

  ssh.on("error", noop);

  function endpoint(host: string | undefined, port: number | undefined) {
    return `${host}|${port}`;
  }

  /** Ends the connection politely, and for good a moment later. */
  function disconnect(record: Conn) {
    if (record.closing) return;
    record.closing = true;
    try {
      record.client?.end();
    } catch {
      // already closed
    }
    const timer = setTimeout(() => record.socket.destroy(), CLOSE_GRACE_MS);
    timer.unref?.();
    record.socket.once("close", () => clearTimeout(timer));
  }

  /** The connection is no longer waiting to sign in (it did, or it is gone). */
  function settle(record: Conn) {
    if (!record.pending) return;
    record.pending = false;
    unauthenticated--;
    const left = (unauthenticatedBy.get(record.address) ?? 1) - 1;
    if (left > 0) unauthenticatedBy.set(record.address, left);
    else unauthenticatedBy.delete(record.address);
  }

  function touch(record: Conn) {
    record.idleTimer?.refresh();
  }

  function released(record: Conn) {
    if (record.handshakeTimer) clearTimeout(record.handshakeTimer);
    if (record.idleTimer) clearTimeout(record.idleTimer);
    record.handshakeTimer = record.idleTimer = null;
  }

  function closed(record: Conn) {
    if (!records.delete(record)) return;
    byEndpoint.delete(record.key);
    settle(record);
    released(record);
    for (const command of record.commands) command.kill();
    const seconds = ((Date.now() - record.openedAt) / 1000).toFixed(1);
    if (record.identity) log(`${record.name} disconnected from ${record.remote} after ${seconds}s`);
    else log(`connection from ${record.remote} closed without signing in (${record.failures} failed attempt${record.failures === 1 ? "" : "s"}, ${seconds}s)`);
  }

  const listener: NetServer = createServer((socket) => {
    socket.on("error", noop);
    const address = socket.remoteAddress ?? "unknown";
    if (stopping || records.size >= limits.maxConnections || unauthenticated >= limits.maxUnauthenticated || (unauthenticatedBy.get(address) ?? 0) >= limits.maxUnauthenticatedPerAddress) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    const key = endpoint(socket.remoteAddress, socket.remotePort);
    const record: Conn = {
      id: ++nextId,
      key,
      pending: true,
      address,
      socket,
      remote: socket.remoteAddress ?? "unknown",
      client: null,
      identity: null,
      name: "unauthenticated",
      failures: 0,
      sessions: 0,
      commands: new Set(),
      openedAt: Date.now(),
      handshakeTimer: null,
      idleTimer: null,
      closing: false,
    };
    records.add(record);
    unauthenticated++;
    unauthenticatedBy.set(address, (unauthenticatedBy.get(address) ?? 0) + 1);
    byEndpoint.set(key, record);
    // From the first byte on: a client that connects and says nothing, or never finishes signing in, is cut off.
    record.handshakeTimer = setTimeout(() => {
      log(`connection from ${record.remote} did not sign in within ${Math.round(limits.handshakeTimeoutMs / 1000)}s`);
      socket.destroy();
    }, limits.handshakeTimeoutMs);
    socket.once("close", () => closed(record));
    ssh.injectSocket(socket);
  });

  function attach(client: Connection, info: ClientInfo) {
    const record = byEndpoint.get(endpoint(info.ip, info.port));
    if (!record) {
      client.on("error", noop);
      client.end();
      return;
    }
    record.client = client;
    // Protocol errors (a client that vanishes, bad packets, no common algorithm) end the connection; they are not news.
    client.on("error", noop);

    const reject = (auth: AuthContext, counted = true) => {
      if (counted) record.failures++;
      auth.reject(["publickey"]);
      if (counted && record.failures >= limits.maxAuthAttempts) disconnect(record);
    };

    client.on("authentication", (auth) => {
      try {
        if (auth.method === "none") return reject(auth, false); // how clients ask which methods exist
        if (auth.method !== "publickey") return reject(auth);
        const match = matchKey(ctx.db, auth);
        if (!match) return reject(auth);
        // Without a signature the client only asks whether this key would be accepted.
        if (!auth.signature || !auth.blob) return acceptQuery(auth);
        const parsed = utils.parseKey(match.row.public_key);
        const key = Array.isArray(parsed) ? parsed[0] : parsed;
        if (!key || key instanceof Error || key.verify(auth.blob, auth.signature, auth.hashAlgo) !== true) return reject(auth);
        touchKey(ctx.db, match.table, match.row);
        record.identity = match.identity;
        auth.accept();
      } catch (error) {
        log(`authentication error for ${record.remote}: ${(error as Error).message}`);
        reject(auth);
      }
    });

    client.on("ready", () => {
      if (!record.identity) return; // cannot happen: ssh2 only reports ready after accept()
      settle(record);
      if (record.handshakeTimer) clearTimeout(record.handshakeTimer);
      record.handshakeTimer = null;
      record.name = identityName(ctx.db, record.identity);
      log(`${record.name} signed in from ${record.remote} (${record.identity.kind === "user" ? "SSH key" : "deploy key"} ${record.identity.keyId})`);
      record.idleTimer = setTimeout(() => {
        log(`${record.name} from ${record.remote} was idle for ${Math.round(limits.idleTimeoutMs / 1000)}s: disconnecting`);
        disconnect(record);
      }, limits.idleTimeoutMs);
      client.on("session", (accept, rejectSession) => {
        if (stopping || record.sessions >= limits.maxSessionsPerConnection) return rejectSession();
        const session = accept();
        record.sessions++;
        touch(record);
        let counted = true;
        session.on("close", () => {
          if (counted) record.sessions--;
          counted = false;
        });
        serve(record, session);
      });
    });
  }

  function serve(record: Conn, session: Session) {
    let gitProtocol: string | null = null;

    session.on("env", (accept, rejectEnv, info) => {
      // Only what git itself sends: the protocol version to speak. Everything else (LANG, LC_*) is ignored.
      if (info.key === "GIT_PROTOCOL" && info.val.length <= 256) {
        gitProtocol = info.val;
        accept?.();
      } else rejectEnv?.();
    });

    session.on("shell", (accept) => {
      const channel = accept();
      if (!channel) return;
      guard(channel);
      touch(record);
      const identity = record.identity!;
      const message = `Hi ${identityName(ctx.db, identity)}! You've successfully authenticated, but ${PRODUCT_NAME} does not provide shell access.`;
      refuse(channel, message);
    });

    session.on("exec", (accept, _reject, info) => {
      const channel = accept();
      if (!channel) return;
      touch(record);
      const environment: ExecEnvironment = {
        ctx,
        identity: record.identity!,
        name: record.name,
        remoteAddress: record.socket.remoteAddress ?? null,
        gitProtocol,
        commands: record.commands,
        stopping: () => stopping,
        activity: () => touch(record),
        log,
      };
      handleExec(environment, channel, info.command)
        .catch((error) => {
          log(`${record.name}: command failed: ${(error as Error).message}`);
          refuse(channel, "Internal error");
        })
        .finally(() => {
          if (stopping && record.commands.size === 0) disconnect(record);
        });
    });
    // pty, x11, auth-agent, sftp and other subsystems, window changes and signals have no handler: ssh2 refuses them.
  }

  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen({ host: config.listenHost, port: config.listenPort }, () => {
      listener.off("error", reject);
      resolve();
    });
  }).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`The SSH server could not listen on ${config.listenHost}:${config.listenPort}: ${error.code === "EADDRINUSE" ? "address already in use" : error.message}`);
  });
  listener.on("error", (error) => log(`listener error: ${error.message}`));
  const address = listener.address();
  const port = typeof address === "object" && address ? address.port : config.listenPort;
  let stopped: Promise<void> | null = null;

  return {
    host: config.listenHost,
    port,
    connectionCount: () => records.size,
    stop() {
      stopped ??= (async () => {
        stopping = true;
        listener.close();
        for (const record of records) if (record.commands.size === 0) disconnect(record);
        const deadline = Date.now() + limits.shutdownGraceMs;
        while (records.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
        for (const record of records) {
          for (const command of record.commands) command.kill();
          record.socket.destroy();
        }
        const settle = Date.now() + 1_000;
        while (records.size && Date.now() < settle) await new Promise((resolve) => setTimeout(resolve, 10));
      })();
      return stopped;
    },
  };
}
