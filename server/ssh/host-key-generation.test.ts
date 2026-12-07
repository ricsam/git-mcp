import { expect, test } from "bun:test";
import { utils } from "ssh2";
import { generateHostKey, HOST_KEY_SPECS } from "./host-keys";

const ed25519 = HOST_KEY_SPECS.find((spec) => spec.type === "ssh-ed25519")!;

test("every generated Ed25519 host key reads back (ssh2 alone gets about 1 in 200 wrong)", () => {
  for (let i = 0; i < 2000; i++) {
    const pair = generateHostKey(ed25519);
    const parsed = utils.parseKey(pair.private);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!key || key instanceof Error || !key.isPrivateKey()) throw new Error(`generated key ${i} does not read back`);
  }
});

test("malformed keys are discarded, and generation gives up after the attempts", () => {
  let calls = 0;
  const good = utils.generateKeyPairSync("ed25519");
  const flaky = { ...ed25519, generate: () => (++calls < 3 ? { private: "-----BEGIN OPENSSH PRIVATE KEY-----\nnope\n-----END OPENSSH PRIVATE KEY-----\n", public: "" } : good) };
  expect(generateHostKey(flaky).private).toBe(good.private);
  expect(calls).toBe(3);
  const broken = { ...ed25519, generate: () => ({ private: "garbage", public: "" }) };
  expect(() => generateHostKey(broken, 5)).toThrow("Could not generate a usable ssh-ed25519 host key");
});
