import { z } from "zod";
import { PRODUCT_NAME } from "../../shared/brand";
import type { AuthProviders, PublicConfig, SetupStatus } from "../../shared/types";
import { ApiError, type App, type AppContext, clientIp, fail } from "../http";
import { isNamespaceTaken } from "../namespaces-core";
import { getInstanceSettings } from "../settings-core";
import { hostKeyFingerprints } from "../ssh/host-keys";
import { countUsers, createUser, getUser, getUserByEmail, getUserByHandle } from "../users-core";
import { recordAudit } from "./audit";
import { ALL_SCOPES, signIn, signOut } from "./core";
import { deriveHandle } from "./handles";
import { buildMe } from "./me";
import { oidcProvider } from "./oidc-settings";
import type { AuthRuntime } from "./runtime";
import { emailField, hashPassword, ipKey, isUniqueViolation, logWarn, nameField, namespaceField, passwordField, readJson, secretsEqual, verifyAgainstDummy, verifyPassword } from "./util";

const setupSchema = z
  .object({
    name: nameField,
    email: emailField,
    handle: namespaceField.optional(),
    password: passwordField,
    claimToken: z.string().max(512).optional(),
  })
  .strict();

// Sign-in input is only checked for shape: anything that is not a matching account answers with the one generic 401.
const loginSchema = z
  .object({
    login: z
      .string()
      .trim()
      .min(1)
      .max(254)
      .transform((value) => value.toLowerCase()),
    password: z.string().min(1).max(1024),
  })
  .strict();

const INVALID_LOGIN = "Invalid email, handle or password";

/** The SSH details clone URLs and the host key check need, or null when the SSH server is disabled. */
function sshInfo(ctx: AppContext): PublicConfig["ssh"] {
  const ssh = ctx.config.ssh;
  if (!ssh) return null;
  let fingerprints: string[] = [];
  try {
    fingerprints = hostKeyFingerprints(ctx);
  } catch (error) {
    logWarn("Could not read the SSH host key fingerprints", error); // the configuration must stay available without them
  }
  return { host: ssh.publicHost, port: ssh.publicPort, user: ssh.user, hostKeyFingerprints: fingerprints };
}

export function registerSessionRoutes(app: App, rt: AuthRuntime) {
  const { ctx } = rt;
  const { db, config } = ctx;

  app.get("/api/config", (c) => {
    const settings = getInstanceSettings(db);
    return c.json({
      productName: PRODUCT_NAME,
      version: config.version,
      baseUrl: config.baseUrl,
      needsSetup: countUsers(db) === 0,
      oidc: oidcProvider(db),
      groupCreation: settings.groupCreation,
      allowPublicRepos: settings.allowPublicRepos,
      defaultBranch: settings.defaultBranch,
      ssh: sshInfo(ctx),
    } satisfies PublicConfig);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // First-run setup

  app.get("/api/setup", (c) => {
    const needsSetup = countUsers(db) === 0;
    return c.json({ needsSetup, claimTokenRequired: needsSetup && config.setupToken !== null } satisfies SetupStatus);
  });

  app.post("/api/setup", async (c) => {
    if (countUsers(db) > 0) throw fail.conflict("Setup is already complete");
    const input = await readJson(c, setupSchema);
    if (config.setupToken !== null) {
      const ip = ipKey(c);
      rt.limits.setupClaim.assertAllowed(ip, c);
      if (!input.claimToken || !secretsEqual(input.claimToken, config.setupToken)) {
        rt.limits.setupClaim.record(ip);
        throw fail.forbidden("A valid claim token is required to set up this server");
      }
    }
    if (input.handle && isNamespaceTaken(db, input.handle)) throw fail.conflict(`The handle "${input.handle}" is already taken`);
    const passwordHash = await hashPassword(input.password);
    // Hashing is asynchronous, so another request may have finished setup meanwhile: decide inside the transaction.
    let user;
    try {
      user = db
        .transaction(() => {
          if (countUsers(db) > 0) throw fail.conflict("Setup is already complete");
          if (input.handle && isNamespaceTaken(db, input.handle)) throw fail.conflict(`The handle "${input.handle}" is already taken`);
          return createUser(db, { email: input.email, name: input.name, handle: input.handle ?? deriveHandle(db, input.email), role: "admin", status: "active", passwordHash });
        })
        .immediate();
    } catch (error) {
      if (isUniqueViolation(error)) throw fail.conflict("Setup is already complete");
      throw error;
    }
    signIn(c, user.id);
    recordAudit(db, { actorId: user.id, action: "setup.complete", targetType: "user", targetId: user.id, details: { handle: user.handle }, ip: clientIp(c) });
    return c.json(buildMe(db, getUser(db, user.id)!, { method: "session", scopes: [...ALL_SCOPES], tokenId: null }), 201);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Password sign-in

  app.get("/api/auth/providers", (c) => c.json({ local: true, oidc: oidcProvider(db) } satisfies AuthProviders));

  app.post("/api/auth/login", async (c) => {
    const input = await readJson(c, loginSchema);
    if (countUsers(db) === 0) throw new ApiError("setup_required", "No administrator exists yet; open /setup to create the first account");
    const ip = ipKey(c);
    rt.limits.loginIp.assertAllowed(ip, c);
    rt.limits.loginName.assertAllowed(input.login, c);

    // An address has an @, a handle cannot.
    const user = input.login.includes("@") ? getUserByEmail(db, input.login) : getUserByHandle(db, input.login);
    // Always verify something, so unknown accounts take as long to answer as known ones.
    const passwordOk = user?.password_hash ? await verifyPassword(input.password, user.password_hash) : await verifyAgainstDummy(input.password);
    if (!user || !passwordOk || user.status !== "active") {
      rt.limits.loginIp.record(ip);
      rt.limits.loginName.record(input.login);
      // The attempted login is not logged (people mistype passwords into this field); known accounts are referenced by ID.
      recordAudit(db, {
        actorId: null,
        action: "auth.login_failed",
        targetType: user ? "user" : null,
        targetId: user?.id ?? null,
        details: { method: "password", reason: !user ? "unknown_account" : !passwordOk ? "wrong_password" : "account_" + user.status },
        ip: clientIp(c),
      });
      throw fail.unauthorized(INVALID_LOGIN);
    }
    rt.limits.loginName.clear(input.login);
    signIn(c, user.id);
    recordAudit(db, { actorId: user.id, action: "auth.login", targetType: "user", targetId: user.id, details: { method: "password" }, ip: clientIp(c) });
    return c.json(buildMe(db, getUser(db, user.id)!, { method: "session", scopes: [...ALL_SCOPES], tokenId: null }));
  });

  app.post("/api/auth/logout", (c) => {
    signOut(c);
    return c.body(null, 204);
  });
}
