import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ParsedKey, utils } from "ssh2";
import { testApp, type TestApp } from "../test-utils";
import { hostKeyFingerprints, hostKeyInfo, loadHostKeys } from "./host-keys";
import { run } from "./testing";

let t: TestApp | null = null;
const dirs: string[] = [];

afterEach(async () => {
  await t?.cleanup();
  t = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "git-mcp-hostkeys-"));
  dirs.push(dir);
  return dir;
}

describe("host keys", () => {
  test("are generated once: an Ed25519 and a 3072-bit RSA key in a private directory", async () => {
    t = await testApp();
    const dir = t.ctx.config.ssh!.hostKeyDir;
    expect(dir).toBe(join(t.dataDir, "ssh"));
    const fingerprints = hostKeyFingerprints(t.ctx);
    expect(fingerprints).toHaveLength(2);
    expect(fingerprints[0]).toMatch(/^SHA256:[A-Za-z0-9+/]{43} \(ED25519\)$/);
    expect(fingerprints[1]).toMatch(/^SHA256:[A-Za-z0-9+/]{43} \(RSA\)$/);

    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    for (const file of ["ssh_host_ed25519_key", "ssh_host_rsa_key", "ssh_host_ed25519_key.pub", "ssh_host_rsa_key.pub"]) {
      expect((await stat(join(dir, file))).mode & 0o777).toBe(0o600);
    }
    const privateKey = await readFile(join(dir, "ssh_host_rsa_key"), "utf8");
    expect(privateKey).toStartWith("-----BEGIN OPENSSH PRIVATE KEY-----");
    const rsa = utils.parseKey(privateKey) as ParsedKey;
    expect(rsa.type).toBe("ssh-rsa");
    // 3072 bits: the blob has the 384-byte modulus (plus a zero byte) and the exponent.
    expect(rsa.getPublicSSH().length).toBeGreaterThan(384);
    expect(rsa.getPublicSSH().length).toBeLessThan(420);
  });

  test("fingerprints are what ssh-keygen computes", async () => {
    t = await testApp();
    const dir = t.ctx.config.ssh!.hostKeyDir;
    const fingerprints = hostKeyFingerprints(t.ctx);
    for (const [file, label] of [
      ["ssh_host_ed25519_key.pub", "ED25519"],
      ["ssh_host_rsa_key.pub", "RSA"],
    ] as const) {
      const listed = (await run(["ssh-keygen", "-lf", join(dir, file)])).stdout.trim();
      const fingerprint = /(SHA256:\S+)/.exec(listed)![1]!;
      expect(listed).toEndWith(`(${label})`);
      expect(fingerprints).toContain(`${fingerprint} (${label})`);
    }
    // the private key is what the .pub file belongs to
    const derived = (await run(["ssh-keygen", "-y", "-f", join(dir, "ssh_host_ed25519_key")])).stdout.trim();
    const info = hostKeyInfo(t.ctx).find((key) => key.type === "ssh-ed25519")!;
    expect(derived.split(" ").slice(0, 2).join(" ")).toBe(info.publicKey);
    expect(JSON.stringify(hostKeyInfo(t.ctx))).not.toContain("PRIVATE");
  });

  test("persist: the same keys come back after a reload, and an existing key is never replaced", async () => {
    const dir = await scratch();
    const first = loadHostKeys(dir).map((key) => key.fingerprint);
    const before = await readFile(join(dir, "ssh_host_ed25519_key"), "utf8");
    // A new process would read from disk: drop the cache by loading through a different spelling of the path.
    const second = loadHostKeys(`${dir}/./`).map((key) => key.fingerprint);
    expect(second).toEqual(first);
    expect(await readFile(join(dir, "ssh_host_ed25519_key"), "utf8")).toBe(before);
  });

  test("a missing key is generated next to an existing one; a broken key is an error, not a silent replacement", async () => {
    const dir = await scratch();
    const first = loadHostKeys(dir);
    await rm(join(dir, "ssh_host_rsa_key"));
    await rm(join(dir, "ssh_host_rsa_key.pub"));
    // fresh read from disk (different cache key): the Ed25519 key is the same, the RSA key is new
    const alias = await scratch();
    await writeFile(join(alias, "ssh_host_ed25519_key"), await readFile(join(dir, "ssh_host_ed25519_key")), { mode: 0o600 });
    const second = loadHostKeys(alias);
    expect(second[0]!.fingerprint).toBe(first[0]!.fingerprint);
    expect(second[1]!.fingerprint).not.toBe(first[1]!.fingerprint);

    const broken = await scratch();
    await writeFile(join(broken, "ssh_host_ed25519_key"), "not a key\n", { mode: 0o600 });
    expect(() => loadHostKeys(broken)).toThrow(/cannot be read/);
    // the file was not touched
    expect(await readFile(join(broken, "ssh_host_ed25519_key"), "utf8")).toBe("not a key\n");
  });

  test("hostKeyFingerprints is empty when SSH is disabled, and never throws", async () => {
    t = await testApp({ SSH_ENABLED: "false" });
    expect(t.ctx.config.ssh).toBeNull();
    expect(hostKeyFingerprints(t.ctx)).toEqual([]);
    expect(hostKeyInfo(t.ctx)).toEqual([]);

    const broken = await scratch();
    await writeFile(join(broken, "ssh_host_ed25519_key"), "garbage", { mode: 0o600 });
    const ctx = { ...t.ctx, config: { ...t.ctx.config, ssh: { ...(await withSsh()), hostKeyDir: broken } } };
    expect(hostKeyFingerprints(ctx)).toEqual([]);
  });
});

async function withSsh() {
  const other = await testApp();
  const ssh = other.ctx.config.ssh!;
  await other.cleanup();
  return ssh;
}
