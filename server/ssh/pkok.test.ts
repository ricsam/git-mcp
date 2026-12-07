import { expect, test } from "bun:test";
import { acceptQuery } from "./server";

/** What PK_OK would carry: ssh2's PKAuthContext.accept() sends key.algo for a query without a signature. */
function query(algo: string, hashAlgo?: string): string | null {
  let sent = null as string | null;
  const auth = { key: { algo }, hashAlgo, accept() { sent = this.key.algo; } };
  acceptQuery(auth);
  return sent;
}

test("PK_OK echoes the signature algorithm the client asked for (RFC 4252), which OpenSSH 10 checks", () => {
  expect(query("ssh-rsa", "sha256")).toBe("rsa-sha2-256");
  expect(query("ssh-rsa", "sha512")).toBe("rsa-sha2-512");
  // Other key types are their own algorithm name; plain ssh-rsa (SHA-1) is left alone (and refused when it signs).
  expect(query("ssh-ed25519")).toBe("ssh-ed25519");
  expect(query("ecdsa-sha2-nistp256")).toBe("ecdsa-sha2-nistp256");
  expect(query("ssh-rsa")).toBe("ssh-rsa");
});
