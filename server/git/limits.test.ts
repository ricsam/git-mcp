/**
 * The limits on git processes: slots, the per-client and anonymous shares, refusal messages, the throttled log, client
 * identification (IPv6 networks), and the configuration values.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import { addressKey, GitBusyError, type GitSlot, GitLimiter, type GitLimiterOptions, type LimitClient, limitClient, RETRY_AFTER_SECONDS } from "./limits";

const user = (id: string): LimitClient => ({ key: `user:${id}`, anonymous: false, label: `user ${id}` });
const anonymous = (address: string) => limitClient({ kind: "anonymous" }, address);

/** A limiter that records its log lines. */
function limiter(options: Partial<GitLimiterOptions> & { max: number; perClient: number }) {
  const lines: string[] = [];
  return { limiter: new GitLimiter({ log: (line) => void lines.push(line), ...options }), lines };
}

/** Takes a slot or fails the test with the refusal. */
function take(l: GitLimiter, client: LimitClient, what = "a test"): GitSlot {
  const result = l.tryAcquire(client, what);
  if (result instanceof GitBusyError) throw new Error(`refused: ${result.message}`);
  return result;
}

function refusal(l: GitLimiter, client: LimitClient, what = "a test"): GitBusyError {
  const result = l.tryAcquire(client, what);
  if (!(result instanceof GitBusyError)) throw new Error("expected a refusal");
  return result;
}

describe("slots", () => {
  test("a full server refuses at once, naming the server; releasing a slot makes room", () => {
    const { limiter: l } = limiter({ max: 3, perClient: 3 });
    const slots = [take(l, user("a")), take(l, user("b")), take(l, user("c"))];
    expect(l.active).toBe(3);
    const error = refusal(l, user("d"));
    expect(error).toBeInstanceOf(GitBusyError);
    expect(error.scope).toBe("server");
    expect(error.retryAfterSeconds).toBe(RETRY_AFTER_SECONDS);
    expect(error.message).toBe("The server is busy: too many git operations are running at once. Try again in a few seconds.");
    slots[1]!.release();
    expect(l.active).toBe(2);
    take(l, user("d"));
    expect(l.active).toBe(3);
  });

  test("releasing twice gives back one slot, not two", () => {
    const { limiter: l } = limiter({ max: 2, perClient: 2 });
    const first = take(l, user("a"));
    take(l, user("b"));
    first.release();
    first.release();
    expect(l.active).toBe(1);
    take(l, user("c"));
    expect(refusal(l, user("d")).scope).toBe("server");
  });

  test("peek reports what a request would meet and takes nothing", () => {
    const { limiter: l } = limiter({ max: 1, perClient: 1 });
    expect(l.peek(user("a"), "a test")).toBeNull();
    expect(l.active).toBe(0);
    const slot = take(l, user("a"));
    expect(l.peek(user("b"), "a test")?.scope).toBe("server");
    expect(l.peek(user("a"), "a test")?.scope).toBe("client");
    expect(l.active).toBe(1);
    slot.release();
    expect(l.peek(user("b"), "a test")).toBeNull();
  });

  test("everything is given back: no counters or client entries are left behind", () => {
    const { limiter: l } = limiter({ max: 20, perClient: 5 });
    const slots: GitSlot[] = [];
    for (let i = 0; i < 20; i++) slots.push(take(l, i % 4 === 0 ? anonymous(`198.51.100.${i}`) : user(`u${i % 5}`)));
    expect(l.active).toBe(20);
    expect(l.clients).toBeGreaterThan(0);
    for (const slot of slots.reverse()) slot.release();
    expect(l.active).toBe(0);
    expect(l.clients).toBe(0);
    expect(l.peek(anonymous("198.51.100.0"), "a test")).toBeNull();
  });
});

