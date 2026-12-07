import { type DB, now } from "../db";
import { type UserRow, createUser, getIdentity, getUser, getUserByEmail } from "../users-core";
import { handleForNewAccount } from "./handles";
import type { OidcProfile } from "./oidc-client";
import type { StoredOidc } from "./oidc-settings";

/** Why a sign-in was refused; these are the `error` codes of /login?error=<code> (internal-docs/api.md). */
export type OidcRefusalCode = "signup_disabled" | "domain_not_allowed" | "email_unverified" | "account_disabled" | "account_exists";

export class OidcRefused extends Error {
  constructor(
    readonly code: OidcRefusalCode,
    /** The provider-verified email, when there was one (for the audit log). */
    readonly email: string | null = null,
  ) {
    super(code);
  }
}

export interface OidcOutcome {
  user: UserRow;
  /** A new account was created (allowSignup). */
  created: boolean;
  /** An invited account was claimed by its first sign-in. */
  claimed: boolean;
  /** The user was made an administrator because of adminGroups. */
  promoted: boolean;
}

/** Whether the provider's group claim puts the user in one of the groups that mean "administrator". */
export function isAdminByGroups(settings: Pick<StoredOidc, "groupsClaim" | "adminGroups">, groups: string[]): boolean {
  return settings.groupsClaim !== "" && settings.adminGroups.length > 0 && groups.some((group) => settings.adminGroups.includes(group));
}

/**
 * Decides which account an OIDC sign-in is, and creates, claims or promotes accounts accordingly:
 *
 *  - A verified email is always required, and allowedDomains (when set) must contain its domain.
 *  - An identity (issuer + subject) already bound to an account signs in to that account, whatever the email says now.
 *  - Otherwise the email is looked at, but an existing account is NEVER linked to the identity because the emails
 *    match: that would let anyone who controls an email address at a lenient provider take over the account. The one
 *    exception is an `invited` account, which exists precisely to be claimed by the first sign-in with its email.
 *  - With no account for the email, an account is created only when the administrator allows signup. Its handle is the
 *    provider's preferred_username when that is a valid free handle, otherwise derived from the email.
 *  - Members of adminGroups become administrators (promotion only; demotion stays a manual decision).
 *
 * Disabled accounts are refused. Everything happens in one immediate transaction, so concurrent first sign-ins of the
 * same person cannot create two accounts.
 */
export function signInWithProfile(db: DB, settings: StoredOidc, profile: OidcProfile): OidcOutcome {
  const email = profile.email;
  if (!email || !profile.emailVerified) throw new OidcRefused("email_unverified", email);
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (settings.allowedDomains.length > 0 && !settings.allowedDomains.includes(domain)) throw new OidcRefused("domain_not_allowed", email);
  const wantsAdmin = isAdminByGroups(settings, profile.groups);

  return db
    .transaction((): OidcOutcome => {
      const at = now();
      let user: UserRow | null;
      let created = false;
      let claimed = false;
      const identity = getIdentity(db, profile.issuer, profile.subject);
      if (identity) {
        user = getUser(db, identity.user_id);
        if (!user) throw new OidcRefused("account_disabled", email); // unreachable: identities cascade with their user
        if (user.status === "disabled") throw new OidcRefused("account_disabled", email);
        db.query("UPDATE oidc_identities SET email = ?, last_login_at = ? WHERE issuer = ? AND subject = ?").run(email, at, profile.issuer, profile.subject);
      } else {
        const existing = getUserByEmail(db, email);
        if (existing) {
          if (existing.status === "disabled") throw new OidcRefused("account_disabled", email);
          if (existing.status !== "invited") throw new OidcRefused("account_exists", email);
          db.query("UPDATE users SET status = 'active', updated_at = ? WHERE id = ? AND status = 'invited'").run(at, existing.id);
          user = getUser(db, existing.id)!;
          claimed = true;
        } else {
          if (!settings.allowSignup) throw new OidcRefused("signup_disabled", email);
          user = createUser(db, {
            email,
            name: profile.name ?? email.slice(0, email.lastIndexOf("@")),
            handle: handleForNewAccount(db, email, profile.preferredUsername),
            role: "user",
            status: "active",
          });
          created = true;
        }
        db.query("INSERT INTO oidc_identities (issuer, subject, user_id, email, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)").run(profile.issuer, profile.subject, user.id, email, at, at);
      }
      let promoted = false;
      if (wantsAdmin && user.role !== "admin") {
        db.query("UPDATE users SET role = 'admin', updated_at = ? WHERE id = ?").run(at, user.id);
        user = getUser(db, user.id)!;
        promoted = true;
      }
      return { user, created, claimed, promoted };
    })
    .immediate();
}
