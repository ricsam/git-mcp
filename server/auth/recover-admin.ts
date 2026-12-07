/**
 * Break-glass recovery for a server nobody can administer any more (a lost password with single sign-on broken, or
 * no administrator with a password). Run it where the data volume is mounted, with the server's environment
 * (DATA_DIR, BASE_URL, SETTINGS_ENCRYPTION_KEY):
 *
 *   bun server/auth/recover-admin.ts admin@example.com [--name "Ada Admin"]
 *
 * The account with that email becomes an active administrator with a new random temporary password, printed once,
 * which has to be replaced at the next sign-in. Its browser sessions are ended. When no such account exists it is
 * created (with a handle derived from the email address). The action is recorded in the audit log as `user.recover`.
 */
import { randomBytes } from "node:crypto";
import { EMAIL_PATTERN, normalizeEmail } from "../../shared/names";
import { createContext } from "../app";
import { loadConfig } from "../config";
import { now } from "../db";
import type { AppContext } from "../http";
import { createUser, deleteUserSessions, getUserByEmail, type UserRow } from "../users-core";
import { recordAudit } from "./audit";
import { deriveHandle } from "./handles";
import { hashPassword } from "./util";

export interface Recovery {
  user: UserRow;
  password: string;
  created: boolean;
}

export async function recoverAdmin(ctx: AppContext, rawEmail: string, name?: string): Promise<Recovery> {
  const email = normalizeEmail(rawEmail);
  if (!EMAIL_PATTERN.test(email)) throw new Error(`"${rawEmail}" is not an email address`);
  const password = randomBytes(15).toString("base64url"); // 120 bits, 20 characters
  const passwordHash = await hashPassword(password);
  const { db } = ctx;
  return db
    .transaction((): Recovery => {
      const existing = getUserByEmail(db, email);
      let user: UserRow;
      if (existing) {
        db.query("UPDATE users SET role = 'admin', status = 'active', password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?").run(passwordHash, now(), existing.id);
        deleteUserSessions(db, existing.id);
        user = getUserByEmail(db, email)!;
      } else {
        user = createUser(db, {
          email,
          name: name?.trim() || email.slice(0, email.indexOf("@")),
          handle: deriveHandle(db, email),
          role: "admin",
          status: "active",
          passwordHash,
          mustChangePassword: true,
        });
      }
      recordAudit(db, { actorId: null, action: "user.recover", targetType: "user", targetId: user.id, details: { via: "recover-admin", created: !existing } });
      return { user, password, created: !existing };
    })
    .immediate();
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const nameAt = args.indexOf("--name");
  const name = nameAt >= 0 ? args.splice(nameAt, 2)[1] : undefined;
  const email = args[0];
  if (!email || args.length !== 1) {
    console.error('Usage: bun server/auth/recover-admin.ts <email> [--name "Display Name"]');
    process.exit(2);
  }
  try {
    const ctx = await createContext(loadConfig());
    const result = await recoverAdmin(ctx, email, name);
    ctx.db.close();
    console.log(`${result.created ? "Created" : "Recovered"} administrator ${result.user.email} (handle ${result.user.handle}).`);
    console.log(`Temporary password (shown once; it must be changed at the next sign-in): ${result.password}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
