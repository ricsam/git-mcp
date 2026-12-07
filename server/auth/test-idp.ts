/**
 * A miniature OpenID Connect identity provider for tests: discovery, JWKS, an authorize endpoint that "logs in" a
 * preset identity and redirects straight back, a token endpoint that verifies PKCE and the client credentials and
 * returns an RS256-signed ID token (signed with node:crypto), and userinfo. Faults can be switched on to check
 * that the server rejects misbehaving providers.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

export interface IdpIdentity {
  sub: string;
  email?: string;
  email_verified?: unknown;
  name?: string;
  /** Extra claims for the ID token (and userinfo), e.g. { groups: ["admins"] }. */
  claims?: Record<string, unknown>;
  /** Serve email, email_verified and name only from the userinfo endpoint, not in the ID token. */
  profileViaUserinfo?: boolean;
  /** Claims only the userinfo endpoint returns. */
  userinfoClaims?: Record<string, unknown>;
}

export interface IdpFaults {
  /** Sign the ID token with a key that is not in the JWKS. */
  signWithUnknownKey?: boolean;
  wrongNonce?: boolean;
  wrongAudience?: boolean;
  expired?: boolean;
  /** Answer the discovery request with a redirect. */
  discoveryRedirect?: boolean;
  /** Answer the discovery request with a document above the size limit. */
  hugeDiscovery?: boolean;
  /** Advertise a different issuer than the one the document is served for. */
  wrongIssuer?: boolean;
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");

interface PendingCode {
  identity: IdpIdentity;
  nonce: string;
  challenge: string;
  redirectUri: string;
  scope: string;
}

export class TestIdp {
  readonly clientId = "git-mcp-test-client";
  readonly clientSecret = "idp-client-secret-0123456789";
  readonly kid = "test-key-1";
  /** The identity the next sign-in authenticates as; null means the user refuses at the provider. */
  identity: IdpIdentity | null = null;
  faults: IdpFaults = {};
  /** token_endpoint_auth_methods_supported as advertised; undefined omits the field. */
  authMethods: string[] | undefined = ["client_secret_post", "client_secret_basic"];
  /** Does the token endpoint require the client secret? */
  requireSecret = true;
  tokenRequests: { auth: "basic" | "post" | "none"; form: URLSearchParams }[] = [];
  authorizeRequests: URLSearchParams[] = [];
  userinfoRequests = 0;
  discoveryRequests = 0;

  readonly origin: string;
  readonly issuer: string;
  private readonly prefix: string;
  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly signingKey: KeyObject;
  private readonly publicJwk: Record<string, unknown>;
  private unknownKey: KeyObject | null = null;
  private codes = new Map<string, PendingCode>();
  private accessTokens = new Map<string, IdpIdentity>();

  /** `path` serves the provider below a path such as /realms/test (like Keycloak does); `port` defaults to any free one. */
  constructor(options: { path?: string; port?: number } = {}) {
    this.prefix = options.path ?? "";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.signingKey = privateKey;
    this.publicJwk = { ...publicKey.export({ format: "jwk" }), kid: this.kid, use: "sig", alg: "RS256" };
    this.server = Bun.serve({ hostname: "127.0.0.1", port: options.port ?? 0, fetch: (request) => this.handle(request) });
    this.origin = `http://127.0.0.1:${this.server.port}`;
    this.issuer = this.origin + this.prefix;
  }

  stop() {
    void this.server.stop(true);
  }

  reset() {
    this.identity = null;
    this.faults = {};
    this.authMethods = ["client_secret_post", "client_secret_basic"];
    this.requireSecret = true;
    this.tokenRequests = [];
    this.authorizeRequests = [];
    this.userinfoRequests = 0;
    this.discoveryRequests = 0;
    this.codes.clear();
    this.accessTokens.clear();
  }

  private json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  private discoveryDocument() {
    const url = (path: string) => `${this.issuer}${path}`;
    return {
      issuer: this.faults.wrongIssuer ? "https://some-other-issuer.example" : this.issuer,
      authorization_endpoint: url("/authorize"),
      token_endpoint: url("/token"),
      jwks_uri: url("/jwks"),
      userinfo_endpoint: url("/userinfo"),
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["openid", "email", "profile"],
      ...(this.authMethods ? { token_endpoint_auth_methods_supported: this.authMethods } : {}),
    };
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(this.prefix)) return new Response("not found", { status: 404 });
    const path = url.pathname.slice(this.prefix.length);
    if (path === "/.well-known/openid-configuration") {
      this.discoveryRequests++;
      if (this.faults.discoveryRedirect) return Response.redirect(`${this.issuer}/elsewhere`, 302);
      if (this.faults.hugeDiscovery) return this.json({ ...this.discoveryDocument(), padding: "x".repeat(2 * 1024 * 1024) });
      return this.json(this.discoveryDocument());
    }
    if (path === "/jwks") return this.json({ keys: [this.publicJwk] });
    if (path === "/authorize") return this.authorize(url);
    if (path === "/token" && request.method === "POST") return this.token(request);
    if (path === "/userinfo") return this.userinfo(request);
    return new Response("not found", { status: 404 });
  }

