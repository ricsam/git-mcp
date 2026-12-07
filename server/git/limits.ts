/**
 * How many git transport processes run at once. Every `git upload-pack`, `receive-pack` and `upload-archive` the service
 * runner starts (clone, fetch, push and archive, over HTTP and over SSH, and the short `info/refs` advertisements)
 * takes one slot, given back when the process ends. A request that finds no room is refused at once (HTTP 503 with
 * `Retry-After`; SSH: a message on stderr and exit status 1) instead of waiting in a queue, so an overloaded server
 * still answers quickly and a flood cannot pile up work. The hook callbacks of a push are the push's own work and are
 * not counted.
 *
 * Three limits, all in memory (the server is one process):
 * - the server: GIT_MAX_CONCURRENCY processes in total (default 32);
 * - one client: GIT_MAX_CONCURRENCY_PER_CLIENT (default 8). A client is the signed-in user or the deploy key; anonymous
 *   requests are counted per remote address (an IPv6 address by its /64 network), so one address cannot take every slot;
 * - anonymous requests together: at most three quarters of the slots, so a flood of anonymous clones of public
 *   repositories cannot lock signed-in people out.
 */
import type { Principal } from "../access";
import type { AppContext } from "../http";

export const RETRY_AFTER_SECONDS = 5;
/** Refusals are logged at most once per scope in this time (a flood must not flood the log); the rest are counted. */
const LOG_INTERVAL_MS = 10_000;
export const DEFAULT_MAX_CONCURRENCY = 32;
export const DEFAULT_MAX_CONCURRENCY_PER_CLIENT = 8;

export type BusyScope = "server" | "anonymous" | "client";

/** A request refused because the server (or the client) already runs as many git processes as allowed. */
export class GitBusyError extends Error {
  readonly retryAfterSeconds = RETRY_AFTER_SECONDS;
  constructor(
    /** Safe to show to the client. */
    message: string,
    readonly scope: BusyScope,
    /** For the log: the numbers behind the refusal. Never shown to clients. */
    readonly detail: string,
  ) {
    super(message);
    this.name = "GitBusyError";
  }
}

/** Who a process is counted for. */
export interface LimitClient {
  key: string;
  anonymous: boolean;
  /** For logs: no secrets, only IDs and addresses. */
  label: string;
}

/** A taken slot. */
export interface GitSlot {
  /** Gives the slot back (idempotent). */
  release(): void;
}

/** The first four groups of an IPv6 address (its /64 network) as "2001:db8:0:1::/64"; null when the address does not parse. */
function ipv6Network(address: string): string | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string): string[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: string[] = [];
    for (const [index, group] of groups.entries()) {
      if (group.includes(".")) {
        // An embedded IPv4 address, only at the end, stands for two groups.
        const octets = group.split(".").map(Number);
        if (index !== groups.length - 1 || octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
        out.push(((octets[0]! << 8) | octets[1]!).toString(16), ((octets[2]! << 8) | octets[3]!).toString(16));
      } else if (/^[0-9a-f]{1,4}$/.test(group)) out.push(group.replace(/^0+(?=.)/, ""));
      else return null;
    }
    return out;
  };
  const head = groupsOf(halves[0]!);
  const tail = halves.length === 2 ? groupsOf(halves[1]!) : [];
  if (!head || !tail) return null;
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null; // "::" stands for at least one group
    groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  } else groups = head;
  return groups.length === 8 ? `${groups.slice(0, 4).join(":")}::/64` : null;
}

/**
 * What counts as one client address: an IPv4 address as it is, an IPv4-mapped IPv6 address as the IPv4 address, any
 * other IPv6 address by its /64 network (a single subscriber usually owns a whole /64, so addresses within it are one
 * client). "unknown" when there is none.
 */
