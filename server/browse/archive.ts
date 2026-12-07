/**
 * GET /api/repos/:owner/:repo/archive: `git archive` streamed to the client (zip or tar.gz), killed when the client goes
 * away or takes nothing for a while (LIMITS.archiveMs), and limited to a few at a time.
 */
import { z } from "zod";
import { type App, queryParams } from "../http";
import { guarded, loadRepo, optionalText, resolveParam, Semaphore } from "./common";
import { LIMITS } from "./limits";
import { contentDisposition, contentHeaders } from "./mime";
import { closeStdin } from "./stream";

const base = "/api/repos/:owner/:repo";

/** Archives being generated right now (CPU and disk heavy); more than this are refused with 429. */
export const archiveSlots = new Semaphore(LIMITS.archiveConcurrent, 0);

const FORMATS = {
  zip: { git: "zip", extension: "zip", type: "application/zip" },
  "tar.gz": { git: "tgz", extension: "tar.gz", type: "application/gzip" },
} as const;

/** A ref as it appears in a file name: letters, digits, dots and dashes ("feature/x" -> "feature-x"). */
export function refLabel(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "archive";
}

export function registerArchiveRoutes(app: App) {
  app.get(`${base}/archive`, async (c) => {
    const rq = loadRepo(c);
    const query = queryParams(c, z.object({ ref: optionalText(400), format: z.enum(["zip", "tar.gz", "tgz"]).optional() }));
    const format = FORMATS[query.format === "tgz" || query.format === "tar.gz" ? "tar.gz" : "zip"];
    return guarded(async () => {
      const ref = await resolveParam(rq, query.ref);
      const label = ref.kind === "commit" ? ref.sha.slice(0, 12) : refLabel(ref.name);
      const headers = {
        ...contentHeaders(true),
        "Content-Type": format.type,
        "Content-Disposition": contentDisposition("attachment", `${rq.repo.name}-${label}.${format.extension}`),
      };
      if (c.req.method === "HEAD") return new Response(null, { headers });

      archiveSlots.max = LIMITS.archiveConcurrent;
      const release = await archiveSlots.acquire();
      let proc: ReturnType<typeof rq.ctx.repos.git.spawn>;
      try {
        // The prefix keeps the files together in one directory: <repo>-<ref>/…
        proc = rq.ctx.repos.git.spawn(["archive", `--format=${format.git}`, `--prefix=${rq.repo.name}-${label}/`, ref.sha], { gitDir: rq.git.gitDir });
      } catch (error) {
        release();
        throw error;
      }
      closeStdin(proc);
      const stderr = new Response(proc.stderr as ReadableStream).text().catch(() => "");
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (kill: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (kill) proc.kill("SIGKILL");
        release();
      };
      // An archive may take as long as it needs, as long as it keeps moving: the process is killed when the client takes
      // nothing for archiveMs (a stalled download must not hold a slot, and a hung git must not run forever).
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(true), LIMITS.archiveMs);
      };
      arm();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (!done) {
              controller.enqueue(value);
              if (!finished) arm();
              return;
            }
            const code = await proc.exited;
            const timedOut = finished;
            finish(false);
            // An archive cut short must fail the download rather than look complete.
            if (code !== 0 || timedOut) controller.error(new Error(`git archive failed (${code}): ${(await stderr).trim().slice(0, 300)}`));
            else controller.close();
          } catch (error) {
            finish(true);
            controller.error(error);
          }
        },
        cancel() {
          finish(true);
        },
      });
      return new Response(body, { headers });
    });
  });
}
