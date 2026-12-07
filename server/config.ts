import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { version } from "../package.json";

export interface SshConfig {
  /** Address and port the SSH server listens on (inside the container). */
  listenHost: string;
  listenPort: number;
  /** Host and port shown in clone URLs (what clients connect to, e.g. a LoadBalancer or NodePort). */
  publicHost: string;
  publicPort: number;
  /** User name in clone URLs; the server accepts any user name and identifies people by their key. */
  user: string;
  /** Directory holding the persistent host keys (generated on first start). */
  hostKeyDir: string;
}

export interface Config {
  /** Browser-visible origin, e.g. https://git.example.com (no path). HTTPS clone URLs derive from it. */
  baseUrl: string;
  dataDir: string;
  /** Bare repositories live under this directory (DATA_DIR/repos). */
  reposDir: string;
  host: string;
  port: number;
  production: boolean;
  /** 32-byte key for encrypting stored secrets (OIDC client secret). */
  encryptionKey: Buffer;
  /** When set, creating the first (admin) account requires this claim token. */
  setupToken: string | null;
  /** Allow http:// OIDC issuers on localhost/127.0.0.1/[::1] (development and tests). */
  allowInsecureLocalhostOidc: boolean;
  /** Use X-Forwarded-For for client IPs (only behind trusted proxies); see trustedProxyHops. */
  trustProxy: boolean;
  /** Number of trusted proxy hops in front of the server (TRUST_PROXY: true = 1, false = 0, or a number). */
  trustedProxyHops: number;
  /** The git executable. */
  gitBin: string;
  /** Git over SSH; null when SSH_ENABLED=false. */
  ssh: SshConfig | null;
  /** Largest JSON/API request body (git smart HTTP bodies are streamed and limited by maxPushBytes instead). */
  maxApiBodyBytes: number;
  /** Most git transport processes (clone, fetch, archive, push; HTTP and SSH together) running at once (GIT_MAX_CONCURRENCY). */
  gitMaxConcurrency: number;
  /** Most of them one client may run at once (GIT_MAX_CONCURRENCY_PER_CLIENT): a signed-in user, a deploy key or, anonymously, a remote address. */
  gitMaxConcurrencyPerClient: number;
  version: string;
}

const MiB = 1024 * 1024;

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

function proxyHops(value: string | undefined): number {
  if (value !== undefined && /^\d+$/.test(value.trim())) return int("TRUST_PROXY", value.trim(), 0, 0, 10);
  return bool(value, false) ? 1 : 0;
}

export function parseBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("BASE_URL must be an absolute URL such as https://git.example.com");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== ""))
    throw new Error("BASE_URL must be an http(s) origin without credentials, path, query or fragment");
  return url.origin;
}

function loadKey(raw: string | undefined, dataDir: string, production: boolean): Buffer {
  if (raw) {
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error("SETTINGS_ENCRYPTION_KEY must be base64 for exactly 32 bytes (openssl rand -base64 32)");
    return key;
  }
  if (production) throw new Error("SETTINGS_ENCRYPTION_KEY is required in production (openssl rand -base64 32)");
  // Development convenience: a generated key kept next to the data it protects.
  const file = join(dataDir, ".dev-encryption-key");
  if (existsSync(file)) return Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  const key = randomBytes(32);
  writeFileSync(file, key.toString("base64") + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  console.warn(`SETTINGS_ENCRYPTION_KEY not set; generated a development key in ${file}`);
  return key;
}

const HOSTNAME = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$|^\[[0-9a-fA-F:]+\]$|^\d{1,3}(?:\.\d{1,3}){3}$/;

function loadSsh(env: Record<string, string | undefined>, baseUrl: string, dataDir: string): SshConfig | null {
  if (!bool(env.SSH_ENABLED, true)) return null;
  const listenPort = int("SSH_PORT", env.SSH_PORT, 2222, 0, 65535);
  const publicHost = env.SSH_PUBLIC_HOST || new URL(baseUrl).hostname;
  if (!HOSTNAME.test(publicHost)) throw new Error("SSH_PUBLIC_HOST must be a host name or IP address");
  const user = env.SSH_USER || "git";
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error("SSH_USER must be a plain user name such as git");
  return {
    listenHost: env.SSH_HOST || "0.0.0.0",
    listenPort,
    publicHost,
    publicPort: int("SSH_PUBLIC_PORT", env.SSH_PUBLIC_PORT, listenPort || 22, 1, 65535),
    user,
    hostKeyDir: resolve(env.SSH_HOST_KEY_DIR || join(dataDir, "ssh")),
  };
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const production = env.NODE_ENV === "production";
  const port = int("PORT", env.PORT, 3000, 0, 65535);
  const dataDir = resolve(env.DATA_DIR || "./data");
  mkdirSync(dataDir, { recursive: true });
  if (production && !env.BASE_URL) throw new Error("BASE_URL is required in production");
  const baseUrl = parseBaseUrl(env.BASE_URL || `http://127.0.0.1:${port}`);
  if (production && new URL(baseUrl).protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname))
    throw new Error("BASE_URL must use https in production");
  return {
    baseUrl,
    dataDir,
    reposDir: join(dataDir, "repos"),
    host: env.HOST || "0.0.0.0",
    port,
    production,
    encryptionKey: loadKey(env.SETTINGS_ENCRYPTION_KEY, dataDir, production),
    setupToken: env.SETUP_TOKEN ? env.SETUP_TOKEN : null,
    allowInsecureLocalhostOidc: bool(env.ALLOW_INSECURE_LOCALHOST_OIDC, !production),
    trustProxy: proxyHops(env.TRUST_PROXY) > 0,
    trustedProxyHops: proxyHops(env.TRUST_PROXY),
    gitBin: env.GIT_BIN || "git",
    ssh: loadSsh(env, baseUrl, dataDir),
    maxApiBodyBytes: int("MAX_API_BODY_BYTES", env.MAX_API_BODY_BYTES, 32 * MiB, 1 * MiB, 1024 * MiB),
    gitMaxConcurrency: int("GIT_MAX_CONCURRENCY", env.GIT_MAX_CONCURRENCY, 32, 1, 1000),
    gitMaxConcurrencyPerClient: int("GIT_MAX_CONCURRENCY_PER_CLIENT", env.GIT_MAX_CONCURRENCY_PER_CLIENT, 8, 1, 1000),
    version,
  };
}
