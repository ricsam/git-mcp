/**
 * In-process events between modules. Publishers: the git module (pushes over HTTP and SSH, after post-receive),
 * the browse module (commits and branches made through the API, commit statuses), the changes module (merges) and the
 * repos module (repository lifecycle). Subscribers register in their module's register(). Handlers run after the change
 * is committed; a failing handler is logged and never affects the publisher or other handlers.
 */
import type { CommitStatusState } from "../shared/types";

export interface RefUpdate {
  /** Full ref name, e.g. refs/heads/main. */
  ref: string;
  /** ZERO_SHA when the ref was created. */
  oldSha: string;
  /** ZERO_SHA when the ref was deleted. */
  newSha: string;
}

export interface PushEvent {
  repoId: string;
  /** The user who pushed or acted; null for deploy keys and system actions. */
  actorId: string | null;
  updates: RefUpdate[];
  /** How the refs changed. */
  source: "push" | "merge" | "api";
}

export interface RepoEvent {
  repoId: string;
  actorId: string | null;
}

/** A status was reported on a commit (POST /api/repos/:owner/:repo/statuses/:sha). */
export interface CommitStatusEvent extends RepoEvent {
  /** The new status's ID. */
  statusId: string;
  /** Full commit SHA. */
  sha: string;
  context: string;
  state: CommitStatusState;
}

export interface EventMap {
  /** Refs of a repository changed (after the update). */
  push: PushEvent;
  /** A commit status was recorded (after it was stored). */
  "commit.status": CommitStatusEvent;
  "repo.created": RepoEvent & { forkOf: string | null };
  /** Emitted before the repository row and its directory are removed. */
  "repo.deleting": RepoEvent;
  "repo.renamed": RepoEvent & { from: string; to: string };
  "repo.visibility": RepoEvent & { from: string; to: string };
}

type Handler<T> = (event: T) => void | Promise<void>;

export class EventBus {
  private handlers = new Map<keyof EventMap, Handler<any>[]>();
  private pending = new Set<Promise<void>>();

  on<K extends keyof EventMap>(name: K, handler: Handler<EventMap[K]>): () => void {
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
    return () => {
      const current = this.handlers.get(name) ?? [];
      this.handlers.set(
        name,
        current.filter((h) => h !== handler),
      );
    };
  }

  /** Runs every handler; resolves when all have finished (errors are logged, never thrown). */
  emit<K extends keyof EventMap>(name: K, event: EventMap[K]): Promise<void> {
    const handlers = [...(this.handlers.get(name) ?? [])];
    const run = (async () => {
      for (const handler of handlers) {
        try {
          await handler(event);
        } catch (error) {
          console.error(`Event handler for ${name} failed`, error);
        }
      }
    })();
    this.pending.add(run);
    void run.finally(() => this.pending.delete(run));
    return run;
  }

  /** Waits for every handler that is still running (tests, shutdown). */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }
}