describe("one client cannot take every slot", () => {
  test("a signed-in user is limited by their own count, others are not affected", () => {
    const { limiter: l } = limiter({ max: 10, perClient: 2 });
    const first = take(l, user("alice"));
    take(l, user("alice"));
    const error = refusal(l, user("alice"));
    expect(error.scope).toBe("client");
    expect(error.message).toBe("You already have 2 git operations running, the most the server allows at once. Wait for one to finish and try again.");
    take(l, user("bob"));
    first.release();
    take(l, user("alice"));
    expect(refusal(l, user("alice")).scope).toBe("client");
  });

  test("a deploy key is a client of its own", () => {
    const { limiter: l } = limiter({ max: 10, perClient: 1 });
    const key = limitClient({ kind: "deploy_key", keyId: "key-1", repoId: "repo", readOnly: true }, "203.0.113.5");
    take(l, key);
    expect(refusal(l, key).scope).toBe("client");
    take(l, limitClient({ kind: "deploy_key", keyId: "key-2", repoId: "repo", readOnly: true }, "203.0.113.5"));
  });

  test("anonymous requests are counted per address, not per person: the message says what to do", () => {
    const { limiter: l } = limiter({ max: 20, perClient: 2 });
    take(l, anonymous("203.0.113.9"));
    take(l, anonymous("203.0.113.9"));
    const error = refusal(l, anonymous("203.0.113.9"));
    expect(error.scope).toBe("client");
    expect(error.message).toBe("Too many git operations are running from your address (at most 2 at once without signing in). Wait for one to finish and try again, or sign in with a personal access token.");
    take(l, anonymous("203.0.113.10"));
    // Signing in makes the person a client of their own, whatever the address.
    take(l, user("alice"));
    take(l, user("alice"));
  });

  test("the per-client limit cannot exceed the server's, and both are at least 1", () => {
    expect(limiter({ max: 3, perClient: 50 }).limiter.maxPerClient).toBe(3);
    expect(limiter({ max: 0, perClient: 0 }).limiter.max).toBe(1);
    expect(limiter({ max: 0, perClient: 0 }).limiter.maxPerClient).toBe(1);
    const { limiter: l } = limiter({ max: 3, perClient: 50 });
    take(l, user("a"));
    take(l, user("a"));
    take(l, user("a"));
    expect(refusal(l, user("a")).scope).toBe("client");
  });

  test("the client's own limit is what a client is told, even when the server is full as well", () => {
    const { limiter: l } = limiter({ max: 2, perClient: 2 });
    take(l, user("a"));
    take(l, user("a"));
    expect(refusal(l, user("a")).scope).toBe("client");
    expect(refusal(l, user("b")).scope).toBe("server");
  });
});

describe("anonymous requests cannot lock signed-in people out", () => {
  test("they share three quarters of the slots; the rest (at least one slot from two up) stays for signed-in users", () => {
    const cases: [number, number][] = [[1, 1], [2, 1], [3, 2], [4, 3], [5, 4], [7, 6], [8, 6], [32, 24], [1000, 750]];
    for (const [max, anonymousMax] of cases) expect([max, limiter({ max, perClient: max }).limiter.maxAnonymous]).toEqual([max, anonymousMax]);
  });

  test("with 2 slots: anonymous clients from different addresses cannot take both (QA API-003)", () => {
    const { limiter: l } = limiter({ max: 2, perClient: 2 });
    take(l, anonymous("203.0.113.1"));
    expect(refusal(l, anonymous("203.0.113.2")).scope).toBe("anonymous");
    take(l, user("alice"));
    expect(l.active).toBe(2);
  });

  test("with 8 slots: six anonymous clients fill their share, signed-in users still have two", () => {
    const { limiter: l } = limiter({ max: 8, perClient: 8 });
    for (let i = 1; i <= 6; i++) take(l, anonymous(`198.51.100.${i}`));
    const error = refusal(l, anonymous("198.51.100.7"));
    expect(error.scope).toBe("anonymous");
    expect(error.message).toBe("The server is busy with anonymous requests. Try again in a few seconds, or sign in with a personal access token.");
    take(l, user("alice"));
    take(l, user("bob"));
    expect(l.active).toBe(8);
    expect(refusal(l, user("carol")).scope).toBe("server");
    // An anonymous request that meets a completely full server is told so, not about its share.
    expect(refusal(l, anonymous("198.51.100.8")).scope).toBe("server");
  });

  test("anonymous slots are given back to the share", () => {
    const { limiter: l } = limiter({ max: 4, perClient: 4 });
    const slots = [1, 2, 3].map((i) => take(l, anonymous(`192.0.2.${i}`)));
    expect(refusal(l, anonymous("192.0.2.4")).scope).toBe("anonymous");
    slots[0]!.release();
    take(l, anonymous("192.0.2.4"));
  });
});

