import type { Timestamp } from "./common";

/**
 * Instance-wide role. Administrators manage users, groups, OIDC and settings, and have admin access to every
 * repository (moderation and recovery, as in other forges).
 */
export type SystemRole = "admin" | "user";
/** invited: pre-provisioned by an administrator, claimed by the first OIDC sign-in with that verified email. */
export type UserStatus = "active" | "disabled" | "invited";
/**
 * The role ladder shared by repositories and group memberships: read < write < maintain < admin (shared/roles.ts).
 * A group member's role applies to every repository in the group's namespace; group admins also manage the group.
 */
export type RepoRole = "read" | "write" | "maintain" | "admin";
export type GroupRole = RepoRole;
/**
 * Token scopes. read: GET endpoints, clone/fetch, read MCP tools; write: mutations including git push and write
 * MCP tools; admin: /api/admin routes (still requires an administrator).
 */
export type TokenScope = "read" | "write" | "admin";

/** What anyone who may see a user's activity sees about them (authorship, members, collaborators). No email. */
export interface UserSummary {
  id: string;
  name: string;
  /** Also the user's namespace: https://host/<handle> */
  handle: string;
}

/** GET /api/users?q= result for signed-in callers (pickers for members, collaborators and invitations). */
export interface DirectoryUser extends UserSummary {
  email: string | null;
}

export interface User extends UserSummary {
  email: string | null;
  role: SystemRole;
  status: UserStatus;
  hasPassword: boolean;
  oidcLinked: boolean;
  mustChangePassword: boolean;
  createdAt: Timestamp;
  lastLoginAt: Timestamp | null;
}

export interface Group {
  id: string;
  /** Also the group's namespace: https://host/<slug> */
  slug: string;
  name: string;
  description: string;
  memberCount: number;
  /** Repositories in the group's namespace that the caller can see. */
  repoCount: number;
  /** The caller's role, or null when the caller is not a member. */
  myRole: GroupRole | null;
  createdAt: Timestamp;
}

/** A group the caller belongs to (Me.groups): the caller's role is always set. */
export type MyGroup = Group & { myRole: GroupRole };

export interface GroupMember {
  user: UserSummary;
  role: GroupRole;
  addedAt: Timestamp;
}

/** GET /api/groups/:idOrSlug. Members are listed for signed-in callers; anonymous callers get members: []. */
export interface GroupDetail {
  group: Group;
  members: GroupMember[];
}

/** GET /api/me */
export interface Me {
  user: User;
  /** The groups the caller is a member of, with their role in each (myRole is never null here). */
  groups: MyGroup[];
  /** Pending invitations to repositories (see RepoInvitation). */
  pendingInvitations: number;
  auth: {
    method: "session" | "token";
    scopes: TokenScope[];
    /** The ID of the token that authenticated this request; null for browser sessions. */
    tokenId: string | null;
  };
}

/** GET /api/config: public client configuration, no authentication needed. */
export interface PublicConfig {
  productName: string;
  version: string;
  /** Browser-visible origin; HTTPS clone URLs are <baseUrl>/<owner>/<repo>.git */
  baseUrl: string;
  needsSetup: boolean;
  oidc: { enabled: true; name: string } | null;
  groupCreation: "admins" | "everyone";
  /** Off: public repositories behave as internal (signed-in users only) and new public visibility is refused. */
  allowPublicRepos: boolean;
  /** Default branch name of new repositories (the instance setting), for the new-repository form. */
  defaultBranch: string;
  /** Git over SSH, or null when the SSH server is disabled. Clone URLs: ssh://<user>@<host>[:<port>]/<owner>/<repo>.git */
  ssh: { host: string; port: number; user: string; hostKeyFingerprints: string[] } | null;
}

/** GET /api/setup */
export interface SetupStatus {
  needsSetup: boolean;
  claimTokenRequired: boolean;
}

/** GET /api/auth/providers */
export interface AuthProviders {
  local: boolean;
  oidc: { enabled: true; name: string } | null;
}

export interface ApiToken {
  id: string;
  name: string;
  /** First characters of the token, for recognition. The full token is shown only once, on creation. */
  prefix: string;
  scopes: TokenScope[];
  source: "manual" | "oauth";
  /** OAuth client name for tokens issued to MCP clients. */
  clientName: string | null;
  createdAt: Timestamp;
  expiresAt: Timestamp | null;
  lastUsedAt: Timestamp | null;
}

/** POST /api/me/tokens response; token is shown once. */
export interface CreatedApiToken {
  token: string;
  apiToken: ApiToken;
}

