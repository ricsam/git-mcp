import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { RepoRow } from "../repos-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { commitFiles, errorOf, get, send } from "./testing";

let t: TestApp;
let alice: TestUser;
let repo: RepoRow;

const BASE = "/api/repos/alice/inputs";

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice", handle: "alice", email: "alice@example.com" });
  repo = await t.repo({ owner: alice, name: "inputs", visibility: "private", init: true });
  await commitFiles(t, repo, { branch: "main", message: "Content", files: { "src/app.ts": "export const app = 1;\n", "docs/guide.md": "guide\n" } });
  await commitFiles(t, repo, { branch: "feature/x", from: "main", message: "Feature", files: { "feature.txt": "f\n" } });
});

afterAll(() => t.cleanup());

/** Control characters as they arrive in a URL (percent-encoded) and in JSON. */
const CONTROL = ["%00", "a%00b", "%01", "%08", "%09", "%0a", "%0d", "%1b", "%1f", "%7f"];

const READ_ROUTES = [
  "commits?author={x}",
  "commits?since={x}",
  "commits?until={x}",
  "commits?ref={x}",
  "commits?path={x}",
  "commits/{x}",
  "commits/main?path={x}",
  "tree?ref={x}",
  "tree?path={x}",
  "tree-commits?ref={x}",
  "tree-commits?path={x}",
  "blob?path={x}",
  "blob?ref={x}&path=README.md",
  "raw?path={x}",
  "raw?ref={x}&path=README.md",
  "readme?ref={x}",
  "readme?path={x}",
  "compare?base={x}",
  "compare?head={x}",
  "compare?headRepo={x}",
  "compare?path={x}",
  "blame?path={x}",
  "blame?ref={x}&path=README.md",
  "archive?ref={x}",
  "search?q={x}",
  "search?q=app&ref={x}",
  "search?q=app&path={x}",
  "resolve?spec={x}",
  "resolve?spec=main/{x}",
  "branches?q={x}",
];

describe("control characters in free text are 400, never 500", () => {
  test("query and path parameters of every read route", async () => {
    for (const template of READ_ROUTES) {
      for (const value of CONTROL) {
        const path = `${BASE}/${template.replace("{x}", value)}`;
        const res = await get(t, alice, path);
        const error = await errorOf(res);
        // Tab and line breaks are fine in some places (none of these reach git, though): the answer is 4xx and never 5xx.
        expect([path, error.status < 500]).toEqual([path, true]);
        // (A tab is fine in search text: it is a plain character there.)
        if (!(template === "search?q={x}" && value === "%09")) expect([path, error.status, error.code]).toEqual([path, 400, "invalid_request"]);
      }
    }
    const everywhere = await errorOf(await get(t, alice, "/api/search/code?q=a%00b"));
    expect(everywhere).toMatchObject({ status: 400, code: "invalid_request" });
  });

  test("the author filter of the commit list, as reported (author=%00)", async () => {
    expect(await errorOf(await get(t, alice, `${BASE}/commits?author=%00`))).toMatchObject({ status: 400, code: "invalid_request" });
    expect((await get(t, alice, `${BASE}/commits?author=alice`)).status).toBe(200);
  });

  test("JSON bodies of the write routes", async () => {
    const bad = ["a\u0000b", "\u0000", "a\nb", "a\u0001", "\u007f"];
    const post = (path: string, body: unknown) => send(t, alice, `${BASE}/${path}`, "POST", body);
    for (const value of bad) {
      const cases: [string, unknown][] = [
        ["branches", { name: value }],
        ["branches", { name: "ok", from: value }],
        ["tags", { name: value }],
        ["tags", { name: "ok", from: value }],
        ["commits", { branch: value, message: "m", actions: [{ action: "create", path: "a.txt", content: "x" }] }],
        ["commits", { branch: "main", startFrom: value, message: "m", actions: [{ action: "create", path: "a.txt", content: "x" }] }],
        ["commits", { branch: "main", message: "m", actions: [{ action: "create", path: `a${value}.txt`, content: "x" }] }],
        ["commits", { branch: "main", message: "m", actions: [{ action: "update", path: `a${value}.txt`, content: "x" }] }],
        ["commits", { branch: "main", message: "m", actions: [{ action: "delete", path: `a${value}.txt` }] }],
        ["commits", { branch: "main", message: "m", actions: [{ action: "move", path: "ok.txt", previousPath: `a${value}.txt` }] }],
        ["commits", { branch: "main", message: "m", actions: [{ action: "move", path: `a${value}.txt`, previousPath: "src/app.ts" }] }],
      ];
      for (const [path, body] of cases) {
        const error = await errorOf(await post(path, body));
        expect([path, JSON.stringify(body).slice(0, 80), error.status, error.code]).toEqual([path, JSON.stringify(body).slice(0, 80), 400, "invalid_request"]);
      }
    }
    // NUL bytes in messages (the other control characters are fine there).
    for (const [path, body] of [
      ["tags", { name: "ok", message: "x\u0000y" }],
      ["commits", { branch: "new-one", message: "x\u0000y", actions: [{ action: "create", path: "a.txt", content: "x" }] }],
    ] as [string, unknown][]) expect([path, (await errorOf(await post(path, body))).status]).toEqual([path, 400]);
    // Nothing was created.
    expect(await t.head(repo, "new-one")).toBeNull();
  });

  test("names in the path of DELETE routes", async () => {
    for (const value of ["%00", "a%00b", "%01", "%7f"]) {
      for (const kind of ["branches", "tags"]) {
        const error = await errorOf(await send(t, alice, `${BASE}/${kind}/${value}`, "DELETE"));
        expect([kind, value, error.status, error.code]).toEqual([kind, value, 400, "invalid_request"]);
      }
    }
    // A line break does not even match the route: no such branch can exist.
    for (const kind of ["branches", "tags"]) expect((await errorOf(await send(t, alice, `${BASE}/${kind}/a%0ab`, "DELETE"))).status).toBe(404);
  });
});

