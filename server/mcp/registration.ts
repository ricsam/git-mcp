/** RFC 7591 dynamic client registration for public clients: validation and sanitising of the submitted metadata. */
import { validateRedirectUri } from "./redirect-uri";

const MAX_REDIRECT_URIS = 10;
const GRANT_TYPES = new Set(["authorization_code", "refresh_token"]);

export interface ClientRegistration {
  name: string;
  redirectUris: string[];
  metadata: { client_uri?: string; software_id?: string; software_version?: string };
}

export type RegistrationResult = { ok: true; value: ClientRegistration } | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string };

/** One line of plain text: no control or bidi characters, whitespace collapsed, bounded. */
export function cleanText(raw: unknown, max: number): string {
  const text = typeof raw === "string" ? raw : "";
  return text
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}

/** The client name is shown on the consent page: untrusted, so sanitised. */
export const cleanClientName = (raw: unknown) => cleanText(raw, 100) || "MCP client";

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.length <= 20 && value.every((item) => typeof item === "string") ? (value as string[]) : null;
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Only public clients exist here: whatever token_endpoint_auth_method a client asks for, it gets "none" (RFC 7591 §3.2.1 lets
 * the server substitute values) and no secret. Metadata the server cannot honour is rejected rather than silently dropped.
 */
export function parseRegistration(body: unknown): RegistrationResult {
  const bad = (description: string): RegistrationResult => ({ ok: false, error: "invalid_client_metadata", description });
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad("Send a JSON object with the client metadata");
  const input = body as Record<string, unknown>;
  const uris = stringList(input.redirect_uris);
  if (!uris || uris.length === 0) return { ok: false, error: "invalid_redirect_uri", description: "redirect_uris must be a non-empty array of strings" };
  if (uris.length > MAX_REDIRECT_URIS) return { ok: false, error: "invalid_redirect_uri", description: `At most ${MAX_REDIRECT_URIS} redirect URIs can be registered` };
  const redirectUris: string[] = [];
  for (const raw of uris) {
    const checked = validateRedirectUri(raw);
    if (!checked.ok) return { ok: false, error: "invalid_redirect_uri", description: checked.reason };
    if (!redirectUris.includes(checked.uri)) redirectUris.push(checked.uri);
  }
  if (input.grant_types !== undefined) {
    const grants = stringList(input.grant_types);
    if (!grants || !grants.every((grant) => GRANT_TYPES.has(grant))) return bad("grant_types can only contain authorization_code and refresh_token");
    if (!grants.includes("authorization_code")) return bad("grant_types must include authorization_code");
  }
  if (input.response_types !== undefined) {
    const types = stringList(input.response_types);
    if (!types || types.length === 0 || !types.every((type) => type === "code")) return bad("response_types can only be code");
  }
  if (input.token_endpoint_auth_method !== undefined && typeof input.token_endpoint_auth_method !== "string") return bad("token_endpoint_auth_method must be a string");
  if (input.client_name !== undefined && typeof input.client_name !== "string") return bad("client_name must be a string");
  const metadata: ClientRegistration["metadata"] = {};
  const clientUri = httpsUrl(input.client_uri);
  if (clientUri) metadata.client_uri = clientUri;
  for (const key of ["software_id", "software_version"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.length <= 200) metadata[key] = cleanText(value, 200);
  }
  return { ok: true, value: { name: cleanClientName(input.client_name), redirectUris, metadata } };
}
