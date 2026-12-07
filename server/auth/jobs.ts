import type { DB } from "../db";
import { logWarn } from "./util";

const DAY = 24 * 60 * 60 * 1000;
/** Dead token rows are kept this long for the "last used" history and support questions. */
const RETENTION = { tokens: 30 * DAY };

export interface PurgeResult {
  sessions: number;
  tokens: number;
}

/**
 * Housekeeping: expired browser sessions, and token rows that expired or were revoked more than 30 days ago (a dead
 * token is rejected anyway; the row only lingers for the "last used" history).
 */
export function purgeExpired(db: DB, at = Date.now()): PurgeResult {
  const iso = (ms: number) => new Date(ms).toISOString();
  return db
    .transaction(() => ({
      sessions: db.query("DELETE FROM sessions WHERE expires_at <= ?").run(iso(at)).changes,
      tokens: db
        .query("DELETE FROM api_tokens WHERE (expires_at IS NOT NULL AND expires_at <= ?1) OR (revoked_at IS NOT NULL AND revoked_at <= ?1)")
        .run(iso(at - RETENTION.tokens)).changes,
    }))
    .immediate();
}

/** Runs the housekeeping shortly after start and then every ten minutes; returns the function that stops it. */
export function startPurgeJob(db: DB): () => void {
  const run = () => {
    try {
      purgeExpired(db);
    } catch (error) {
      logWarn("Housekeeping failed", error);
    }
  };
  const first = setTimeout(run, 30_000);
  const interval = setInterval(run, 10 * 60 * 1000);
  first.unref();
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
