/**
 * What an SSH exec request may ask for: git's own transport commands on one repository, in the spellings git clients
 * and other tools send them.
 *
 *   git-upload-pack 'owner/repo.git'      (git, with single quotes)
 *   git-receive-pack '/owner/repo'        (a leading slash, no .git: ssh:// URLs and some clients)
 *   git upload-pack "owner/repo.git"      (the two-word spelling, double quotes)
 *   git-upload-archive owner/repo.git     (no quotes at all)
 *
 * Nothing else is parsed: the repository is looked up by its two names, never used as a path.
 */
import { stripDotGit } from "../../shared/names";
import type { GitService } from "../git/service";

export type GitCommand = { ok: true; service: GitService; owner: string; repo: string } | { ok: false; message: string };

export const UNSUPPORTED_COMMAND = "Unsupported command. This server only runs git-upload-pack, git-receive-pack and git-upload-archive.";
export const INVALID_REPOSITORY = "Invalid repository path. Use the form owner/repo.git.";

const MAX_COMMAND_LENGTH = 512;
const SERVICES: Record<string, GitService> = {
  "git-upload-pack": "upload-pack",
  "git upload-pack": "upload-pack",
  "git-receive-pack": "receive-pack",
  "git receive-pack": "receive-pack",
  "git-upload-archive": "upload-archive",
  "git upload-archive": "upload-archive",
};

/** One path segment: letters, digits, dots, dashes and underscores; never starting with a dot or a dash. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export function parseGitCommand(command: string): GitCommand {
  if (typeof command !== "string" || command.length === 0 || command.length > MAX_COMMAND_LENGTH || /[\u0000-\u001f\u007f]/.test(command)) return { ok: false, message: UNSUPPORTED_COMMAND };
  const match = /^(git-(?:upload-pack|receive-pack|upload-archive)|git (?:upload-pack|receive-pack|upload-archive))[ \t]+(\S.*?)[ \t]*$/.exec(command);
  if (!match) return { ok: false, message: UNSUPPORTED_COMMAND };
  const service = SERVICES[match[1]!]!;
  let argument = match[2]!;
  const quote = argument[0];
  if (quote === "'" || quote === '"') {
    if (argument.length < 2 || argument[argument.length - 1] !== quote) return { ok: false, message: INVALID_REPOSITORY };
    argument = argument.slice(1, -1);
  }
  let path = argument.startsWith("/") ? argument.slice(1) : argument;
  if (path.endsWith("/")) path = path.slice(0, -1);
  const parts = path.split("/");
  if (parts.length !== 2) return { ok: false, message: INVALID_REPOSITORY };
  const [owner, name] = parts as [string, string];
  const repo = stripDotGit(name);
  if (owner.length > 64 || repo.length > 128 || !SEGMENT.test(owner) || !SEGMENT.test(repo) || repo.includes("..")) return { ok: false, message: INVALID_REPOSITORY };
  return { ok: true, service, owner, repo };
}
