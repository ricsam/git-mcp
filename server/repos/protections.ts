/**
 * Branch protection rules (the rule set itself, refUpdateProblem, lives in server/protections-core.ts and is shared
 * with git pushes, the commit API and merging). Listing needs write; creating, changing and deleting need maintain.
 * Archived repositories refuse changes.
 */
import { z } from "zod";
import { patternProblem } from "../../shared/refs";
import { MAX_REQUIRED_STATUS_CHECKS, statusContextProblem } from "../../shared/statuses";
import { audit } from "../auth/audit";
import { now } from "../db";
import { type App, type AppContext, fail } from "../http";
import { listProtections, type ProtectionRow, toBranchProtection } from "../protections-core";
import { loadRepo } from "./guard";
import { isUniqueViolation, readBody, roleField } from "./util";

/** More rules than this are never useful, and every push evaluates all of them. */
export const MAX_PROTECTIONS_PER_REPO = 100;

const fields = {
  pattern: z.string().max(250),
  pushRole: z.union([roleField, z.literal("nobody")]),
  mergeRole: roleField,
  allowForcePush: z.boolean(),
  allowDeletion: z.boolean(),
  requiredApprovals: z.number().int("requiredApprovals must be a whole number").min(0, "requiredApprovals cannot be negative").max(10, "requiredApprovals can be 10 at most"),
  dismissStaleApprovals: z.boolean(),
  requiredStatusChecks: z.array(z.string().max(1000)).max(5 * MAX_REQUIRED_STATUS_CHECKS, `requiredStatusChecks can list ${MAX_REQUIRED_STATUS_CHECKS} contexts at most`),
};

/** Only the pattern is required; the rest defaults to what protects least: pushing needs write, merging needs write. */
const createSchema = z.object(fields).partial().required({ pattern: true }).strict();
const updateSchema = z.object(fields).partial().strict();

function checkPattern(pattern: string) {
  const problem = patternProblem(pattern);
  if (problem) throw fail.invalid(problem);
}

/** Required status check contexts as stored: trimmed, checked like the contexts of statuses, each once (in the order given). */
function requiredChecks(raw: string[]): string {
  const contexts: string[] = [];
  for (const [index, value] of raw.entries()) {
    const context = value.trim();
    const problem = statusContextProblem(context);
    if (problem) throw fail.invalid(`requiredStatusChecks[${index}]: ${problem}`);
    if (!contexts.includes(context)) contexts.push(context);
  }
  if (contexts.length > MAX_REQUIRED_STATUS_CHECKS) throw fail.invalid(`requiredStatusChecks can list ${MAX_REQUIRED_STATUS_CHECKS} contexts at most`);
  return JSON.stringify(contexts);
}

