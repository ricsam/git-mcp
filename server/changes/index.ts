import type { ServerModule } from "../module";
import { registerConversationRoutes } from "./conversation";
import { KeyedMutex } from "./core";
import { registerMergeRoute } from "./merge";
import { mergeabilityMigrations, pruneMergeability } from "./mergeability";
import { listMigrations, registerChangeRoutes } from "./routes";
import { registerSync } from "./sync";

/**
 * Merge requests (a branch of the same repository, opened by people with write access) and pull requests (a branch
 * of a fork, opened by anyone who can read the target). The contract is internal-docs/api.md (changes).
 *
 * Files: routes (list, open, read, edit, close, commits, diff), conversation (comments, reviews, timeline), merge
 * (the merge methods), sync (push synchronization), mergeability (what can merge and what blocks it, cached per
 * target and head commit), positions (inline comment anchors, outdated detection), gitops (merge-tree, rebase replay),
 * present (the ChangeRequest DTO), guard (loading the target repository), core (rows, lock, summaries, verdicts).
 */
export const changesModule: ServerModule = {
  name: "changes",
  // Released migrations are append-only: changes:001 (the mergeability cache), then changes:002 (the list by update).
  migrations: [...mergeabilityMigrations, ...listMigrations],
  register(app, ctx) {
    const svc = { ctx, lock: new KeyedMutex() };
    registerChangeRoutes(app, svc);
    registerConversationRoutes(app, svc);
    registerMergeRoute(app, svc);
    registerSync(svc);
  },
  start(ctx) {
    pruneMergeability(ctx);
    const timer = setInterval(() => pruneMergeability(ctx), 6 * 60 * 60 * 1000);
    timer.unref?.();
    return () => clearInterval(timer);
  },
};
