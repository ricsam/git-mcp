/**
 * Invitations are how people get into repositories they cannot read otherwise: a repository admin invites an existing
 * user with a role, the invitee accepts (which creates or upgrades their collaborator row) or declines. Pending
 * invitations expire after InstanceSettings.invitationExpiryDays and are purged by a background job.
 */
import { z } from "zod";
import { atLeast, maxRole } from "../../shared/roles";
import { principal, repoRole } from "../access";
import { audit } from "../auth/audit";
import { type DB, now } from "../db";
import { type App, type AppC, type AppContext, fail, requireUser } from "../http";
import { getRepo, toRepoSummary } from "../repos-core";
import { getInstanceSettings } from "../settings-core";
import { findUser } from "../users-core";
import { loadRepo } from "./guard";
import { type InvitationRow, toInvitations } from "./serialize";
import { readBody, roleField } from "./util";

const DAY = 24 * 60 * 60 * 1000;
/** GET /api/me/invitations returns at most this many (the newest). */
export const MAX_LISTED_INVITATIONS = 200;

const inviteSchema = z.object({ user: z.string().trim().min(1, "Say who to invite").max(320), role: roleField }).strict();

/** Removes invitations that expired before `at`; returns how many. */
export function purgeExpiredInvitations(db: DB, at = Date.now()): number {
  return db.query("DELETE FROM repo_invitations WHERE expires_at <= ?").run(new Date(at).toISOString()).changes;
}

/** Runs the purge shortly after start and then hourly; returns the function that stops it. */
export function startInvitationPurge(db: DB): () => void {
  const run = () => {
    try {
      purgeExpiredInvitations(db);
    } catch (error) {
      console.warn("Purging expired invitations failed", error);
    }
  };
  const first = setTimeout(run, 60_000);
  const interval = setInterval(run, 60 * 60 * 1000);
  first.unref();
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}

export function registerInvitationRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.post("/api/repos/:owner/:repo/invitations", async (c) => {
    const rq = loadRepo(c, "admin", { mutation: true });
    const { repo } = rq;
    const input = await readBody(c, inviteSchema);
    // Disabled users do not exist as far as invitations are concerned (the people directory leaves them out as well).
    const invitee = findUser(db, input.user);
    if (!invitee || invitee.status === "disabled") throw fail.notFound("No such user");
    const existingRole = repoRole(db, { kind: "user", user: invitee }, repo);
    if (atLeast(existingRole, input.role)) throw fail.conflict(`${invitee.name} (@${invitee.handle}) already has the ${existingRole} role on this repository`);
    const at = Date.now();
    const id = crypto.randomUUID();
    db.transaction(() => {
      const pending = db.query("SELECT expires_at FROM repo_invitations WHERE repo_id = ? AND invitee_id = ?").get(repo.id, invitee.id) as { expires_at: string } | null;
      if (pending && pending.expires_at > new Date(at).toISOString()) throw fail.conflict(`${invitee.name} (@${invitee.handle}) already has a pending invitation to this repository`);
      db.query("DELETE FROM repo_invitations WHERE repo_id = ? AND invitee_id = ?").run(repo.id, invitee.id); // an expired one
      db.query("INSERT INTO repo_invitations (id, repo_id, invitee_id, inviter_id, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        id,
        repo.id,
        invitee.id,
        requireUser(c, "write").user.id,
        input.role,
        new Date(at).toISOString(),
        new Date(at + getInstanceSettings(db).invitationExpiryDays * DAY).toISOString(),
      );
    }).immediate();
    audit(c, "repo.invitation.create", { type: "repo", id: repo.id }, { invitationId: id, inviteeId: invitee.id, handle: invitee.handle, role: input.role });
    const [invitation] = toInvitations(db, [db.query("SELECT * FROM repo_invitations WHERE id = ?").get(id) as InvitationRow]);
    return c.json(invitation, 201);
  });

  app.delete("/api/repos/:owner/:repo/invitations/:id", (c) => {
    // Cancelling withdraws access that was offered, so it is allowed on archived repositories.
    const rq = loadRepo(c, "admin", { mutation: true, allowArchived: true });
    const row = db.query("SELECT * FROM repo_invitations WHERE id = ? AND repo_id = ?").get(c.req.param("id"), rq.repo.id) as InvitationRow | null;
    if (!row) throw fail.notFound("Invitation not found");
    db.query("DELETE FROM repo_invitations WHERE id = ?").run(row.id);
    audit(c, "repo.invitation.cancel", { type: "repo", id: rq.repo.id }, { invitationId: row.id, inviteeId: row.invitee_id, role: row.role });
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // The invitee's side

  /** The caller's own, unexpired invitation; anything else is "not found" (other people's invitations are not revealed). */
  function ownInvitation(c: AppC, id: string): InvitationRow {
    const current = requireUser(c, "write");
    const row = db.query("SELECT * FROM repo_invitations WHERE id = ? AND invitee_id = ? AND expires_at > ?").get(id, current.user.id, now()) as InvitationRow | null;
    if (!row) throw fail.notFound("Invitation not found or expired");
    return row;
  }

  app.get("/api/me/invitations", (c) => {
    const current = requireUser(c, "read");
    // The newest ones; nobody has this many legitimately, and the list is not paginated.
    const rows = db
      .query("SELECT * FROM repo_invitations WHERE invitee_id = ? AND expires_at > ? ORDER BY created_at DESC, id LIMIT ?")
      .all(current.user.id, now(), MAX_LISTED_INVITATIONS) as InvitationRow[];
    return c.json(toInvitations(db, rows));
  });

  app.post("/api/me/invitations/:id/accept", (c) => {
    const invitation = ownInvitation(c, c.req.param("id"));
    const current = requireUser(c, "write");
    const repo = getRepo(db, invitation.repo_id);
    if (!repo) throw fail.notFound("Invitation not found or expired");
    db.transaction(() => {
      // Accepting never lowers a role the person already has as a collaborator.
      const existing = db.query("SELECT role FROM repo_members WHERE repo_id = ? AND user_id = ?").get(repo.id, current.user.id) as { role: typeof invitation.role } | null;
      const role = maxRole(existing?.role, invitation.role)!;
      if (!existing)
        db.query("INSERT INTO repo_members (repo_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)").run(repo.id, current.user.id, role, invitation.inviter_id, now());
      else if (role !== existing.role) db.query("UPDATE repo_members SET role = ? WHERE repo_id = ? AND user_id = ?").run(role, repo.id, current.user.id);
      db.query("DELETE FROM repo_invitations WHERE id = ?").run(invitation.id);
    }).immediate();
    audit(c, "repo.invitation.accept", { type: "repo", id: repo.id }, { invitationId: invitation.id, role: invitation.role });
    return c.json(toRepoSummary(db, principal(c), repo));
  });

  app.post("/api/me/invitations/:id/decline", (c) => {
    const invitation = ownInvitation(c, c.req.param("id"));
    db.query("DELETE FROM repo_invitations WHERE id = ?").run(invitation.id);
    audit(c, "repo.invitation.decline", { type: "repo", id: invitation.repo_id }, { invitationId: invitation.id, role: invitation.role });
    return c.body(null, 204);
  });
}
