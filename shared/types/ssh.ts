import type { UserSummary } from "./auth";
import type { Timestamp } from "./common";

/** A public key a user authenticates with over SSH (GET /api/me/ssh-keys). */
export interface SshKey {
  id: string;
  title: string;
  /** Algorithm, e.g. "ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa". */
  type: string;
  /** OpenSSH SHA-256 fingerprint, e.g. "SHA256:J8vh…". */
  fingerprint: string;
  createdAt: Timestamp;
  lastUsedAt: Timestamp | null;
}

/** A key that grants access to one repository only, without a user (GET /api/repos/:owner/:repo/deploy-keys). */
export interface DeployKey extends SshKey {
  /** Read-only keys can fetch but never push. */
  readOnly: boolean;
  /** Who added the key; null when that account no longer exists. */
  createdBy: UserSummary | null;
}

/** How the server's own SSH host keys are described (the Connect page shows the fingerprints). */
export interface HostKeyInfo {
  /** Algorithm: "ssh-ed25519" or "ssh-rsa". */
  type: string;
  /** "ED25519" or "RSA", as OpenSSH labels it. */
  label: string;
  /** OpenSSH SHA-256 fingerprint, e.g. "SHA256:J8vh…". */
  fingerprint: string;
  /** The public key in known_hosts format (without the host): "ssh-ed25519 AAAA…". */
  publicKey: string;
}

/** POST /api/me/ssh-keys */
export interface AddSshKeyRequest {
  /** Default: the key's comment, or its type. */
  title?: string;
  /** One line in OpenSSH authorized_keys format: "ssh-ed25519 AAAA… comment". */
  key: string;
}

/** POST /api/repos/:owner/:repo/deploy-keys */
export interface AddDeployKeyRequest extends AddSshKeyRequest {
  /** Default true. */
  readOnly?: boolean;
}
