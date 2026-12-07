import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { z } from "zod";
import type { OidcSettings } from "../../shared/types";
import type { DB } from "../db";
import { getSetting, setSetting } from "../settings-core";
import { assertAllowedUrl } from "./oidc-http";
import { hasNoControlChars, logWarn } from "./util";

export const OIDC_SETTING_KEY = "oidc";
export const DEFAULT_OIDC_SCOPES = "openid email profile";

/** What is stored under settings key "oidc". The client secret only ever exists sealed (AES-256-GCM). */
export interface StoredOidc {
  enabled: boolean;
  displayName: string;
  issuer: string;
  clientId: string;
  scopes: string;
  allowSignup: boolean;
  /** Lowercase email domains; empty allows any. */
  allowedDomains: string[];
  groupsClaim: string;
  adminGroups: string[];
  /** sealSecret() output, "" when no secret is set. */
  clientSecretSealed: string;
}

const DEFAULTS: StoredOidc = {
  enabled: false,
  displayName: "SSO",
  issuer: "",
  clientId: "",
  scopes: DEFAULT_OIDC_SCOPES,
  allowSignup: false,
  allowedDomains: [],
  groupsClaim: "",
  adminGroups: [],
  clientSecretSealed: "",
};

/** The stored settings with defaults. An unreadable row is treated as "not configured", so an administrator can always overwrite it. */
export function loadOidc(db: DB): StoredOidc {
  try {
    return { ...DEFAULTS, ...(getSetting<Partial<StoredOidc>>(db, OIDC_SETTING_KEY) ?? {}) };
  } catch (error) {
    logWarn("The stored OIDC settings are unreadable and are ignored", error);
    return { ...DEFAULTS };
  }
}

export function saveOidc(db: DB, value: StoredOidc) {
  setSetting(db, OIDC_SETTING_KEY, value);
}

export function oidcCallbackUrl(baseUrl: string): string {
  return new URL("/api/auth/oidc/callback", baseUrl).href;
}

/** The settings as the API returns them: never the secret, only whether there is one. */
export function toOidcSettings(stored: StoredOidc, baseUrl: string): OidcSettings {
  return {
    enabled: stored.enabled,
    displayName: stored.displayName,
    issuer: stored.issuer,
    clientId: stored.clientId,
    hasClientSecret: stored.clientSecretSealed !== "",
    scopes: stored.scopes,
    allowSignup: stored.allowSignup,
    allowedDomains: stored.allowedDomains,
    groupsClaim: stored.groupsClaim,
    adminGroups: stored.adminGroups,
    callbackUrl: oidcCallbackUrl(baseUrl),
  };
}

/** Whether the sign-in page should offer OIDC, and under which name. Reads no secrets. */
export function oidcProvider(db: DB): { enabled: true; name: string } | null {
  try {
    const stored = loadOidc(db);
    return stored.enabled && stored.issuer && stored.clientId ? { enabled: true, name: stored.displayName } : null;
  } catch {
    return null; // corrupted settings must never break the sign-in page: local login stays available
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Sealing (AES-256-GCM): base64url(iv ‖ tag ‖ ciphertext). The associated data binds a ciphertext to its purpose, so a
// sealed value cannot be moved from one use (e.g. the client secret) to another (e.g. a flow cookie).

const SECRET_AAD = "git-mcp:oidc:client-secret";

export function seal(key: Buffer, aad: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

/** Throws when the value was tampered with, sealed for another purpose or with another key. */
export function unseal(key: Buffer, aad: string, sealed: string): string {
  const data = Buffer.from(sealed, "base64url");
  if (data.length < 12 + 16) throw new Error("Sealed value is too short");
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

export const sealSecret = (key: Buffer, secret: string) => seal(key, SECRET_AAD, secret);
export const openSecret = (key: Buffer, sealed: string) => unseal(key, SECRET_AAD, sealed);

/** A purpose-specific key derived from the instance key (so the same key is never used for two jobs). */
export function deriveKey(master: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), `git-mcp:${purpose}`, 32));
}

// ---------------------------------------------------------------------------------------------------------------
// Validation of PUT /api/admin/oidc

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** "@Example.COM" -> "example.com"; null when it is not a plausible email domain. */
export function normalizeDomain(raw: string): string | null {
  const domain = raw.trim().replace(/^@/, "").toLowerCase();
  const labels = domain.split(".");
  if (domain.length > 253 || labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label))) return null;
  return domain;
}

const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

const unique = <T>(values: T[]) => [...new Set(values)];

/** Builds the schema; the issuer rules depend on whether http://localhost issuers are allowed (development). */
export function oidcInputSchema(allowInsecureLocalhost: boolean) {
  const issuer = z
    .string()
    .trim()
    .max(2048)
    .superRefine((value, ctx) => {
      if (value === "") return;
      try {
        const url = new URL(value);
        assertAllowedUrl(url, allowInsecureLocalhost);
        if (url.search) throw new Error("The issuer cannot have a query string");
      } catch (error) {
        ctx.addIssue({ code: "custom", message: error instanceof Error && !(error instanceof TypeError) ? error.message : "Enter the issuer as an https:// URL" });
      }
    });

  const scopes = z
    .string()
    .max(1000)
    .transform((value) => unique(value.split(/\s+/).filter(Boolean)))
    .refine((tokens) => tokens.length <= 30 && tokens.every((token) => SCOPE_TOKEN.test(token)), "Scopes are space-separated names without quotes or backslashes")
    .refine((tokens) => tokens.includes("openid"), "The scopes must include openid")
    .transform((tokens) => tokens.join(" "));

  const domains = z
    .array(z.string().max(253))
    .max(100)
    .transform((values, ctx) => {
      const out: string[] = [];
      for (const value of values) {
        const domain = normalizeDomain(value);
        if (!domain) ctx.addIssue({ code: "custom", message: `"${value.slice(0, 60)}" is not a valid email domain (use example.com)` });
        else out.push(domain);
      }
      return unique(out);
    });

  const text = (max: number) => z.string().trim().max(max).refine(hasNoControlChars, "Control characters are not allowed");

  return z
    .object({
      enabled: z.boolean(),
      displayName: text(100).pipe(z.string().min(1, "Enter the name shown on the sign-in button")).default(DEFAULTS.displayName),
      issuer: issuer.default(""),
      clientId: text(1024).default(""),
      scopes: scopes.default(DEFAULT_OIDC_SCOPES),
      allowSignup: z.boolean().default(false),
      allowedDomains: domains.default([]),
      groupsClaim: text(200).default(""),
      adminGroups: z
        .array(text(200).pipe(z.string().min(1)))
        .max(100)
        .transform(unique)
        .default([]),
      /** Omitted keeps the stored secret; "" removes it. */
      clientSecret: z.string().max(16_384).optional(),
      // A client may send back what GET returned; these two are read-only and ignored.
      hasClientSecret: z.unknown().optional(),
      callbackUrl: z.unknown().optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.enabled && !value.issuer) ctx.addIssue({ code: "custom", path: ["issuer"], message: "Enter the issuer URL to enable OIDC" });
      if (value.enabled && !value.clientId) ctx.addIssue({ code: "custom", path: ["clientId"], message: "Enter the client ID to enable OIDC" });
      if (value.adminGroups.length > 0 && !value.groupsClaim) ctx.addIssue({ code: "custom", path: ["groupsClaim"], message: "Name the groups claim to use admin groups" });
    });
}
