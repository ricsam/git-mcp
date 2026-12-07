/**
 * Long-running or large git output, streamed instead of buffered: history walks and searches that stop early, blobs and
 * archives sent to clients. Every process is killed when its consumer goes away or its time is up.
 */
import type { Git } from "../git/exec";

/**
 * Closes the stdin of a process that is not given any input. Bun's `end()` can fail with EPIPE when the process is already
 * gone, as a thrown error or a rejected promise, and a rejection nobody handles ends the whole server process.
 */
export function closeStdin(proc: { stdin: { end(): number | Promise<number> } }): void {
  try {
    Promise.resolve(proc.stdin.end()).catch(() => {});
  } catch {
    // already gone
  }
}

export interface StreamResult {
  /** Exit code; null when the process could not be waited for. */
  code: number | null;
  stderr: string;
  /** The time budget ran out and the process was killed. */
  timedOut: boolean;
  /** onChunk asked to stop (or the byte budget was reached) and the process was killed. */
  stoppedEarly: boolean;
}

async function readCapped(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (out.length < max) out += decoder.decode(value, { stream: true });
    }
  } catch {
    // the process was killed
  }
  return out.slice(0, max);
}

/**
 * Runs git and hands its stdout to `onChunk` as it arrives; returning true stops the process early. `maxBytes` caps
 * what is read. The process is killed when `timeoutMs` passes.
 */
export async function streamGit(
  git: Git,
  args: string[],
  opts: { gitDir: string; timeoutMs: number; maxBytes?: number; env?: Record<string, string | undefined> },
  onChunk: (chunk: Uint8Array) => boolean | void,
): Promise<StreamResult> {
  const proc = git.spawn(args, { gitDir: opts.gitDir, env: opts.env });
  closeStdin(proc);
  let timedOut = false;
  let stoppedEarly = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, opts.timeoutMs);
  const stderr = readCapped(proc.stderr as ReadableStream<Uint8Array>, 8192);
  let received = 0;
  let failure: { error: unknown } | null = null;
  try {
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      // At most maxBytes are handed on: the chunk that crosses the limit is cut, and that ends the run.
      const over = opts.maxBytes !== undefined && received + chunk.length > opts.maxBytes;
      const data = over ? chunk.subarray(0, opts.maxBytes! - received) : chunk;
      received += data.length;
      let stop = over;
      try {
        if (onChunk(data) === true) stop = true;
      } catch (error) {
        // A bug in the consumer: stop git (it must not run on unattended), then report it.
        failure = { error };
        stop = true;
      }
      if (stop) {
        stoppedEarly = !failure;
        proc.kill("SIGKILL");
        break;
      }
    }
  } catch {
    // The timeout killed the process (the stream ends or errors), or reading failed: either way git must be gone.
    proc.kill("SIGKILL");
  } finally {
    clearTimeout(timer);
  }
  const code = await proc.exited.catch(() => null);
  if (failure) throw (failure as { error: unknown }).error;
  return { code, stderr: timedOut || stoppedEarly ? "" : await stderr, timedOut, stoppedEarly };
}

/**
 * The bytes of a blob as a stream (optionally only bytes start..end inclusive), read by `git cat-file`. The process is
 * killed when the consumer cancels (the client went away) and an error is raised when git fails, so a client never
 * mistakes a cut-off download for a complete one.
 */
export function blobStream(git: Git, gitDir: string, sha: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const proc = git.spawn(["cat-file", "blob", sha], { gitDir });
  closeStdin(proc);
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const stderr = readCapped(proc.stderr as ReadableStream<Uint8Array>, 2048);
  const start = range?.start ?? 0;
  const length = range ? range.end - range.start + 1 : Number.POSITIVE_INFINITY;
  let skipped = 0;
  let sent = 0;
  let finished = false;
  const finish = () => {
    finished = true;
    proc.kill("SIGKILL");
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            const code = await proc.exited;
            if (code !== 0 && !finished) controller.error(new Error(`git cat-file failed: ${await stderr}`));
            else controller.close();
            return;
          }
          let chunk = value;
          if (skipped < start) {
            const skip = Math.min(start - skipped, chunk.length);
            skipped += skip;
            chunk = chunk.subarray(skip);
            if (!chunk.length) continue;
          }
          const remaining = length - sent;
          if (chunk.length >= remaining) {
            controller.enqueue(chunk.subarray(0, remaining));
            sent += remaining;
            finish();
            controller.close();
            return;
          }
          sent += chunk.length;
          controller.enqueue(chunk);
          return;
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel() {
      finish();
    },
  });
}