describe("the log", () => {
  test("a refusal is logged with its numbers and the setting to change; a flood is logged once per interval", () => {
    let now = 1_000_000;
    const { limiter: l, lines } = limiter({ max: 1, perClient: 1, now: () => now });
    take(l, user("alice"));
    refusal(l, user("bob"), "upload-pack over http of repository r1");
    expect(lines).toEqual(["git: refused upload-pack over http of repository r1 with 503: the server runs 1 of at most 1 (GIT_MAX_CONCURRENCY)"]);
    for (let i = 0; i < 25; i++) {
      now += 100;
      refusal(l, user("bob"), "upload-pack over http of repository r1");
    }
    expect(lines).toHaveLength(1);
    now += 10_000;
    refusal(l, user("bob"), "receive-pack over ssh of repository r2");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("git: refused receive-pack over ssh of repository r2 with 503: the server runs 1 of at most 1 (GIT_MAX_CONCURRENCY) (25 more refused since the last message)");
    now += 1_000;
    refusal(l, user("bob"));
    expect(lines).toHaveLength(2);
  });

  test("each kind of refusal has its own throttle, and peek logs like an acquire", () => {
    const now = 5_000_000;
    const { limiter: l, lines } = limiter({ max: 4, perClient: 1, now: () => now });
    take(l, user("alice"));
    refusal(l, user("alice"));
    expect(l.peek(user("alice"), "a push")).not.toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("user alice runs 1 of at most 1 (GIT_MAX_CONCURRENCY_PER_CLIENT)");
    for (let i = 1; i <= 3; i++) take(l, anonymous(`192.0.2.${i}`));
    refusal(l, user("bob"));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("the server runs 4 of at most 4 (GIT_MAX_CONCURRENCY)");
  });

  test("log lines hold IDs and addresses, never credentials", () => {
    const { limiter: l, lines } = limiter({ max: 1, perClient: 1 });
    take(l, anonymous("203.0.113.77"));
    refusal(l, anonymous("203.0.113.77"), "upload-pack over http of repository r1");
    expect(lines.join("\n")).toContain("anonymous client 203.0.113.77");
    expect(lines.join("\n")).not.toMatch(/gmp_|gmo_|password|token/i);
  });
});