describe("odd input never makes the server fail", () => {
  // A deterministic pseudo-random walk over routes and nasty values.
  let seed = 20260117;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed % n;
  };
  const POOL = [
    "", "a", ".", "..", "/", "//", "-", "--", "--all", "-x", "%", "%2f", "%2F", "%2e%2e", "%ZZ", "%FF", "%ED%A0%80", "%C0%AF", "%00", "%0a", " ", "+", "é", "🙂", "日本語", "\u202e", "\u2028",
    "main", "HEAD", "refs/heads/main", "refs/tags/x", "feature/x", "feature/x/feature.txt", "main^", "main~1", "main^{tree}", "main:README.md", "@{u}", "@", "*", "?", "[a-z]", "\\", "'", '"', "`", "$(id)", ";id", "|", "&", "<script>",
    "src/app.ts", "src/", "src//app.ts", "docs/../src/app.ts", "./src", "README.md", ".git", ".git/config", "a".repeat(300), "a/".repeat(100), "0".repeat(40), "f".repeat(40), "abcd", "ABCDEF12",
  ];
  const pick = () => encodeURIComponent(POOL[random(POOL.length)]!).replace(/%25(00|0a|2f|2F|ZZ|FF|ED|C0|2e|A0|80|AF)/g, "%$1");
  const routes = [
    (v: string) => `commits?ref=${v}&path=${pick()}&author=${pick()}&since=${pick()}&until=${pick()}&limit=${pick()}&cursor=${pick()}`,
    (v: string) => `commits/${v}?path=${pick()}&w=${pick()}`,
    (v: string) => `tree?ref=${v}&path=${pick()}`,
    (v: string) => `tree-commits?ref=${v}&path=${pick()}`,
    (v: string) => `blob?ref=${v}&path=${pick()}`,
    (v: string) => `raw?ref=${v}&path=${pick()}&download=${pick()}`,
    (v: string) => `readme?ref=${v}&path=${pick()}`,
    (v: string) => `compare?base=${v}&head=${pick()}&headRepo=${pick()}&path=${pick()}&w=${pick()}`,
    (v: string) => `blame?ref=${v}&path=${pick()}`,
    (v: string) => `archive?ref=${v}&format=${pick()}`,
    (v: string) => `search?q=${v}&ref=${pick()}&path=${pick()}&limit=${pick()}`,
    (v: string) => `resolve?spec=${v}`,
    (v: string) => `branches?q=${v}&cursor=${pick()}&limit=${pick()}&aheadBehind=${pick()}`,
    (v: string) => `tags?cursor=${v}&limit=${pick()}`,
  ];

  test("random combinations of values for the parameters of every read route answer 2xx or 4xx", async () => {
    const failures: string[] = [];
    for (let i = 0; i < 700; i++) {
      const path = `${BASE}/${routes[random(routes.length)]!(pick())}`;
      let res: Response;
      try {
        res = await get(t, alice, path);
      } catch (error) {
        failures.push(`${path} threw ${String(error)}`);
        continue;
      }
      // Drain the body: archives and raw files are streams.
      await res.arrayBuffer().catch(() => failures.push(`${path}: body failed`));
      if (res.status >= 500) failures.push(`${path} -> ${res.status}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);

  test("odd values in the paths of other routes and of the instance-wide search", async () => {
    const failures: string[] = [];
    // (Deleting the real feature branch would be a legitimate request: leave its name out.)
    const pickOther = () => {
      for (;;) {
        const value = pick();
        try {
          if (decodeURIComponent(value) === "feature/x") continue;
        } catch {
          // not decodable: cannot be that name
        }
        return value;
      }
    };
    for (let i = 0; i < 200; i++) {
      const paths = [`${BASE}/branches/${pickOther()}`, `${BASE}/tags/${pickOther()}`, `${BASE}/commits/${pick()}`, `/api/search/code?q=${pick()}&limit=${pick()}`];
      for (const path of paths) {
        const res = await (path.includes("/branches/") || path.includes("/tags/") ? send(t, alice, path, "DELETE") : get(t, alice, path));
        await res.arrayBuffer();
        if (res.status >= 500) failures.push(`${path} -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
    // The fuzz must not have deleted anything it should not have: the real branches are all still there.
    expect(await t.head(repo, "main")).not.toBeNull();
    expect(await t.head(repo, "feature/x")).not.toBeNull();
  }, 120_000);
});