  private authorize(url: URL): Response {
    const q = url.searchParams;
    this.authorizeRequests.push(q);
    const redirectUri = q.get("redirect_uri") ?? "";
    const state = q.get("state") ?? "";
    const fail = (error: string) => Response.redirect(`${redirectUri}?error=${error}&state=${encodeURIComponent(state)}`, 302);
    if (q.get("client_id") !== this.clientId) return new Response("unknown client", { status: 400 });
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge") || !state || !q.get("nonce")) return fail("invalid_request");
    if (!(q.get("scope") ?? "").split(" ").includes("openid")) return fail("invalid_scope");
    if (!this.identity) return fail("access_denied");
    const code = randomBytes(16).toString("hex");
    this.codes.set(code, { identity: this.identity, nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, redirectUri, scope: q.get("scope")! });
    return Response.redirect(`${redirectUri}?code=${code}&state=${encodeURIComponent(state)}`, 302);
  }

  private async token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    let auth: "basic" | "post" | "none" = "none";
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    const header = request.headers.get("Authorization");
    if (header?.startsWith("Basic ")) {
      auth = "basic";
      const [user, pass] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
      id = decodeURIComponent((user ?? "").replace(/\+/g, " "));
      secret = decodeURIComponent((pass ?? "").replace(/\+/g, " "));
    } else if (secret !== null) auth = "post";
    this.tokenRequests.push({ auth, form });
    if (id !== this.clientId || (this.requireSecret && secret !== this.clientSecret)) return this.json({ error: "invalid_client" }, 401);
    const pending = this.codes.get(form.get("code") ?? "");
    this.codes.delete(form.get("code") ?? ""); // single use
    if (form.get("grant_type") !== "authorization_code" || !pending) return this.json({ error: "invalid_grant" }, 400);
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (form.get("redirect_uri") !== pending.redirectUri || challenge !== pending.challenge) return this.json({ error: "invalid_grant", error_description: "PKCE or redirect_uri mismatch" }, 400);
    const accessToken = randomBytes(24).toString("hex");
    this.accessTokens.set(accessToken, pending.identity);
    return this.json({ access_token: accessToken, token_type: "Bearer", expires_in: 300, scope: pending.scope, id_token: this.idToken(pending) });
  }

  private profile(identity: IdpIdentity): Record<string, unknown> {
    const profile: Record<string, unknown> = {};
    if (identity.email !== undefined) profile.email = identity.email;
    if (identity.email_verified !== undefined) profile.email_verified = identity.email_verified;
    if (identity.name !== undefined) profile.name = identity.name;
    return profile;
  }

  private idToken(pending: PendingCode): string {
    const now = Math.floor(Date.now() / 1000);
    const { identity } = pending;
    const claims: Record<string, unknown> = {
      iss: this.faults.wrongIssuer ? "https://some-other-issuer.example" : this.issuer,
      sub: identity.sub,
      aud: this.faults.wrongAudience ? "another-client" : this.clientId,
      iat: now,
      exp: this.faults.expired ? now - 3600 : now + 300,
      nonce: this.faults.wrongNonce ? "not-the-nonce" : pending.nonce,
      ...(identity.profileViaUserinfo ? {} : this.profile(identity)),
      ...(identity.claims ?? {}),
    };
    let key = this.signingKey;
    if (this.faults.signWithUnknownKey) key = this.unknownKey ??= generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const signingInput = `${b64url(JSON.stringify({ alg: "RS256", kid: this.kid, typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
    return `${signingInput}.${b64url(sign("RSA-SHA256", Buffer.from(signingInput), key))}`;
  }

  private userinfo(request: Request): Response {
    this.userinfoRequests++;
    const token = request.headers.get("Authorization")?.replace(/^Bearer /i, "") ?? "";
    const identity = this.accessTokens.get(token);
    if (!identity) return this.json({ error: "invalid_token" }, 401);
    return this.json({ sub: identity.sub, ...this.profile(identity), ...(identity.claims ?? {}), ...(identity.userinfoClaims ?? {}) });
  }
}
