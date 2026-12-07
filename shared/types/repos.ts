import type { Group, RepoRole, UserSummary } from "./auth";
import type { MergeMethod } from "./changes";
import type { Timestamp } from "./common";

/**
 * private: only people with a role (owner, group members, collaborators) and administrators;
 * internal: every signed-in user can read; public: everyone can read, including anonymous visitors.
 */
export type Visibility = "private" | "internal" | "public";

export type NamespaceKind = "user" | "group";

export interface NamespaceSummary {
  kind: NamespaceKind;
  /** The user's handle or the group's slug: the first URL segment. */
  path: string;
  /** Display name of the user or group. */
  name: string;
  /** The user's or group's ID. */
  id: string;
}

/** GET /api/namespaces/:path */
export interface NamespaceDetail {
  namespace: NamespaceSummary;
  /** Set for user namespaces. */
  user: UserSummary | null;
  /** Set for group namespaces. */
  group: Group | null;
  /** Whether the caller may create repositories here (personal namespace, or group role maintain or higher). */
  canCreateRepos: boolean;
}

export interface RepoRef {
  id: string;
  /** "<owner>/<name>" */
  fullName: string;
}

export interface RepoSummary {
  id: string;
  owner: NamespaceSummary;
  name: string;
  fullName: string;
  description: string;
  visibility: Visibility;
  defaultBranch: string;
  /** No commits pushed yet. */
  empty: boolean;
  archived: boolean;
  /** The repository this one was forked from, when it still exists and the caller can see it. */
  parent: RepoRef | null;
  isFork: boolean;
  openMergeRequests: number;
  openPullRequests: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  pushedAt: Timestamp | null;
}

export interface RepoPermissions {
  /** The caller's effective role, null when they have none (e.g. reading a public repository anonymously). */
  role: RepoRole | null;
  read: boolean;
  /** Push branches and tags (write); protected branches add their own rules. */
  push: boolean;
  /** Open merge requests from branches of this repository (write). */
  openMergeRequest: boolean;
  /** Fork this repository and open pull requests from the fork (signed in, read, forking allowed). */
  fork: boolean;
  /** Settings, branch protection, managing others' merge/pull requests (maintain). */
  maintain: boolean;
  /** Collaborators, invitations, visibility, rename, transfer, delete (admin). */
  admin: boolean;
}

export interface RepoSettings {
  allowForking: boolean;
  /** Merge methods offered when merging merge and pull requests. At least one. */
  mergeMethods: MergeMethod[];
  defaultMergeMethod: MergeMethod;
  /** Delete a merge request's source branch after merging it (default for the merge dialog). */
  deleteBranchOnMerge: boolean;
}

/** GET /api/repos/:owner/:repo */
export interface Repository extends RepoSummary {
  cloneUrls: { https: string; ssh: string | null };
  permissions: RepoPermissions;
  settings: RepoSettings;
  forkCount: number;
  branchCount: number;
  tagCount: number;
}

/** Where an effective role comes from (GET /api/repos/:owner/:repo/access, for admins of the repository). */
export type AccessSource = "owner" | "group_namespace" | "collaborator" | "group_share" | "instance_admin";

export type Collaborator =
  | { kind: "user"; user: UserSummary; role: RepoRole; addedAt: Timestamp }
  | { kind: "group"; group: { id: string; slug: string; name: string }; role: RepoRole; addedAt: Timestamp };

/** GET /api/repos/:owner/:repo/collaborators */
export interface CollaboratorsResponse {
  collaborators: Collaborator[];
  invitations: RepoInvitation[];
}

export interface RepoInvitation {
  id: string;
  repo: RepoRef & { visibility: Visibility; description: string };
  invitee: UserSummary;
  inviter: UserSummary | null;
  role: RepoRole;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

/**
 * Branch protection: rules for branches matching `pattern` (exact name, `*` within a segment, `**` across segments).
 * When several rules match a branch, the most specific one applies (shared/refs.ts patternSpecificity).
 */
export interface BranchProtection {
  id: string;
  pattern: string;
  /** Minimum role to push directly; "nobody" means changes land only by merging merge or pull requests. */
  pushRole: RepoRole | "nobody";
  /** Minimum role to merge merge and pull requests into matching branches. */
  mergeRole: RepoRole;
  allowForcePush: boolean;
  allowDeletion: boolean;
  /** Approvals (from people with write or higher, not the author) required before merging. */
  requiredApprovals: number;
  /** New commits dismiss earlier approvals. */
  dismissStaleApprovals: boolean;
  /**
   * Commit status contexts (e.g. "ci/build") whose current status on the head commit must be success before a merge or
   * pull request can be merged into matching branches. At most 20; empty: no status checks are required.
   */
  requiredStatusChecks: string[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type BranchProtectionInput = Omit<BranchProtection, "id" | "createdAt" | "updatedAt">;

// Request bodies

export interface CreateRepoRequest {
  /** Namespace path (user handle or group slug); default: the caller's personal namespace. */
  namespace?: string;
  name: string;
  description?: string;
  visibility: Visibility;
  /** Default: the instance setting defaultBranch. */
  defaultBranch?: string;
  /** Create an initial commit with a README.md so the repository can be cloned and browsed at once. */
  initReadme?: boolean;
}

export interface UpdateRepoRequest {
  /** Rename (admin). */
  name?: string;
  description?: string;
  /** admin */
  visibility?: Visibility;
  /** Must be an existing branch (maintain). */
  defaultBranch?: string;
  /** Archived repositories are read-only (admin). */
  archived?: boolean;
  allowForking?: boolean;
  mergeMethods?: MergeMethod[];
  defaultMergeMethod?: MergeMethod;
  deleteBranchOnMerge?: boolean;
}

/** POST /api/repos/:owner/:repo/transfer (admin of the repository, and allowed to create repositories in the target). */
export interface TransferRepoRequest {
  namespace: string;
}

/** DELETE /api/repos/:owner/:repo body: "<owner>/<name>", typed to confirm. */
export interface DeleteRepoRequest {
  confirm: string;
}

/** POST /api/repos/:owner/:repo/forks */
export interface ForkRepoRequest {
  /** Default: the caller's personal namespace. */
  namespace?: string;
  /** Default: the source repository's name. */
  name?: string;
}

export interface SetCollaboratorRequest {
  role: RepoRole;
}

/** POST /api/repos/:owner/:repo/invitations */
export interface CreateInvitationRequest {
  /** Handle, email address or user ID of an existing user. */
  user: string;
  role: RepoRole;
}
