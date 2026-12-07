import type { DB } from "../db";
import { looksLikeUuid, uniqueSlug } from "../groups-core";
import { uniqueHandle } from "../users-core";
import { namespaceNameProblem } from "./util";
import { isNamespaceTaken } from "../namespaces-core";

/**
 * A free handle derived from a preferred value (an email address, name or username): "jane", "jane-2", … Never one that
 * looks like an ID, so that a handle cannot be mistaken for a user ID.
 */
export function deriveHandle(db: DB, preferred: string): string {
  const handle = uniqueHandle(db, preferred);
  return looksLikeUuid(handle) ? uniqueHandle(db, `user-${preferred}`) : handle;
}

/** A free group slug derived from a name; never one that looks like an ID (groups are addressed by ID or slug). */
export function deriveSlug(db: DB, name: string): string {
  const slug = uniqueSlug(db, name);
  return looksLikeUuid(slug) ? uniqueSlug(db, `group-${name}`) : slug;
}

/**
 * The handle of an account that signs up through an identity provider: the provider's preferred_username when it is a
 * valid, free handle (case-insensitive), otherwise one derived from the email address.
 */
export function handleForNewAccount(db: DB, email: string, preferredUsername: string | null): string {
  const preferred = preferredUsername?.trim().toLowerCase();
  if (preferred && !namespaceNameProblem(preferred) && !isNamespaceTaken(db, preferred)) return preferred;
  return deriveHandle(db, email);
}
