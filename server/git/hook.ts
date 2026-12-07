/**
 * The program behind git's pre-receive and post-receive hooks. `git receive-pack` starts it (through the small shell
 * scripts server/git/runtime.ts writes into DATA_DIR/hooks) as `bun hook.ts pre-receive|post-receive`; it hands the
 * ref updates git feeds on stdin, together with the push's context token and the quarantine environment, to the git-mcp
 * server over a Unix socket and acts on the answer:
 * - pre-receive: exit 1 (printing why on stderr, which git shows to the client as `remote: …`) rejects the whole push;
 * - post-receive: the server records the push (default branch, push event); git ignores the exit status.
 * Whatever goes wrong while talking to the server rejects the push (fail closed): nothing is accepted unchecked.
 *
 * Only Node and Bun built-ins are used here, so starting it is fast and never touches node_modules.
 */

interface HookResponse {
  ok: boolean;
  message?: string;
  /** Lines printed to the client even when the push is accepted. */
  notes?: string[];
}

const QUARANTINE_ENV = ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_QUARANTINE_PATH"] as const;

async function say(lines: string[]) {
  if (lines.length) await Bun.write(Bun.stderr, lines.map((line) => `${line}\n`).join(""));
}

/** The lines git feeds a hook: `<old-sha> SP <new-sha> SP <ref name> LF`. */
export function parseUpdates(input: string): { oldSha: string; newSha: string; ref: string }[] {
  const updates: { oldSha: string; newSha: string; ref: string }[] = [];
  for (const line of input.split("\n")) {
    if (!line) continue;
    updates.push({ oldSha: line.slice(0, 40), newSha: line.slice(41, 81), ref: line.slice(82) });
  }
  return updates;
}

async function run(name: string): Promise<number> {
  const socket = process.env.GITMCP_HOOK_SOCKET;
  const token = process.env.GITMCP_PUSH_TOKEN;
  const rejecting = name === "pre-receive";
  if (name !== "pre-receive" && name !== "post-receive") {
    await say([`git-mcp: unknown hook ${JSON.stringify(name)}`]);
    return 1;
  }
  if (!socket || !token) {
    await say(["git-mcp: this repository can only be updated through the git-mcp server"]);
    return 1;
  }
  const updates = parseUpdates(await Bun.stdin.text());
  const env: Record<string, string> = {};
  for (const key of QUARANTINE_ENV) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  let response: HookResponse;
  try {
    const res = await fetch(`http://git-mcp.invalid/${name}`, {
      unix: socket,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, updates, env }),
      // The server answers pre-receive in moments; post-receive waits for event handlers (merge requests update).
      signal: AbortSignal.timeout(rejecting ? 5 * 60_000 : 15 * 60_000),
    });
    response = (await res.json()) as HookResponse;
    if (typeof response !== "object" || response === null || typeof response.ok !== "boolean") throw new Error(`unexpected answer (HTTP ${res.status})`);
  } catch (error) {
    await say([
      rejecting
        ? `git-mcp: could not verify this push, so it was rejected (${(error as Error).message}). Try again in a moment.`
        : `git-mcp: warning: the push was accepted but could not be recorded (${(error as Error).message}).`,
    ]);
    return 1;
  }
  await say(response.notes ?? []);
  if (!response.ok) {
    await say([`git-mcp: ${response.message ?? "rejected"}`]);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(await run(process.argv[2] ?? ""));
