/**
 * Merging a change: merge commit, squash, fast-forward or rebase, built without a working tree and published with a
 * compare-and-swap ref update after the target branch's rules were checked.
 */
import { z } from "zod";
import { HEADS, ZERO_SHA } from "../../shared/refs";
import type { MergeMethod } from "../../shared/types";
import { atLeast } from "../../shared/roles";
import { audit } from "../auth/audit";
import type { PushEvent } from "../events";
import { mergeBase, repoGit } from "../git/read";
import { createCommit, RefUpdateConflict, updateRef } from "../git/write";
import { type App, type AppC, fail } from "../http";
import { protectionFor, refUpdateProblem } from "../protections-core";
import { gitIdentityOf, markPushed, repoFullName } from "../repos-core";
import { addEvent, allowedMethods, type ChangeRow, type Changes, effectiveMergeRole, getChange, loadChange, noun, openDuplicate, stamp } from "./core";
import { mergeTree, replay } from "./gitops";
import { loadTarget, type Req } from "./guard";
import { analyze, methodProblem } from "./mergeability";
import { presentChange } from "./present";
import { refreshHead } from "./sync";

const MAX_MESSAGE = 65_536;

const mergeSchema = z.object({
  method: z.enum(["merge", "squash", "fast_forward", "rebase"]).optional(),
  commitTitle: z.string().max(255).optional(),
  commitMessage: z.string().max(MAX_MESSAGE).optional(),
  expectedHeadSha: z.string().regex(/^[0-9a-fA-F]{40}$/, "Expected a full commit SHA").optional(),
  deleteSourceBranch: z.boolean().optional(),
});

type MergeInput = z.infer<typeof mergeSchema>;

/** The merge request may be sent without a body at all (every field is optional). */
async function optionalBody(c: AppC): Promise<MergeInput> {
  const raw = await c.req.text();
  let value: unknown = {};
  if (raw.trim()) {
    try {
      value = JSON.parse(raw);
    } catch {
      throw fail.invalid("Expected a JSON body");
    }
  }
  const parsed = mergeSchema.safeParse(value);
  if (!parsed.success) throw fail.invalid(z.prettifyError(parsed.error), parsed.error.issues);
  return parsed.data;
}

const clean = (value: string) => value.replace(/\u0000/g, "");

/**
 * The message of a merge commit or a squash commit. Defaults:
 *   merge request: "Merge branch 'feature' into 'main'", the title, "Merge request !12"
 *   pull request:  "Merge pull request #12 from alice/demo:feature", the title
 *   squash:        the title, the description, a reference to the change
 */
export function mergeMessage(change: ChangeRow, method: "merge" | "squash", sourceFullName: string | null, input: Pick<MergeInput, "commitTitle" | "commitMessage">): string {
  const reference = change.kind === "merge_request" ? `Merge request !${change.number}` : `Pull request #${change.number}`;
  let subject: string;
  let body: string;
  if (method === "merge") {
    subject = change.kind === "merge_request" ? `Merge branch '${change.source_branch}' into '${change.target_branch}'` : `Merge pull request #${change.number} from ${sourceFullName ?? "a fork"}:${change.source_branch}`;
    body = change.kind === "merge_request" ? `${change.title}\n\n${reference}` : change.title;
  } else {
    subject = change.title;
    body = [change.body.trim(), reference].filter(Boolean).join("\n\n");
  }
  const customTitle = input.commitTitle?.replace(/\s*[\r\n]+\s*/g, " ").trim();
  if (customTitle) subject = customTitle;
  if (input.commitMessage !== undefined) body = input.commitMessage.trim();
  return clean(`${subject}${body ? `\n\n${body}` : ""}\n`);
}