export function addressKey(address: string | null | undefined): string {
  let value = (address ?? "").trim().toLowerCase().slice(0, 64);
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  if (!value) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return mapped[1]!;
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (hexMapped) {
    const high = Number.parseInt(hexMapped[1]!, 16);
    const low = Number.parseInt(hexMapped[2]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  if (!value.includes(":")) return value;
  return ipv6Network(value) ?? value;
}

/** The client a request is counted for: the signed-in user, the deploy key, or (anonymous) the remote address. */
export function limitClient(principal: Principal, remoteAddress: string | null | undefined): LimitClient {
  if (principal.kind === "user") return { key: `user:${principal.user.id}`, anonymous: false, label: `user ${principal.user.id}` };
  if (principal.kind === "deploy_key") return { key: `key:${principal.keyId}`, anonymous: false, label: `deploy key ${principal.keyId}` };
  const address = addressKey(remoteAddress);
  return { key: `address:${address}`, anonymous: true, label: `anonymous client ${address}` };
}

export interface GitLimiterOptions {
  /** Most processes in total. */
  max: number;
  /** Most processes of one client (at most `max`). */
  perClient: number;
  /** Where refusals are logged (default: console.warn). */
  log?: (message: string) => void;
  /** The clock for the log throttle (tests). */
  now?: () => number;
}

export class GitLimiter {
  readonly max: number;
  readonly maxPerClient: number;
  /**
   * What anonymous requests may use together: three quarters of the slots, rounded down, and never all of them: with two
   * slots or more at least one stays for signed-in users (QA API-003). A single slot cannot be reserved, so it is shared.
   */
  readonly maxAnonymous: number;
  private total = 0;
  private anonymous = 0;
  private readonly perClient = new Map<string, number>();
  private readonly lastLogged = new Map<BusyScope, { at: number; suppressed: number }>();
  private readonly log: (message: string) => void;
  private readonly clock: () => number;

  constructor(options: GitLimiterOptions) {
    this.max = Math.max(1, Math.floor(options.max));
    this.maxPerClient = Math.max(1, Math.min(Math.floor(options.perClient), this.max));
    this.maxAnonymous = this.max === 1 ? 1 : this.max - Math.max(1, Math.floor(this.max / 4));
    this.log = options.log ?? ((message) => console.warn(message));
    this.clock = options.now ?? Date.now;
  }

  /** Processes running now. */
  get active(): number {
    return this.total;
  }

  /** Processes of one client running now. */
  activeFor(client: LimitClient): number {
    return this.perClient.get(client.key) ?? 0;
  }

  /** Clients with a process running (never more than the processes themselves). */
  get clients(): number {
    return this.perClient.size;
  }

  /** Why a process of this client cannot start now, or null. The client's own limit comes first: it is the one the client can act on. */
  private refusal(client: LimitClient): GitBusyError | null {
    const own = this.activeFor(client);
    if (own >= this.maxPerClient) {
      const message = client.anonymous
        ? `Too many git operations are running from your address (at most ${this.maxPerClient} at once without signing in). Wait for one to finish and try again, or sign in with a personal access token.`
        : `You already have ${own} git operations running, the most the server allows at once. Wait for one to finish and try again.`;
      return new GitBusyError(message, "client", `${client.label} runs ${own} of at most ${this.maxPerClient} (GIT_MAX_CONCURRENCY_PER_CLIENT)`);
    }
    if (this.total >= this.max) {
      return new GitBusyError("The server is busy: too many git operations are running at once. Try again in a few seconds.", "server", `the server runs ${this.total} of at most ${this.max} (GIT_MAX_CONCURRENCY)`);
    }
    if (client.anonymous && this.anonymous >= this.maxAnonymous) {
      return new GitBusyError(
        "The server is busy with anonymous requests. Try again in a few seconds, or sign in with a personal access token.",
        "anonymous",
        `anonymous requests run ${this.anonymous} of at most ${this.maxAnonymous}, the rest of the ${this.max} slots are kept for signed-in users`,
      );
    }
    return null;
  }

  private noted(error: GitBusyError, what: string): GitBusyError {
    const now = this.clock();
    const entry = this.lastLogged.get(error.scope) ?? { at: Number.NEGATIVE_INFINITY, suppressed: 0 };
    if (now - entry.at < LOG_INTERVAL_MS) {
      entry.suppressed++;
      this.lastLogged.set(error.scope, entry);
      return error;
    }
    const more = entry.suppressed ? ` (${entry.suppressed} more refused since the last message)` : "";
    this.lastLogged.set(error.scope, { at: now, suppressed: 0 });
    this.log(`git: refused ${what} with 503: ${error.detail}${more}`);
    return error;
  }

  /** Whether a process of this client could start now: null, or the refusal (logged). Takes no slot. */
  peek(client: LimitClient, what: string): GitBusyError | null {
    const error = this.refusal(client);
    return error ? this.noted(error, what) : null;
  }

  /** Takes a slot for the client: the slot, or the refusal (logged). */
  tryAcquire(client: LimitClient, what: string): GitSlot | GitBusyError {
    const error = this.refusal(client);
    if (error) return this.noted(error, what);
    this.total++;
    if (client.anonymous) this.anonymous++;
    this.perClient.set(client.key, this.activeFor(client) + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.total--;
        if (client.anonymous) this.anonymous--;
        const left = this.activeFor(client) - 1;
        if (left > 0) this.perClient.set(client.key, left);
        else this.perClient.delete(client.key);
      },
    };
  }
}

const limiters = new WeakMap<AppContext, GitLimiter>();

/** The limiter of a context, configured by GIT_MAX_CONCURRENCY and GIT_MAX_CONCURRENCY_PER_CLIENT. */
export function gitLimiter(ctx: AppContext): GitLimiter {
  let limiter = limiters.get(ctx);
  if (!limiter) {
    limiter = new GitLimiter({ max: ctx.config.gitMaxConcurrency ?? DEFAULT_MAX_CONCURRENCY, perClient: ctx.config.gitMaxConcurrencyPerClient ?? DEFAULT_MAX_CONCURRENCY_PER_CLIENT });
    limiters.set(ctx, limiter);
  }
  return limiter;
}
