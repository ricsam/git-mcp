/**
 * Bare repositories on disk: DATA_DIR/repos/<first two characters of the ID>/<repository ID>.git. Paths depend only
 * on the repository ID, so renaming or transferring a repository never moves it. Deleted repositories are moved to
 * DATA_DIR/repos/.trash first and removed in the background.
 */
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { branchRef, ZERO_SHA } from "../../shared/refs";
import { Git } from "./exec";

export interface Identity {
  name: string;
  email: string;
  /** Default: now. */
  date?: Date;
}

/** Environment for commits made by the server on behalf of a person. */
export function identityEnv(author: Identity, committer: Identity = author): Record<string, string> {
  const date = (d?: Date) => `${Math.floor((d ?? new Date()).getTime() / 1000)} +0000`;
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: date(author.date),
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
    GIT_COMMITTER_DATE: date(committer.date),
  };
}

const ID = /^[0-9a-f-]{36}$/;

/** Configuration every repository gets at creation (and forks get after cloning). */
const REPO_CONFIG: [string, string][] = [
  ["core.logAllRefUpdates", "always"],
  ["receive.fsckObjects", "true"],
  ["receive.denyNonFastForwards", "false"], // branch rules are enforced by the pre-receive hook
  ["receive.denyDeletes", "false"],
  ["uploadpack.allowFilter", "true"],
  ["repack.writeBitmaps", "true"],
];

export class RepoStore {
  readonly git: Git;

  constructor(
    readonly reposDir: string,
    gitBin: string,
    homeDir: string,
  ) {
    this.git = new Git(gitBin, homeDir);
  }

  /** The bare repository directory of a repository ID. */
  path(repoId: string): string {
    if (!ID.test(repoId)) throw new Error("Invalid repository ID");
    return join(this.reposDir, repoId.slice(0, 2), `${repoId}.git`);
  }

  exists(repoId: string): boolean {
    return existsSync(join(this.path(repoId), "HEAD"));
  }

  private async configure(gitDir: string, defaultBranch: string) {
    for (const [key, value] of REPO_CONFIG) await this.git.run(["config", key, value], { gitDir });
    await this.git.run(["symbolic-ref", "HEAD", branchRef(defaultBranch)], { gitDir });
  }

  /** Creates an empty bare repository whose HEAD points at the default branch. */
  async init(repoId: string, defaultBranch: string): Promise<string> {
    const dir = this.path(repoId);
    await mkdir(join(this.reposDir, repoId.slice(0, 2)), { recursive: true });
    if (existsSync(dir)) throw new Error(`Repository directory already exists: ${repoId}`);
    await this.git.run(["init", "--bare", "--quiet", `--initial-branch=${defaultBranch}`, dir]);
    await this.configure(dir, defaultBranch);
    return dir;
  }

  /**
   * Creates a fork: a bare clone of the source's branches and tags (hard-linked objects on the same filesystem, so
   * forks start cheap). Server-managed refs (merge/pull request heads) are not copied.
   */
  async fork(sourceId: string, targetId: string, defaultBranch: string): Promise<string> {
    const dir = this.path(targetId);
    await mkdir(join(this.reposDir, targetId.slice(0, 2)), { recursive: true });
    if (existsSync(dir)) throw new Error(`Repository directory already exists: ${targetId}`);
    await this.git.run(["clone", "--bare", "--quiet", "--local", "--", this.path(sourceId), dir], { timeoutMs: 10 * 60_000 });
    await this.git.run(["remote", "remove", "origin"], { gitDir: dir, okCodes: [0, 2] });
    await this.configure(dir, defaultBranch);
    return dir;
  }

  /** Removes a repository directory (moved aside at once, deleted in the background). */
  async remove(repoId: string): Promise<void> {
    const dir = this.path(repoId);
    if (!existsSync(dir)) return;
    const trash = join(this.reposDir, ".trash");
    await mkdir(trash, { recursive: true });
    const target = join(trash, `${repoId}-${Date.now()}`);
    await rename(dir, target);
    void rm(target, { recursive: true, force: true }).catch((error) => console.error(`Could not delete ${target}`, error));
  }

  /** Deletes leftovers of earlier removals (call at startup). */
  async emptyTrash(): Promise<void> {
    await rm(join(this.reposDir, ".trash"), { recursive: true, force: true });
  }

  /**
   * Writes a root commit with the given files to a branch that must not exist yet (e.g. README.md for a new
   * repository). Returns the commit SHA.
   */
  async writeInitialCommit(repoId: string, branch: string, files: { path: string; content: string }[], message: string, author: Identity): Promise<string> {
    const gitDir = this.path(repoId);
    const entries: string[] = [];
    for (const file of files) {
      if (file.path.includes("/") || !file.path || file.path.startsWith(".git")) throw new Error("Initial files must be plain top-level names");
      const sha = (await this.git.text(["hash-object", "-w", "--stdin"], { gitDir, input: file.content })).trim();
      entries.push(`100644 blob ${sha}\t${file.path}`);
    }
    const tree = (await this.git.text(["mktree"], { gitDir, input: entries.join("\n") + "\n" })).trim();
    const commit = (await this.git.text(["commit-tree", tree, "-F", "-"], { gitDir, input: message, env: identityEnv(author) })).trim();
    await this.git.run(["update-ref", "-m", "initial commit", branchRef(branch), commit, ZERO_SHA], { gitDir });
    return commit;
  }
}
