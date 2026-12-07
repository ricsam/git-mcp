/**
 * Who an SSH connection is: the registered key it authenticated with. The connection remembers the key, not a user
 * snapshot: before every command the principal is rebuilt from the database, so removing a key, disabling a user or
 * making a deploy key read-only takes effect on connections that are already open.
 */
import { timingSafeEqual } from "node:crypto";
import type { PublicKeyAuthContext } from "ssh2";
import type { Principal } from "../access";
import type { DB } from "../db";
import type { AppContext } from "../http";
import { getRepo, repoFullName } from "../repos-core";
import { getUser } from "../users-core";
import { fingerprintOf, getDeployKey, getSshKey, keyOwner } from "./keys";

export type Identity = { kind: "user"; keyId: string; userId: string } | { kind: "deploy_key"; keyId: string; repoId: string };

export interface KeyMatch {
  identity: Identity;
  table: "ssh_keys" | "deploy_keys";
  row: { id: string; last_used_at: string | null; public_key: string };
}

/**
 * The registered key that a client's public key (as sent in an authentication request) is, if it may sign in: the key
 * data must be the stored one exactly, a user's account must be active, and RSA keys must sign with SHA-2 (SHA-1
 * signatures, `ssh-rsa`, are refused, as OpenSSH does by default). The signature itself is checked by the caller.
 */
export function matchKey(db: DB, auth: PublicKeyAuthContext): KeyMatch | null {
  const blob = auth.key.data;
  const owner = keyOwner(db, fingerprintOf(blob));
  if (!owner) return null;
  const row = owner.row;
  const stored = Buffer.from(row.public_key.slice(row.public_key.indexOf(" ") + 1), "base64");
  if (stored.length !== blob.length || !timingSafeEqual(stored, blob)) return null;
  if (auth.key.algo !== row.key_type) return null;
  if (row.key_type === "ssh-rsa" && !auth.hashAlgo) return null;
  if (owner.kind === "user") {
    const user = getUser(db, owner.row.user_id);
    if (!user || user.status !== "active") return null;
    return { identity: { kind: "user", keyId: owner.row.id, userId: user.id }, table: "ssh_keys", row: owner.row };
  }
  return { identity: { kind: "deploy_key", keyId: owner.row.id, repoId: owner.row.repo_id }, table: "deploy_keys", row: owner.row };
}

/** The principal for the identity as it is now; null when the key was removed or its user can no longer sign in. */
export function currentPrincipal(ctx: AppContext, identity: Identity): Principal | null {
  if (identity.kind === "user") {
    const key = getSshKey(ctx.db, identity.keyId);
    if (!key || key.user_id !== identity.userId) return null;
    const user = getUser(ctx.db, identity.userId);
    if (!user || user.status !== "active") return null;
    return { kind: "user", user };
  }
  const key = getDeployKey(ctx.db, identity.keyId);
  if (!key || key.repo_id !== identity.repoId) return null;
  return { kind: "deploy_key", keyId: key.id, repoId: key.repo_id, readOnly: !!key.read_only };
}

/** A name for greetings and logs: the user's handle, or `owner/repo` for a deploy key. */
export function identityName(db: DB, identity: Identity): string {
  if (identity.kind === "user") return getUser(db, identity.userId)?.handle ?? "unknown";
  const repo = getRepo(db, identity.repoId);
  return repo ? repoFullName(db, repo) : "unknown";
}
