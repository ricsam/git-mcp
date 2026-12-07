/**
 * The SSH server's host keys: an Ed25519 and an RSA (3072-bit) key, generated once into ctx.config.ssh.hostKeyDir
 * (a 0700 directory of 0600 files in OpenSSH format) and kept there, so clients' known_hosts entries stay valid across
 * restarts and upgrades. Their fingerprints are shown on the Connect page and in GET /api/config
 * (`PublicConfig.ssh.hostKeyFingerprints`), so people can verify the host key the first time they connect.
 *
 * Everything here is synchronous and works without the SSH server running (tests, GET /api/config before the server
 * started). The keys are cached per directory.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { utils } from "ssh2";
import type { HostKeyInfo } from "../../shared/types";
import type { AppContext } from "../http";
import { fingerprintOf, keyLabel } from "./keys";

export const RSA_HOST_KEY_BITS = 3072;

export interface HostKey extends HostKeyInfo {
  /** OpenSSH-format private key; never leaves the process. */
  privateKey: string;
}

export interface Spec {
  type: "ssh-ed25519" | "ssh-rsa";
  file: string;
  generate(): { private: string; public: string };
}

const SPECS: Spec[] = [
  { type: "ssh-ed25519", file: "ssh_host_ed25519_key", generate: () => utils.generateKeyPairSync("ed25519", { comment: "git-mcp" }) },
  { type: "ssh-rsa", file: "ssh_host_rsa_key", generate: () => utils.generateKeyPairSync("rsa", { bits: RSA_HOST_KEY_BITS, comment: "git-mcp" }) },
];

/** Whether a generated private key reads back as a private key of the expected type. */
function readable(spec: Spec, privateKey: string): boolean {
  const parsed = utils.parseKey(privateKey);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  return !!key && !(key instanceof Error) && key.isPrivateKey() && key.type === spec.type;
}

/**
 * A new key pair that reads back. ssh2 1.17's generateKeyPairSync("ed25519") drops a leading zero byte of the public
 * key (about 1 key in 200), which yields a key it cannot parse again; written to disk, that would keep the SSH server
 * from ever starting. Such keys are discarded and generated again.
 */
export function generateHostKey(spec: Spec, attempts = 50): { private: string; public: string } {
  for (let i = 0; i < attempts; i++) {
    const pair = spec.generate();
    if (readable(spec, pair.private)) return pair;
  }
  throw new Error(`Could not generate a usable ${spec.type} host key`);
}

export const HOST_KEY_SPECS: readonly Spec[] = SPECS;

/** Creates the file with this content unless it exists (atomically: nobody sees half a key). True when it was created. */
function createExclusive(path: string, content: string): boolean {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    // A file system without hard links: fall back to an exclusive create.
    try {
      writeFileSync(path, content, { mode: 0o600, flag: "wx" });
      return true;
    } catch (second) {
      if ((second as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw second;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function describe(spec: Spec, path: string, privateKey: string): HostKey {
  const parsed = utils.parseKey(privateKey);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || key instanceof Error) throw new Error(`The SSH host key ${path} cannot be read (${key instanceof Error ? key.message : "empty"}). Fix it, or delete it to have a new one generated (clients then see a changed host key).`);
  if (!key.isPrivateKey() || key.type !== spec.type) throw new Error(`The SSH host key ${path} is not an ${spec.type} private key`);
  const blob = key.getPublicSSH();
  return { type: spec.type, label: keyLabel(spec.type), fingerprint: fingerprintOf(blob), publicKey: `${spec.type} ${blob.toString("base64")}`, privateKey };
}

const loaded = new Map<string, HostKey[]>();

/** Loads the host keys from the directory, generating those that do not exist yet. */
export function loadHostKeys(directory: string): HostKey[] {
  const dir = resolve(directory);
  const cached = loaded.get(dir);
  if (cached) return cached;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // a mounted volume the process does not own: its permissions are the operator's business
  }
  const keys: HostKey[] = [];
  for (const spec of SPECS) {
    const path = join(dir, spec.file);
    if (!existsSync(path)) {
      const pair = generateHostKey(spec);
      if (createExclusive(path, pair.private) && process.env.NODE_ENV !== "test") console.log(`Generated the SSH host key ${path}`);
    }
    if ((statSync(path).mode & 0o077) !== 0) {
      try {
        chmodSync(path, 0o600);
      } catch {
        // not ours to change
      }
    }
    const key = describe(spec, path, readFileSync(path, "utf8"));
    const publicPath = `${path}.pub`;
    if (!existsSync(publicPath)) createExclusive(publicPath, `${key.publicKey} git-mcp\n`);
    keys.push(key);
  }
  loaded.set(dir, keys);
  return keys;
}

/** What the world may know about the host keys (no private keys). */
export function hostKeyInfo(ctx: AppContext): HostKeyInfo[] {
  if (!ctx.config.ssh) return [];
  return loadHostKeys(ctx.config.ssh.hostKeyDir).map(({ type, label, fingerprint, publicKey }) => ({ type, label, fingerprint, publicKey }));
}

const reported = new Set<string>();

/**
 * OpenSSH SHA-256 fingerprints of the host keys, each followed by the key type: "SHA256:AbC… (ED25519)", the form
 * ssh prints and GitHub documents. [] when SSH is disabled. Never throws (GET /api/config must not fail over SSH):
 * a broken host key directory is reported once and the SSH server refuses to start instead.
 */
export function hostKeyFingerprints(ctx: AppContext): string[] {
  const ssh = ctx.config.ssh;
  if (!ssh) return [];
  try {
    return loadHostKeys(ssh.hostKeyDir).map((key) => `${key.fingerprint} (${key.label})`);
  } catch (error) {
    if (!reported.has(ssh.hostKeyDir)) {
      reported.add(ssh.hostKeyDir);
      console.error(`SSH host keys are unavailable: ${(error as Error).message}`);
    }
    return [];
  }
}
