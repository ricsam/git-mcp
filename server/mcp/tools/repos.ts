/** Who am I, repositories and groups: orientation tools, plus forking. */
import { z } from "zod";
import type { Group, GroupDetail, Me, Page, RepoSummary, Repository } from "../../../shared/types";
import { abilities, groupLine, repoLine, repositoryFacts } from "../render";
import { RestError } from "../rest";
import { oneLine, plural, untrusted } from "../text";
import {
  READ_ONLY,
  type ToolContext,
  UNTRUSTED_DESCRIPTION,
  additive,
  compact,
  cursorField,
  defineTool,
  limitField,
  line,
  pageFooter,
  parseRepo,
  repoField,
} from "./common";

const summaryData = (repo: RepoSummary) =>
  compact({
    fullName: repo.fullName,
    visibility: repo.visibility,
    defaultBranch: repo.defaultBranch,
    description: repo.description || null,
    empty: repo.empty || null,
    archived: repo.archived || null,
    forkOf: repo.parent?.fullName ?? null,
    openMergeRequests: repo.openMergeRequests || null,
    openPullRequests: repo.openPullRequests || null,
    updatedAt: repo.updatedAt,
    pushedAt: repo.pushedAt,
  });

function repositoryData(repo: Repository) {
  return {
    ...summaryData(repo),
    id: repo.id,
    role: repo.permissions.role,
    permissions: repo.permissions,
    settings: repo.settings,
    cloneUrls: repo.cloneUrls,
    counts: { branches: repo.branchCount, tags: repo.tagCount, forks: repo.forkCount },
  };
}

