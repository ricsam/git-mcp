/** DTOs of collaborators, group shares and invitations. */
import type { Collaborator, RepoInvitation, RepoRole } from "../../shared/types";
import { type DB, now } from "../db";
import { getRepo, repoFullName } from "../repos-core";
import { userSummaries } from "../users-core";

export interface InvitationRow {
  id: string;
  repo_id: string;
  invitee_id: string;
  inviter_id: string | null;
  role: RepoRole;
  created_at: string;
  expires_at: string;
}

/** Invitation DTOs (the invitee and inviter as summaries); rows of repositories or users that no longer exist are skipped. */
export function toInvitations(db: DB, rows: InvitationRow[]): RepoInvitation[] {
  const people = userSummaries(db, rows.flatMap((row) => [row.invitee_id, row.inviter_id]));
  const invitations: RepoInvitation[] = [];
  for (const row of rows) {
    const repo = getRepo(db, row.repo_id);
    const invitee = people.get(row.invitee_id);
    if (!repo || !invitee) continue;
    invitations.push({
      id: row.id,
      repo: { id: repo.id, fullName: repoFullName(db, repo), visibility: repo.visibility, description: repo.description },
      invitee,
      inviter: row.inviter_id ? (people.get(row.inviter_id) ?? null) : null,
      role: row.role,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    });
  }
  return invitations;
}

/** Pending (not yet expired) invitations to a repository, newest first. */
export function pendingInvitationsOf(db: DB, repoId: string): RepoInvitation[] {
  const rows = db.query("SELECT * FROM repo_invitations WHERE repo_id = ? AND expires_at > ? ORDER BY created_at DESC, id").all(repoId, now()) as InvitationRow[];
  return toInvitations(db, rows);
}

interface UserCollaboratorRow {
  id: string;
  name: string;
  handle: string;
  role: RepoRole;
  added_at: string;
}

interface GroupCollaboratorRow {
  id: string;
  slug: string;
  name: string;
  role: RepoRole;
  added_at: string;
}

const userCollaborator = (row: UserCollaboratorRow): Collaborator => ({ kind: "user", user: { id: row.id, name: row.name, handle: row.handle }, role: row.role, addedAt: row.added_at });
const groupCollaborator = (row: GroupCollaboratorRow): Collaborator => ({ kind: "group", group: { id: row.id, slug: row.slug, name: row.name }, role: row.role, addedAt: row.added_at });

/** Direct collaborators (by name), then the groups the repository is shared with (by name). */
export function collaboratorsOf(db: DB, repoId: string): Collaborator[] {
  const users = db
    .query(
      `SELECT u.id, u.name, u.handle, m.role, m.added_at FROM repo_members m JOIN users u ON u.id = m.user_id
       WHERE m.repo_id = ? ORDER BY lower(u.name), u.handle`,
    )
    .all(repoId) as UserCollaboratorRow[];
  const groups = db
    .query(
      `SELECT g.id, g.slug, g.name, s.role, s.added_at FROM repo_group_shares s JOIN groups g ON g.id = s.group_id
       WHERE s.repo_id = ? ORDER BY lower(g.name), g.slug`,
    )
    .all(repoId) as GroupCollaboratorRow[];
  return [...users.map(userCollaborator), ...groups.map(groupCollaborator)];
}

export function userCollaboratorOf(db: DB, repoId: string, userId: string): Collaborator | null {
  const row = db
    .query("SELECT u.id, u.name, u.handle, m.role, m.added_at FROM repo_members m JOIN users u ON u.id = m.user_id WHERE m.repo_id = ? AND u.id = ?")
    .get(repoId, userId) as UserCollaboratorRow | null;
  return row ? userCollaborator(row) : null;
}

export function groupCollaboratorOf(db: DB, repoId: string, groupId: string): Collaborator | null {
  const row = db
    .query("SELECT g.id, g.slug, g.name, s.role, s.added_at FROM repo_group_shares s JOIN groups g ON g.id = s.group_id WHERE s.repo_id = ? AND g.id = ?")
    .get(repoId, groupId) as GroupCollaboratorRow | null;
  return row ? groupCollaborator(row) : null;
}
