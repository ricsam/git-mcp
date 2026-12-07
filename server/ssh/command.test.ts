import { describe, expect, test } from "bun:test";
import type { GitService } from "../git/service";
import { INVALID_REPOSITORY, parseGitCommand, UNSUPPORTED_COMMAND } from "./command";

const ok = (service: GitService, owner: string, repo: string) => ({ ok: true as const, service, owner, repo });

describe("parseGitCommand", () => {
  test("accepts the spellings git clients send", () => {
    expect(parseGitCommand("git-upload-pack 'alice/demo.git'")).toEqual(ok("upload-pack", "alice", "demo"));
    expect(parseGitCommand("git-upload-pack '/alice/demo.git'")).toEqual(ok("upload-pack", "alice", "demo"));
    expect(parseGitCommand("git-receive-pack 'alice/demo'")).toEqual(ok("receive-pack", "alice", "demo"));
    expect(parseGitCommand("git-receive-pack '/alice/demo'")).toEqual(ok("receive-pack", "alice", "demo"));
    expect(parseGitCommand("git-upload-archive 'alice/demo.git'")).toEqual(ok("upload-archive", "alice", "demo"));
    expect(parseGitCommand("git upload-pack 'alice/demo.git'")).toEqual(ok("upload-pack", "alice", "demo"));
    expect(parseGitCommand("git receive-pack '/alice/demo.git'")).toEqual(ok("receive-pack", "alice", "demo"));
    expect(parseGitCommand('git-upload-pack "alice/demo.git"')).toEqual(ok("upload-pack", "alice", "demo"));
    expect(parseGitCommand("git-upload-pack alice/demo.git")).toEqual(ok("upload-pack", "alice", "demo"));
    expect(parseGitCommand("git-upload-pack   '/alice/demo.git/'  ")).toEqual(ok("upload-pack", "alice", "demo"));
  });

  test("keeps the case and dots of names (lookups ignore case) and strips only a final .git", () => {
    expect(parseGitCommand("git-upload-pack 'Alice/My.Repo.git'")).toEqual(ok("upload-pack", "Alice", "My.Repo"));
    expect(parseGitCommand("git-upload-pack 'alice/demo.GIT'")).toEqual(ok("upload-pack", "alice", "demo"));
    expect(parseGitCommand("git-upload-pack 'a.b_c-d/x-y_z.1'")).toEqual(ok("upload-pack", "a.b_c-d", "x-y_z.1"));
  });

  test("refuses everything that is not a git transport command", () => {
    for (const command of [
      "",
      "ls",
      "bash",
      "sh -c 'git-upload-pack alice/demo'",
      "scp -t /tmp",
      "git-lfs-authenticate 'alice/demo.git' download",
      "git-upload-pack-evil 'alice/demo'",
      "git-upload-pack",
      "git upload-pack",
      "git log 'alice/demo'",
      "git-shell -c 'git-upload-pack alice/demo'",
      "git-upload-pack 'alice/demo'; id",
      "git-upload-pack 'alice/demo'\nid",
      "x".repeat(600),
    ]) {
      const result = parseGitCommand(command);
      expect(result.ok).toBe(false);
      if (!result.ok) expect([UNSUPPORTED_COMMAND, INVALID_REPOSITORY]).toContain(result.message);
    }
    expect(parseGitCommand("ls")).toEqual({ ok: false, message: UNSUPPORTED_COMMAND });
  });

  test("refuses repository paths that are not exactly owner/repo", () => {
    for (const argument of [
      "''",
      "'alice'",
      "'alice/'",
      "'/alice'",
      "'alice/demo/extra'",
      "'a/b/c.git'",
      "'../etc/passwd'",
      "'alice/..'",
      "'alice/../demo'",
      "'alice/.hidden'",
      "'-alice/demo'",
      "'alice/-demo'",
      "'alice/de mo'",
      "'alice/demo\\'",
      "'alice/demo",
      "alice/demo'",
      "'alice/dem$o'",
      "'alice/dem`o`'",
      "'alice/demo;rm'",
      "'ali*ce/demo'",
      "'alice/.git'",
      "'alice/a..b'",
      "'~alice/demo'",
      "'//alice/demo'",
      `'${"a".repeat(65)}/demo'`,
      `'alice/${"a".repeat(129)}'`,
    ]) {
      expect(parseGitCommand(`git-upload-pack ${argument}`)).toEqual({ ok: false, message: INVALID_REPOSITORY });
    }
  });
});