export function registerProtectionRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  const duplicate = (pattern: string) => fail.conflict(`A rule for ${pattern} already exists`);

  function loadProtection(repoId: string, id: string): ProtectionRow {
    const row = db.query("SELECT * FROM branch_protections WHERE id = ? AND repo_id = ?").get(id, repoId) as ProtectionRow | null;
    if (!row) throw fail.notFound("Branch protection rule not found");
    return row;
  }

  app.get("/api/repos/:owner/:repo/protections", (c) => {
    const rq = loadRepo(c, "write");
    return c.json(listProtections(db, rq.repo.id).map(toBranchProtection));
  });

  app.post("/api/repos/:owner/:repo/protections", async (c) => {
    const rq = loadRepo(c, "maintain", { mutation: true });
    const input = await readBody(c, createSchema);
    checkPattern(input.pattern);
    const checks = requiredChecks(input.requiredStatusChecks ?? []);
    const id = crypto.randomUUID();
    const at = now();
    try {
      db.transaction(() => {
        const count = (db.query("SELECT count(*) AS n FROM branch_protections WHERE repo_id = ?").get(rq.repo.id) as { n: number }).n;
        if (count >= MAX_PROTECTIONS_PER_REPO) throw fail.conflict(`A repository can have ${MAX_PROTECTIONS_PER_REPO} branch protection rules at most`);
        db.query(
          `INSERT INTO branch_protections (id, repo_id, pattern, push_role, merge_role, allow_force_push, allow_deletion, required_approvals, dismiss_stale_approvals, required_status_checks, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          rq.repo.id,
          input.pattern,
          input.pushRole ?? "write",
          input.mergeRole ?? "write",
          input.allowForcePush ? 1 : 0,
          input.allowDeletion ? 1 : 0,
          input.requiredApprovals ?? 0,
          input.dismissStaleApprovals === false ? 0 : 1,
          checks,
          at,
          at,
        );
      }).immediate();
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate(input.pattern);
      throw error;
    }
    const rule = toBranchProtection(loadProtection(rq.repo.id, id));
    audit(c, "repo.protection.create", { type: "repo", id: rq.repo.id }, { protectionId: id, ...ruleDetails(rule) });
    return c.json(rule, 201);
  });

  app.patch("/api/repos/:owner/:repo/protections/:id", async (c) => {
    const rq = loadRepo(c, "maintain", { mutation: true });
    const row = loadProtection(rq.repo.id, c.req.param("id"));
    const input = await readBody(c, updateSchema);
    if (input.pattern !== undefined) checkPattern(input.pattern);
    const next = {
      pattern: input.pattern ?? row.pattern,
      push_role: input.pushRole ?? row.push_role,
      merge_role: input.mergeRole ?? row.merge_role,
      allow_force_push: input.allowForcePush === undefined ? row.allow_force_push : input.allowForcePush ? 1 : 0,
      allow_deletion: input.allowDeletion === undefined ? row.allow_deletion : input.allowDeletion ? 1 : 0,
      required_approvals: input.requiredApprovals ?? row.required_approvals,
      dismiss_stale_approvals: input.dismissStaleApprovals === undefined ? row.dismiss_stale_approvals : input.dismissStaleApprovals ? 1 : 0,
      required_status_checks: input.requiredStatusChecks === undefined ? row.required_status_checks : requiredChecks(input.requiredStatusChecks),
    };
    try {
      db.query(
        `UPDATE branch_protections SET pattern = ?, push_role = ?, merge_role = ?, allow_force_push = ?, allow_deletion = ?, required_approvals = ?, dismiss_stale_approvals = ?, required_status_checks = ?, updated_at = ?
         WHERE id = ?`,
      ).run(next.pattern, next.push_role, next.merge_role, next.allow_force_push, next.allow_deletion, next.required_approvals, next.dismiss_stale_approvals, next.required_status_checks, now(), row.id);
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate(next.pattern);
      throw error;
    }
    const before = toBranchProtection(row);
    const after = toBranchProtection(loadProtection(rq.repo.id, row.id));
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(ruleDetails(after)) as (keyof ReturnType<typeof ruleDetails>)[]) {
      const from = ruleDetails(before)[key];
      const to = ruleDetails(after)[key];
      if (JSON.stringify(from) !== JSON.stringify(to)) changes[key] = { from, to };
    }
    if (Object.keys(changes).length > 0) audit(c, "repo.protection.update", { type: "repo", id: rq.repo.id }, { protectionId: row.id, pattern: after.pattern, changes });
    return c.json(after);
  });

  app.delete("/api/repos/:owner/:repo/protections/:id", (c) => {
    const rq = loadRepo(c, "maintain", { mutation: true });
    const row = loadProtection(rq.repo.id, c.req.param("id"));
    db.query("DELETE FROM branch_protections WHERE id = ?").run(row.id);
    audit(c, "repo.protection.delete", { type: "repo", id: rq.repo.id }, { protectionId: row.id, ...ruleDetails(toBranchProtection(row)) });
    return c.body(null, 204);
  });
}

/** The fields of a rule worth recording in the audit log. */
function ruleDetails(rule: ReturnType<typeof toBranchProtection>) {
  return {
    pattern: rule.pattern,
    pushRole: rule.pushRole,
    mergeRole: rule.mergeRole,
    allowForcePush: rule.allowForcePush,
    allowDeletion: rule.allowDeletion,
    requiredApprovals: rule.requiredApprovals,
    dismissStaleApprovals: rule.dismissStaleApprovals,
    requiredStatusChecks: rule.requiredStatusChecks,
  };
}
