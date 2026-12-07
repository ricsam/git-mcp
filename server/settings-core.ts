import type { InstanceSettings } from "../shared/types";
import { type DB, now } from "./db";

export const DEFAULT_SETTINGS: InstanceSettings = {
  groupCreation: "everyone",
  allowPublicRepos: true,
  personalRepoCreation: "everyone",
  defaultBranch: "main",
  maxPushBytes: 2 * 1024 * 1024 * 1024,
  invitationExpiryDays: 7,
};

/** Instance settings with defaults, cached per database (the server is a single process). */
const cache = new WeakMap<DB, InstanceSettings>();

export function getInstanceSettings(db: DB): InstanceSettings {
  const cached = cache.get(db);
  if (cached) return cached;
  const row = db.query("SELECT value FROM settings WHERE key = 'instance'").get() as { value: string } | null;
  const settings = { ...DEFAULT_SETTINGS, ...(row ? (JSON.parse(row.value) as Partial<InstanceSettings>) : {}) };
  cache.set(db, settings);
  return settings;
}

/** Validation is the caller's job (server/auth admin routes). */
export function setInstanceSettings(db: DB, settings: InstanceSettings): InstanceSettings {
  setSetting(db, "instance", settings);
  return getInstanceSettings(db);
}

/** Raw JSON settings for other keys (e.g. "oidc"). */
export function getSetting<T>(db: DB, key: string): T | null {
  const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
  return row ? (JSON.parse(row.value) as T) : null;
}

export function setSetting(db: DB, key: string, value: unknown) {
  db.query("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(
    key,
    JSON.stringify(value),
    now(),
  );
  if (key === "instance") cache.delete(db);
}