export const repoTools = [
  defineTool({
    name: "whoami",
    title: "Who am I",
    description:
      "Show who this connection acts as: the signed-in user, what the connection may do (read, and whether it can write), the user's instance role, their groups and pending repository invitations. Call this first. Everything else is limited to what this user can see and do; a connection without write access has no tools that change anything, and this tells you why.",
    write: false,
    annotations: READ_ONLY,
    input: {},
    async run(_input, ctx) {
      const me = await ctx.rest.json<Me>("GET", "/api/me");
      const scopes = me.auth.scopes;
      const canWrite = scopes.includes("write");
      const lines: string[] = [];
      lines.push(`You are ${oneLine(me.user.name, 100)} (@${me.user.handle})${me.user.email ? `, ${me.user.email}` : ""} on ${ctx.baseUrl}. Instance role: ${me.user.role}.`);
      if (me.user.role === "admin") lines.push("As an instance administrator you have admin access to every repository on this server, private ones of other people included: be deliberate about what you read and change.");
      lines.push(`This connection has the scopes: ${scopes.filter((scope) => scope !== "admin").join(", ") || "none"}.`);
      lines.push(
        canWrite
          ? "Write tools are available (commit_files, create_branch, fork_repository, create_change, comment_on_change, review_change, merge_change, update_change); what you can change in a repository still depends on the user's role there."
          : "This connection is read-only: its token has no write scope, so the tools that commit, create branches, fork, open, review, merge or update changes are not available. If the user wants you to make changes, they must reconnect with write access (OAuth: approve the write scope; personal token: create one with the write scope).",
      );
      lines.push("");
      lines.push(me.groups.length ? `Groups (${me.groups.length}):` : "You are not a member of any group.");
      const groups = me.groups.map((group) => `${group.slug} (${group.myRole ?? "member"})`);
      if (groups.length) lines.push(untrusted(me.groups.map((group) => `${group.slug} — ${oneLine(group.name, 80)} — your role: ${group.myRole ?? "member"}`).join("\n")));
      if (me.pendingInvitations) lines.push("", `${plural(me.pendingInvitations, "repository invitation")} pending: the user accepts them in the web app (${ctx.baseUrl}/settings/invitations); until then those repositories are not readable.`);
      return {
        text: lines.join("\n"),
        data: {
          user: { id: me.user.id, name: me.user.name, handle: me.user.handle, email: me.user.email, role: me.user.role },
          scopes: scopes.filter((scope) => scope !== "admin"),
          canWrite,
          groups: groups.length ? me.groups.map((group) => ({ slug: group.slug, name: group.name, role: group.myRole })) : [],
          pendingInvitations: me.pendingInvitations,
          server: ctx.baseUrl,
        },
      };
    },
  }),

  defineTool({
    name: "list_repositories",
    title: "List repositories",
    description:
      "List repositories the user can read, most recently updated first: private ones they have a role in, every internal one, and every public one. Filter by owner (a user's handle or a group's slug) with namespace, by text with query (matches name and description), or choose scope: explore (default: everything readable), mine (the user's own namespace) or member (repositories where the user has a role, directly or through a group). Each entry shows owner/name, visibility, fork status, default branch and open merge and pull request counts. Use the owner/name with every other tool." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      namespace: line(100).optional().describe("Only repositories of this owner: a user's handle or a group's slug."),
      query: line(200).optional().describe("Text to look for in repository names and descriptions."),
      scope: z.enum(["explore", "mine", "member"]).optional().describe("explore (default): every repository you can read; mine: your own namespace; member: repositories where you have a role. Ignored with namespace."),
      visibility: z.enum(["private", "internal", "public"]).optional().describe("Only repositories with this visibility."),
      sort: z.enum(["updated", "name", "created", "pushed"]).optional().describe("Sort order (default updated: most recently updated first)."),
      limit: limitField(),
      cursor: cursorField,
    },
    async run(input, ctx) {
      let page: Page<RepoSummary>;
      let heading: string;
      if (input.namespace !== undefined) {
        page = await ctx.rest.json<Page<RepoSummary>>("GET", `/api/namespaces/${encodeURIComponent(input.namespace)}/repos`, {
          query: { q: input.query, sort: input.sort, cursor: input.cursor, limit: input.limit },
        });
        if (input.visibility) page = { ...page, items: page.items.filter((repo) => repo.visibility === input.visibility) };
        heading = `Repositories of ${input.namespace} that you can read`;
      } else {
        const scope = input.scope ?? "explore";
        page = await ctx.rest.json<Page<RepoSummary>>("GET", "/api/repos", {
          query: { scope, q: input.query, visibility: input.visibility, sort: input.sort, cursor: input.cursor, limit: input.limit },
        });
        heading = scope === "mine" ? "Repositories in your personal namespace" : scope === "member" ? "Repositories where you have a role" : "Repositories you can read";
      }
      const filters = [input.query ? `matching "${oneLine(input.query, 80)}"` : null, input.visibility ?? null].filter(Boolean);
      const text = [`${heading}${filters.length ? ` (${filters.join(", ")})` : ""}: ${page.items.length}${page.nextCursor ? " on this page" : ""}.`];
      if (page.items.length) text.push("", untrusted(page.items.map(repoLine).join("\n")));
      else text.push("No repositories found.");
      text.push("", page.nextCursor ? pageFooter(page.nextCursor, "repositories") : "", "Use get_repository for details; list_directory and read_file browse one.");
      return {
        text: text.join("\n").replace(/\n{3,}/g, "\n\n"),
        data: { repositories: page.items.map(summaryData), nextCursor: page.nextCursor },
      };
    },
  }),

  defineTool({
    name: "get_repository",
    title: "Describe a repository",
    description:
      "Describe one repository: visibility, default branch, description, clone URLs, counts of branches, tags, forks and open merge and pull requests, merge settings, and exactly what the user may do there (their role: read, write, maintain or admin). Check this before trying to change something." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: { repo: repoField },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const repo = await ctx.rest.json<Repository>("GET", address.api);
      const text = [repositoryFacts(repo, ctx.urls)];
      if (repo.description) text.push("", "Description:", untrusted(repo.description));
      text.push("", repo.empty ? "The repository is empty: list_directory and read_file have nothing to show yet." : "Browse with list_directory and read_file (start with its README), list_branches, list_commits, list_changes.");
      return { text: text.join("\n"), data: repositoryData(repo) };
    },
  }),

  defineTool({
    name: "list_groups",
    title: "List groups",
    description:
      "List groups with the user's role in each (read, write, maintain or admin; a group's role applies to every repository in the group's namespace) and member and repository counts. By default only the groups the user belongs to; scope all lists every group on the server (group names are not secret). A group's slug is also the owner of its repositories: acme/website." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      scope: z.enum(["mine", "all"]).optional().describe("mine (default): groups the user belongs to; all: every group."),
      query: line(100).optional().describe("Text to look for in group names and slugs."),
    },
    async run(input, ctx) {
      const groups = await ctx.rest.json<Group[]>("GET", "/api/groups", { query: { scope: input.scope ?? "mine", q: input.query } });
      const header = `${input.scope === "all" ? "Groups on this server" : "Groups you belong to"}: ${groups.length}.`;
      return {
        text: groups.length ? [header, "", untrusted(groups.map(groupLine).join("\n")), "", "list_repositories with namespace=<slug> lists a group's repositories."].join("\n") : `${header} None.`,
        data: { groups: groups.map((group) => compact({ slug: group.slug, name: group.name, role: group.myRole, memberCount: group.memberCount, repoCount: group.repoCount })) },
      };
    },
  }),

  defineTool({
    name: "get_group",
    title: "Describe a group",
    description:
      "Show one group and its members with their roles (who administers it, who can write). Members are listed for signed-in users. Useful to find out who can approve or merge in the group's repositories." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: { group: line(100).describe("The group's slug (or ID).") },
    async run(input, ctx) {
      const detail = await ctx.rest.json<GroupDetail>("GET", `/api/groups/${encodeURIComponent(input.group)}`);
      const { group } = detail;
      const lines = [
        `Group ${group.slug} — your role: ${group.myRole ?? "not a member"}; ${plural(group.memberCount, "member")}; ${plural(group.repoCount, "repository", "repositories")} visible to you.`,
        `Its repositories are owned as ${group.slug}/<name>; list_repositories with namespace=${group.slug} lists them.`,
        "",
        untrusted([`${group.name}${group.description ? ` — ${oneLine(group.description, 300)}` : ""}`, ...detail.members.map((member) => `@${member.user.handle} (${oneLine(member.user.name, 80)}) — ${member.role}`)].join("\n")),
      ];
      return {
        text: lines.join("\n"),
        data: {
          slug: group.slug,
          name: group.name,
          role: group.myRole,
          members: detail.members.map((member) => ({ handle: member.user.handle, name: member.user.name, role: member.role })),
        },
      };
    },
  }),

  defineTool({
    name: "fork_repository",
    title: "Fork a repository",
    description:
      "Fork a repository you can read into your own namespace (or a group namespace where you may create repositories). A fork keeps the source's visibility. This is how you contribute to a repository you cannot push to: fork it, commit_files to a branch of the fork, then create_change on the original with sourceRepo set to the fork (a pull request). Fails with a conflict when the name is taken in the target namespace (the error then names your existing fork of this repository, if any) and when the source disables forking. Needs the write scope.",
    write: true,
    annotations: additive(),
    input: {
      repo: repoField.describe("The repository to fork, as owner/name."),
      namespace: line(100).optional().describe("Handle or group slug to create the fork in (default: the user's own namespace)."),
      name: line(100).optional().describe("Name of the fork (default: the source's name)."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      let fork: Repository;
      try {
        fork = await ctx.rest.json<Repository>("POST", `${address.api}/forks`, { json: { namespace: input.namespace, name: input.name } });
      } catch (error) {
        if (error instanceof RestError && error.code === "conflict") {
          const existing = await existingForks(ctx, address.api, input.namespace).catch(() => []);
          if (existing.length) throw new RestError(error.status, error.code, `${error.message}. You already have ${existing.length === 1 ? "a fork" : "forks"} of ${address.fullName}: ${existing.join(", ")}. Use ${existing.length === 1 ? "it" : "one of them"} (commit_files, then create_change with sourceRepo).`, error.details);
        }
        throw error;
      }
      const text = [
        `Forked ${address.fullName} to ${fork.fullName} (${fork.visibility}, default branch ${fork.defaultBranch}).`,
        `URL: ${ctx.urls.repo(fork.fullName)}`,
        `Next: commit_files with repo=${fork.fullName} and a new branch, then create_change with repo=${address.fullName}, sourceRepo=${fork.fullName} and that branch as sourceBranch.`,
        `You can on the fork: ${abilities(fork).join("; ")}.`,
      ];
      return { text: text.join("\n"), data: repositoryData(fork) };
    },
  }),
];

/** The caller's own forks of a repository (full names), for the "name taken" hint. */
async function existingForks(ctx: ToolContext, repoApi: string, namespace: string | undefined): Promise<string[]> {
  const me = await ctx.rest.json<Me>("GET", "/api/me");
  const owner = (namespace ?? me.user.handle).toLowerCase();
  const forks = await ctx.rest.json<Page<RepoSummary>>("GET", `${repoApi}/forks`, { query: { limit: 100 } });
  return forks.items.filter((fork) => fork.owner.path.toLowerCase() === owner).map((fork) => fork.fullName);
}