export function registerMergeRoute(app: App, svc: Changes) {
  const { ctx } = svc;
  const { db } = ctx;

  app.post("/api/repos/:owner/:repo/changes/:number{[0-9]+}/merge", async (c) => {
    const req = loadTarget(c, { mutation: true });
    const input = await optionalBody(c);
    const initial = loadChange(db, req.repo, c.req.param("number"));
    const outcome = await svc.lock.run(req.repo.id, () => mergeChange(req, initial.id, input));
    // Handlers take the repository's lock themselves, so the events are emitted after releasing it.
    for (const event of outcome.pushes) await ctx.events.emit("push", event);
    audit(c, "change.merge", { type: "change", id: initial.id }, { repo: repoFullName(db, req.repo), number: initial.number, method: outcome.method, mergeCommitSha: outcome.tip, deletedSourceBranch: outcome.pushes.length > 1 });
    return c.json(await presentChange(svc, req, getChange(db, initial.id)!));
  });

  /**
   * Merge requests that targeted the deleted source branch (stacked on this one) now target the branch this one was
   * merged into, so that they do not lose their target.
   */
  async function retargetStacked(r: ReturnType<typeof repoGit>, repoId: string, merged: ChangeRow, newTip: string, actorId: string) {
    const stacked = db.query("SELECT * FROM change_requests WHERE repo_id = ? AND state = 'open' AND target_branch = ? AND id != ?").all(repoId, merged.source_branch, merged.id) as ChangeRow[];
    for (const other of stacked) {
      if (other.source_repo_id && openDuplicate(db, repoId, other.source_repo_id, other.source_branch, merged.target_branch, other.id)) continue;
      const base = (await mergeBase(r, newTip, other.head_sha)) ?? other.base_sha;
      db.transaction(() => {
        db.query("UPDATE change_requests SET target_branch = ?, base_sha = ?, updated_at = ? WHERE id = ?").run(merged.target_branch, base, stamp(), other.id);
        addEvent(db, other.id, actorId, "target_changed", { from: merged.source_branch, to: merged.target_branch });
      })();
    }
  }

  async function mergeChange(req: Req, changeId: string, input: MergeInput): Promise<{ pushes: PushEvent[]; method: MergeMethod; tip: string }> {
    const { repo } = req;
    const user = req.user!;
    const level = req.access.level;
    let change = getChange(db, changeId);
    if (!change) throw fail.notFound("Merge request or pull request not found");
    const name = noun(change.kind);

    // Who may merge, and whether it can be merged at all.
    const roleNeeded = effectiveMergeRole(protectionFor(db, repo.id, change.target_branch));
    if (!atLeast(level, roleNeeded)) throw fail.forbidden(`Merging into ${change.target_branch} requires the ${roleNeeded} role on this repository`);
    if (change.state !== "open") throw fail.conflict(`This ${name} is already ${change.state}`);

    // The source branch may have moved without our noticing (a lost event): catch up before comparing heads.
    change = await refreshHead(svc, change, null);
    if (input.expectedHeadSha && input.expectedHeadSha.toLowerCase() !== change.head_sha)
      throw fail.conflict(`This ${name} changed since you looked at it (its head is now ${change.head_sha.slice(0, 7)}); review the new commits and merge again`, { headSha: change.head_sha });

    const analysis = await analyze(ctx, repo, change, { level, signedIn: true });
    const allowed = allowedMethods(repo);
    const method: MergeMethod = input.method ?? (allowed.includes(repo.default_merge_method) ? repo.default_merge_method : allowed[0]!);
    const problems = analysis.blockers.filter((b) => !["state", "role", "archived", "conflict", "method"].includes(b.kind)).map((b) => b.message);
    const problem = methodProblem(method, repo, analysis.facts, change.kind);
    if (problem && analysis.facts?.status !== "up_to_date") problems.push(problem);
    if (problems.length) throw fail.precondition(problems.join(" "), { blockers: problems, methods: analysis.methods });
    const targetSha = analysis.targetSha!;
    const headSha = change.head_sha;
    const targetRef = HEADS + change.target_branch;

    // Deleting the source branch is a courtesy that never stops a merge: it is skipped when the rules forbid it (the
    // default branch, protected branches) or when another open merge request still has it as its source.
    let deleteBranch = false;
    if (input.deleteSourceBranch && change.kind === "merge_request") {
      const blocked = refUpdateProblem(db, repo, level, { ref: HEADS + change.source_branch, oldSha: headSha, newSha: ZERO_SHA, forced: false });
      const needed = db.query("SELECT 1 FROM change_requests WHERE source_repo_id = ? AND source_branch = ? AND state = 'open' AND id != ?").get(repo.id, change.source_branch, change.id);
      deleteBranch = !blocked && !needed;
    }

    // Build the result without touching any ref.
    const r = repoGit(ctx.repos, repo.id);
    const merger = gitIdentityOf(ctx.config, user);
    const baseSha = await mergeBase(r, targetSha, headSha);
    let tip: string;
    if (method === "fast_forward") tip = headSha;
    else if (method === "rebase") {
      const result = await replay(r, targetSha, headSha, merger);
      if (!result.ok) throw fail.precondition(`The commits of this ${name} cannot be rebased onto ${change.target_branch}`, { blockers: [methodProblem("rebase", repo, { status: "conflict", conflicts: [], fastForward: false, rebase: result.reason }, change.kind) ?? "The commits cannot be rebased"] });
      tip = result.tip;
    } else {
      const merged = await mergeTree(r, targetSha, headSha);
      if (merged.kind !== "clean") throw fail.precondition(`The branches conflict; resolve the conflicts locally and push`, { blockers: [`The branches conflict${merged.kind === "conflict" ? ` in ${merged.conflicts.slice(0, 5).join(", ")}` : ""}.`] });
      const source = analysis.sourceRepo;
      const message = mergeMessage(change, method, change.kind === "pull_request" && source ? repoFullName(db, source) : null, input);
      tip = await createCommit(r, { tree: merged.tree, parents: method === "merge" ? [targetSha, headSha] : [targetSha], message, author: merger });
    }

    // The rules of the target branch, then publish with a compare-and-swap.
    const update = { ref: targetRef, oldSha: targetSha, newSha: tip, forced: false };
    const rejected = refUpdateProblem(db, repo, level, update, { viaMerge: true });
    if (rejected) throw fail.forbidden(rejected);
    try {
      await updateRef(r, targetRef, tip, targetSha, "merge");
    } catch (error) {
      if (error instanceof RefUpdateConflict) throw fail.conflict(`${change.target_branch} was updated while this ${name} was being merged; try again`);
      throw error;
    }
    const at = stamp();
    let mergedEvent = "";
    db.transaction(() => {
      db.query(
        "UPDATE change_requests SET state = 'merged', merge_commit_sha = ?, merge_method = ?, merged_by = ?, merged_at = ?, base_sha = ?, updated_at = ? WHERE id = ?",
      ).run(tip, method, user.id, at, baseSha, at, change!.id);
      mergedEvent = addEvent(db, change!.id, user.id, "merged", { method, mergeCommitSha: tip });
    })();
    markPushed(db, repo.id);
    const pushes: PushEvent[] = [{ repoId: repo.id, actorId: user.id, updates: [{ ref: targetRef, oldSha: targetSha, newSha: tip }], source: "merge" }];

    if (input.deleteSourceBranch && change.kind === "merge_request") {
      let deleted = false;
      if (deleteBranch) {
        const sourceRef = HEADS + change.source_branch;
        try {
          await updateRef(r, sourceRef, ZERO_SHA, headSha, "merge: delete the source branch");
          deleted = true;
          pushes.push({ repoId: repo.id, actorId: user.id, updates: [{ ref: sourceRef, oldSha: headSha, newSha: ZERO_SHA }], source: "merge" });
          await retargetStacked(r, repo.id, change, tip, user.id);
        } catch (error) {
          if (!(error instanceof RefUpdateConflict)) throw error; // the branch has new commits: keep it
        }
      }
      db.query("UPDATE change_events SET data = ? WHERE id = ?").run(JSON.stringify({ method, mergeCommitSha: tip, sourceBranchDeleted: deleted }), mergedEvent);
    }
    return { pushes, method, tip };
  }
}
