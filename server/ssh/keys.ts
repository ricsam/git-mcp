/**
 * SSH public keys: parsing and validation of what people paste into the web app, fingerprints, and the `ssh_keys` and
 * `deploy_keys` tables. Everything here is about *public* keys; a private key someone pastes by mistake is refused
 * without being stored or echoed.
 */
import { createHash, createPublicKey } from "node:crypto";
import { utils } from "ssh2";
import type { DeployKey, SshKey } from "../../shared/types";
import { type DB, now } from "../db";
import { fail } from "../http";

export const SUPPORTED_KEY_TYPES = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"] as const;
export type SshKeyType = (typeof SUPPORTED_KEY_TYPES)[number];

export const MIN_RSA_BITS = 2048;
/** ssh-keygen's own limit; larger moduli only make every signature check slower. */
export const MAX_RSA_BITS = 16384;
/** Longest accepted `key` string (a 16384-bit RSA key is about 2.8 KB, plus a comment). */
export const MAX_KEY_INPUT_CHARS = 8192;
export const MAX_TITLE_CHARS = 100;
export const MAX_KEYS_PER_USER = 100;
export const MAX_DEPLOY_KEYS_PER_REPO = 100;

const ECDSA_POINT_BYTES: Record<string, number> = { nistp256: 65, nistp384: 97, nistp521: 133 };

/** OpenSSH SHA-256 fingerprint of a public key blob: `SHA256:` and the unpadded base64 of the digest. */
export function fingerprintOf(blob: Uint8Array): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** The algorithm as OpenSSH labels it in fingerprints ("ED25519", "RSA", "ECDSA"). */
export function keyLabel(type: string): string {
  if (type === "ssh-ed25519") return "ED25519";
  if (type === "ssh-rsa") return "RSA";
  if (type.startsWith("ecdsa-")) return "ECDSA";
  return type.toUpperCase();
}

export interface PublicKeyInfo {
  type: SshKeyType;
  /** "<type> <base64>": what is stored (the comment is not). */
  publicKey: string;
  /** The wire-format key blob (what clients send when they authenticate). */
  blob: Buffer;
  fingerprint: string;
  /** The comment of the pasted line, cleaned up; "" when there was none. */
  comment: string;
  /** Modulus size of RSA keys. */
  bits: number | null;
}

class Wire {
  private offset = 0;
  constructor(private readonly buf: Buffer) {}

  string(): Buffer | null {
    if (this.offset + 4 > this.buf.length) return null;
    const length = this.buf.readUInt32BE(this.offset);
    if (length > this.buf.length - this.offset - 4) return null;
    const value = this.buf.subarray(this.offset + 4, this.offset + 4 + length);
    this.offset += 4 + length;
    return value;
  }

  get finished(): boolean {
    return this.offset === this.buf.length;
  }
}

/** Bits of a positive SSH mpint in canonical form (no superfluous leading zero), or null when it is not one. */
function mpintBits(value: Buffer): number | null {
  if (value.length === 0) return null;
  if (value[0]! & 0x80) return null; // negative
  if (value.length > 1 && value[0] === 0 && !(value[1]! & 0x80)) return null; // not minimal
  let start = 0;
  while (start < value.length && value[start] === 0) start++;
  if (start === value.length) return 0;
  return (value.length - start - 1) * 8 + (32 - Math.clz32(value[start]!));
}

function cleanText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_CHARS);
}

function describeType(type: string): string {
  return /^[A-Za-z0-9@._-]{1,64}$/.test(type) ? ` "${type}"` : "";
}

const BAD_FORMAT = "Expected a public key in OpenSSH format: one line such as `ssh-ed25519 AAAA… comment`, as in your .pub file";

/**
 * Validates a public key in authorized_keys format ("ssh-ed25519 AAAA… comment") and returns it. Accepts Ed25519, ECDSA
 * (P-256, P-384, P-521) and RSA keys of at least 2048 bits; refuses private keys, DSA keys, security keys, certificates,
 * lines with authorized_keys options, and anything malformed. Throws an invalid_request ApiError whose message is safe
 * to show (it never repeats the input).
 */