describe("clients", () => {
  test("who is counted: the user, the deploy key, or the address", () => {
    const alice = limitClient({ kind: "user", user: { id: "user-1" } as never }, "203.0.113.1");
    expect(alice).toEqual({ key: "user:user-1", anonymous: false, label: "user user-1" });
    expect(limitClient({ kind: "user", user: { id: "user-1" } as never }, "198.51.100.9").key).toBe(alice.key);
    expect(limitClient({ kind: "deploy_key", keyId: "key-1", repoId: "r", readOnly: false }, null)).toEqual({ key: "key:key-1", anonymous: false, label: "deploy key key-1" });
    expect(limitClient({ kind: "anonymous" }, "203.0.113.1")).toEqual({ key: "address:203.0.113.1", anonymous: true, label: "anonymous client 203.0.113.1" });
    expect(limitClient({ kind: "anonymous" }, null).key).toBe("address:unknown");
    expect(limitClient({ kind: "anonymous" }, undefined).key).toBe("address:unknown");
  });

  test("addresses: IPv4 as it is, IPv4-mapped IPv6 as IPv4, other IPv6 by /64 network", () => {
    const table: [string | null | undefined, string][] = [
      ["203.0.113.5", "203.0.113.5"],
      [" 203.0.113.5 ", "203.0.113.5"],
      ["::ffff:203.0.113.5", "203.0.113.5"],
      ["::FFFF:203.0.113.5", "203.0.113.5"],
      ["::ffff:cb00:7105", "203.0.113.5"],
      ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"],
      ["2001:DB8:1:2:0:0:0:1", "2001:db8:1:2::/64"],
      ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
      ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"],
      ["2001:0db8:0001:0002::", "2001:db8:1:2::/64"],
      ["2001:db8::1", "2001:db8:0:0::/64"],
      ["2001:db8::", "2001:db8:0:0::/64"],
      ["::1", "0:0:0:0::/64"],
      ["fe80::1%eth0", "fe80:0:0:0::/64"],
      ["64:ff9b::192.0.2.33", "64:ff9b:0:0::/64"],
      ["", "unknown"],
      [null, "unknown"],
      [undefined, "unknown"],
    ];
    for (const [input, expected] of table) expect([input, addressKey(input)]).toEqual([input, expected]);
  });

  test("addresses within one /64 are one client; the next network is another", () => {
    expect(addressKey("2001:db8:1:2::1")).toBe(addressKey("2001:db8:1:2:dead:beef:0:7"));
    expect(addressKey("2001:db8:1:2::1")).not.toBe(addressKey("2001:db8:1:3::1"));
    const { limiter: l } = limiter({ max: 20, perClient: 2 });
    take(l, anonymous("2001:db8:1:2::1"));
    take(l, anonymous("2001:db8:1:2::2"));
    expect(refusal(l, anonymous("2001:db8:1:2:ffff::9")).scope).toBe("client");
    take(l, anonymous("2001:db8:1:3::1"));
  });

  test("text that is not an address stays what it is, shortened: it cannot grow the table", () => {
    expect(addressKey("not an address")).toBe("not an address");
    expect(addressKey("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4:5:6:7:8:9");
    expect(addressKey("1::2::3")).toBe("1::2::3");
    expect(addressKey("x".repeat(500)).length).toBe(64);
    expect(addressKey("g::1")).toBe("g::1");
    expect(addressKey("::1.2.3")).toBe("::1.2.3");
  });
});

describe("configuration", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const config = (env: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "git-mcp-config-"));
    dirs.push(dir);
    return loadConfig({ NODE_ENV: "test", DATA_DIR: dir, BASE_URL: "http://127.0.0.1:3999", SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ...env });
  };

  test("the defaults are 32 processes in total and 8 per client", () => {
    const loaded = config();
    expect(loaded.gitMaxConcurrency).toBe(32);
    expect(loaded.gitMaxConcurrencyPerClient).toBe(8);
  });

  test("GIT_MAX_CONCURRENCY takes 1 to 1000, GIT_MAX_CONCURRENCY_PER_CLIENT too", () => {
    expect(config({ GIT_MAX_CONCURRENCY: "1" }).gitMaxConcurrency).toBe(1);
    expect(config({ GIT_MAX_CONCURRENCY: "1000" }).gitMaxConcurrency).toBe(1000);
    expect(config({ GIT_MAX_CONCURRENCY: "64", GIT_MAX_CONCURRENCY_PER_CLIENT: "16" })).toMatchObject({ gitMaxConcurrency: 64, gitMaxConcurrencyPerClient: 16 });
    expect(config({ GIT_MAX_CONCURRENCY: "" }).gitMaxConcurrency).toBe(32);
    for (const bad of ["0", "-1", "1001", "1.5", "many", "NaN", "Infinity"]) {
      expect(() => config({ GIT_MAX_CONCURRENCY: bad })).toThrow("GIT_MAX_CONCURRENCY must be an integer between 1 and 1000");
      expect(() => config({ GIT_MAX_CONCURRENCY_PER_CLIENT: bad })).toThrow("GIT_MAX_CONCURRENCY_PER_CLIENT must be an integer between 1 and 1000");
    }
  });
});
