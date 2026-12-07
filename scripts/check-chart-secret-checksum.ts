// Checks a rendered chart (helm template … | bun scripts/check-chart-secret-checksum.ts): the Deployment's
// checksum/secret annotation must be the SHA-256 of the generated Secret's data as Helm's toJson writes it (sorted
// keys, no spaces). Chart 0.1.0 rendered the Secret twice with different random values on install, so the annotation
// never matched and the first upgrade restarted the pod. Prints no Secret values, only whether they match.
import { createHash } from "node:crypto";

type Doc = { kind?: string; data?: Record<string, string>; spec?: { template?: { metadata?: { annotations?: Record<string, string> } } } };

const docs = (await Bun.stdin.text())
  .split(/^---\s*$/m)
  .map((part) => Bun.YAML.parse(part) as Doc | null)
  .filter((doc): doc is Doc => !!doc && typeof doc === "object");
const deployment = docs.find((doc) => doc.kind === "Deployment");
if (!deployment) throw new Error("The render has no Deployment");
const annotation = deployment.spec?.template?.metadata?.annotations?.["checksum/secret"];
const secret = docs.find((doc) => doc.kind === "Secret");

if (!secret) {
  if (annotation) {
    console.error("checksum/secret is set, but the chart rendered no Secret");
    process.exit(1);
  }
  console.log("No generated Secret (existing Secret): no checksum/secret, as expected");
  process.exit(0);
}
const data = secret.data ?? {};
const json = JSON.stringify(Object.fromEntries(Object.keys(data).sort().map((key) => [key, data[key]])));
const expected = createHash("sha256").update(json).digest("hex");
if (annotation !== expected) {
  console.error(`checksum/secret (${annotation}) is not the SHA-256 of the rendered Secret's data (${expected})`);
  process.exit(1);
}
console.log(`checksum/secret matches the rendered Secret's ${Object.keys(data).length} keys`);