export function parsePublicKey(input: unknown): PublicKeyInfo {
  if (typeof input !== "string") throw fail.invalid("key must be a string");
  if (input.length > MAX_KEY_INPUT_CHARS) throw fail.invalid(`The key is too long (at most ${MAX_KEY_INPUT_CHARS} characters)`);
  const line = input.trim();
  if (!line) throw fail.invalid("Paste a public key");
  if (/PRIVATE KEY/.test(line)) throw fail.invalid("That looks like a private key. Never share a private key: add the public key instead (the file ending in .pub)");
  if (/[\r\n]/.test(line)) throw fail.invalid("Provide one public key on a single line");
  const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
  if (!match) throw fail.invalid(BAD_FORMAT);
  const type = match[1]!;
  const base64 = match[2]!;
  if (!(SUPPORTED_KEY_TYPES as readonly string[]).includes(type)) {
    if (type === "ssh-dss") throw fail.invalid("DSA keys are not supported (they are insecure); use an Ed25519, ECDSA or RSA key");
    if (type.startsWith("sk-")) throw fail.invalid("Security keys (sk-ssh-ed25519@openssh.com, sk-ecdsa-…) are not supported yet");
    if (type.endsWith("-cert-v01@openssh.com")) throw fail.invalid("OpenSSH certificates are not supported: add the public key itself");
    if (/[=,"]/.test(type) || /^(?:no-|from|command|environment|permit|restrict|tunnel|cert-authority|principals|expiry-time|verify-required|port-forwarding)/.test(type))
      throw fail.invalid("Provide only the key (`ssh-ed25519 AAAA… comment`), without authorized_keys options");
    throw fail.invalid(`Unsupported key type${describeType(type)}: use Ed25519, ECDSA (P-256, P-384 or P-521) or RSA (at least ${MIN_RSA_BITS} bits)`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw fail.invalid(BAD_FORMAT);
  const blob = Buffer.from(base64, "base64");
  if (blob.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "")) throw fail.invalid(BAD_FORMAT);

  const wire = new Wire(blob);
  const embedded = wire.string();
  if (!embedded || embedded.toString("latin1") !== type) throw fail.invalid("The key data does not match its type");
  let bits: number | null = null;
  if (type === "ssh-ed25519") {
    const key = wire.string();
    if (!key || key.length !== 32 || !wire.finished) throw fail.invalid("Malformed Ed25519 key");
  } else if (type === "ssh-rsa") {
    const e = wire.string();
    const n = wire.string();
    const eBits = e ? mpintBits(e) : null;
    bits = n ? mpintBits(n) : null;
    if (!e || !n || eBits === null || bits === null || !wire.finished || eBits < 2 || !(e[e.length - 1]! & 1)) throw fail.invalid("Malformed RSA key");
    if (bits < MIN_RSA_BITS) throw fail.invalid(`RSA keys must be at least ${MIN_RSA_BITS} bits (this one has ${bits}); generate a stronger one, for example with ssh-keygen -t ed25519`);
    if (bits > MAX_RSA_BITS) throw fail.invalid(`RSA keys larger than ${MAX_RSA_BITS} bits are not supported`);
  } else {
    const curve = wire.string();
    const point = wire.string();
    const expected = ECDSA_POINT_BYTES[type.slice("ecdsa-sha2-".length)];
    if (!curve || curve.toString("latin1") !== type.slice("ecdsa-sha2-".length) || !point || point.length !== expected || point[0] !== 4 || !wire.finished)
      throw fail.invalid("Malformed ECDSA key");
  }

  // The structural checks above do not prove the numbers are sound (a point not on the curve, say): let ssh2 and
  // OpenSSL build the key. The key must also serialize back to exactly these bytes, or fingerprints would not match
  // what clients send.
  try {
    const parsed = utils.parseKey(`${type} ${base64}`);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!key || key instanceof Error || key.isPrivateKey() || !key.getPublicSSH().equals(blob)) throw new Error("not canonical");
    createPublicKey(key.getPublicPEM());
  } catch {
    throw fail.invalid("This is not a valid public key");
  }
  return { type: type as SshKeyType, publicKey: `${type} ${blob.toString("base64")}`, blob, fingerprint: fingerprintOf(blob), comment: cleanText(match[3] ?? ""), bits };
}

/** The title for a key: the one given, else the comment of the pasted line, else the key type. */
export function keyTitle(requested: string | null | undefined, key: PublicKeyInfo): string {
  if (requested !== undefined && requested !== null) {
    const title = requested.trim();
    if (!title) throw fail.invalid("The title cannot be empty");
    if (title.length > MAX_TITLE_CHARS) throw fail.invalid(`The title is too long (at most ${MAX_TITLE_CHARS} characters)`);
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(title)) throw fail.invalid("The title cannot contain control characters");
    return title;
  }
  return key.comment || key.type;
}

// ---------------------------------------------------------------------------------------------------------------
// Tables

export interface SshKeyRow {
  id: string;
  user_id: string;
  title: string;
  key_type: string;
  public_key: string;
  fingerprint: string;
  created_at: string;
  last_used_at: string | null;
}

export interface DeployKeyRow {
  id: string;
  repo_id: string;
  title: string;
  key_type: string;
  public_key: string;
  fingerprint: string;
  read_only: number;
  created_by: string | null;
  created_at: string;
  last_used_at: string | null;
}

export function toSshKey(row: SshKeyRow | DeployKeyRow): SshKey {
  return { id: row.id, title: row.title, type: row.key_type, fingerprint: row.fingerprint, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}

export function toDeployKey(row: DeployKeyRow, createdBy: DeployKey["createdBy"] = null): DeployKey {
  return { ...toSshKey(row), readOnly: !!row.read_only, createdBy };
}

export function listSshKeys(db: DB, userId: string): SshKeyRow[] {
  return db.query("SELECT * FROM ssh_keys WHERE user_id = ? ORDER BY created_at DESC, id").all(userId) as SshKeyRow[];
}

export function getSshKey(db: DB, id: string): SshKeyRow | null {
  return (db.query("SELECT * FROM ssh_keys WHERE id = ?").get(id) as SshKeyRow | null) ?? null;
}

export function listDeployKeys(db: DB, repoId: string): DeployKeyRow[] {
  return db.query("SELECT * FROM deploy_keys WHERE repo_id = ? ORDER BY created_at DESC, id").all(repoId) as DeployKeyRow[];
}

export function getDeployKey(db: DB, id: string): DeployKeyRow | null {
  return (db.query("SELECT * FROM deploy_keys WHERE id = ?").get(id) as DeployKeyRow | null) ?? null;
}

/** Who has registered a key (by fingerprint): a user's key, a repository's deploy key, or nobody. */
export function keyOwner(db: DB, fingerprint: string): { kind: "user"; row: SshKeyRow } | { kind: "deploy_key"; row: DeployKeyRow } | null {
  const user = db.query("SELECT * FROM ssh_keys WHERE fingerprint = ?").get(fingerprint) as SshKeyRow | null;
  if (user) return { kind: "user", row: user };
  const deploy = db.query("SELECT * FROM deploy_keys WHERE fingerprint = ?").get(fingerprint) as DeployKeyRow | null;
  return deploy ? { kind: "deploy_key", row: deploy } : null;
}

/**
 * Adds a key to a user's account. One key belongs to one place: a fingerprint registered anywhere (any user, any
 * repository's deploy keys) is refused with a conflict, because it could not be told whose key signed in.
 */
export function addSshKey(db: DB, userId: string, key: PublicKeyInfo, title: string): SshKeyRow {
  return db
    .transaction(() => {
      const owner = keyOwner(db, key.fingerprint);
      if (owner) throw fail.conflict(owner.kind === "user" && owner.row.user_id === userId ? "You have already added this key" : "This key is already registered here; use a different key");
      const count = (db.query("SELECT count(*) AS n FROM ssh_keys WHERE user_id = ?").get(userId) as { n: number }).n;
      if (count >= MAX_KEYS_PER_USER) throw fail.conflict(`You can have at most ${MAX_KEYS_PER_USER} SSH keys; remove one first`);
      const id = crypto.randomUUID();
      db.query("INSERT INTO ssh_keys (id, user_id, title, key_type, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, userId, title, key.type, key.publicKey, key.fingerprint, now());
      return getSshKey(db, id)!;
    })
    .immediate();
}

export function addDeployKey(db: DB, repoId: string, createdBy: string, key: PublicKeyInfo, title: string, readOnly: boolean): DeployKeyRow {
  return db
    .transaction(() => {
      const owner = keyOwner(db, key.fingerprint);
      if (owner) throw fail.conflict(owner.kind === "deploy_key" && owner.row.repo_id === repoId ? "This key is already a deploy key of this repository" : "This key is already registered here; use a different key");
      const count = (db.query("SELECT count(*) AS n FROM deploy_keys WHERE repo_id = ?").get(repoId) as { n: number }).n;
      if (count >= MAX_DEPLOY_KEYS_PER_REPO) throw fail.conflict(`A repository can have at most ${MAX_DEPLOY_KEYS_PER_REPO} deploy keys; remove one first`);
      const id = crypto.randomUUID();
      db.query("INSERT INTO deploy_keys (id, repo_id, title, key_type, public_key, fingerprint, read_only, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        id,
        repoId,
        title,
        key.type,
        key.publicKey,
        key.fingerprint,
        readOnly ? 1 : 0,
        createdBy,
        now(),
      );
      return getDeployKey(db, id)!;
    })
    .immediate();
}

/** `last_used_at` is written at most once a minute per key: a CI job cloning in a loop must not turn into a write storm. */
export const LAST_USED_THROTTLE_MS = 60_000;

export function touchKey(db: DB, table: "ssh_keys" | "deploy_keys", row: { id: string; last_used_at: string | null }, at = Date.now()) {
  const previous = row.last_used_at ? Date.parse(row.last_used_at) : Number.NaN;
  if (Number.isFinite(previous) && at - previous < LAST_USED_THROTTLE_MS) return;
  db.query(`UPDATE ${table} SET last_used_at = ? WHERE id = ?`).run(new Date(at).toISOString(), row.id);
  row.last_used_at = new Date(at).toISOString();
}