export interface OidcSettings {
  enabled: boolean;
  /** The provider's name on the sign-in button, which reads "Sign in with <displayName>", e.g. "Google". Default "SSO". */
  displayName: string;
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  /** Space-separated scopes; must include openid. Default "openid email profile". */
  scopes: string;
  /** Create accounts for new identities on first sign-in. Off: only invited or linked users may sign in. */
  allowSignup: boolean;
  /** Restrict sign-ins to these email domains; empty allows any verified email. */
  allowedDomains: string[];
  /** Optional ID-token/userinfo claim holding group names, e.g. "groups". */
  groupsClaim: string;
  /** Users whose groupsClaim contains one of these become (and stay) instance administrators. Empty: never. */
  adminGroups: string[];
  /** Read-only: the redirect URI to register with the provider. */
  callbackUrl: string;
}

/** PUT /api/admin/oidc body. clientSecret: omit to keep, "" to clear. */
export type OidcSettingsInput = Omit<OidcSettings, "hasClientSecret" | "callbackUrl"> & { clientSecret?: string };

export interface InstanceSettings {
  /** Who may create groups. Creators become group admins. */
  groupCreation: "admins" | "everyone";
  /** Off: "public" repositories are treated as "internal" (signed-in users only) and new public visibility is refused. */
  allowPublicRepos: boolean;
  /** Who may create repositories in their personal namespace (forks included). Group repositories follow group roles. */
  personalRepoCreation: "admins" | "everyone";
  /** Default branch name of new repositories. */
  defaultBranch: string;
  /** Largest pack a single push may send, in bytes (git receive.maxInputSize); null is unlimited. */
  maxPushBytes: number | null;
  /** Days a pending repository invitation stays valid. */
  invitationExpiryDays: number;
}

export interface AuditEntry {
  id: number;
  at: Timestamp;
  actor: UserSummary | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
}

/** An OAuth client (MCP client) the user has authorized; GET /api/me/apps. */
export interface AuthorizedApp {
  clientId: string;
  clientName: string;
  scopes: TokenScope[];
  authorizedAt: Timestamp;
  lastUsedAt: Timestamp | null;
}

/** POST /api/admin/oidc/test response (discovery only). */
export type OidcTestResult = { ok: true; issuer: string; authorizationEndpoint: string } | { ok: false; error: string };

// Request bodies of the auth routes (internal-docs/api.md). Optional fields may be omitted.

export interface SetupRequest {
  name: string;
  email: string;
  /** Becomes the administrator's namespace; derived from the email when omitted. */
  handle?: string;
  /** At least 10 characters. */
  password: string;
  /** Required when the server was started with SETUP_TOKEN. */
  claimToken?: string;
}

export interface LoginRequest {
  /** Email address or handle. */
  login: string;
  password: string;
}

export interface UpdateMeRequest {
  name?: string;
  /** Renames the user's namespace: repository URLs change and old URLs stop working. */
  handle?: string;
}

export interface ChangePasswordRequest {
  /** Required when the user has a password and mustChangePassword is false. */
  currentPassword?: string;
  newPassword: string;
}

export interface CreateTokenRequest {
  name: string;
  /** `read` is always included; `admin` is only available to administrators. */
  scopes: TokenScope[];
  /** 1..365, or null for a token that never expires. */
  expiresInDays: number | null;
}

export interface AdminCreateUserRequest {
  name: string;
  email: string;
  /** Derived from the email when omitted. */
  handle?: string;
  role: SystemRole;
  /** At least 10 characters. Without a password the user is `invited` and signs in through OIDC. */
  password?: string;
  /** Default true when a password is given: the administrator knows it, so the user must replace it. */
  mustChangePassword?: boolean;
  /** `invited` (the default without a password) users are claimed by the first OIDC sign-in with their verified email. */
  status?: "active" | "invited";
}

export interface AdminUpdateUserRequest {
  name?: string;
  handle?: string;
  role?: SystemRole;
  status?: "active" | "disabled";
}

export interface AdminResetPasswordRequest {
  password: string;
  /** Default true. */
  mustChangePassword?: boolean;
}

export interface CreateGroupRequest {
  name: string;
  /** The group's namespace; derived from the name when omitted. */
  slug?: string;
  description?: string;
}

export interface UpdateGroupRequest {
  name?: string;
  /** Renames the group's namespace: repository URLs change and old URLs stop working. */
  slug?: string;
  description?: string;
}

/** DELETE /api/groups/:id body: the group's slug, typed to confirm. Deletes the group's repositories too. */
export interface DeleteGroupRequest {
  confirm: string;
}

export interface SetGroupMemberRequest {
  role: GroupRole;
}
