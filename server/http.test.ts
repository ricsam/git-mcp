import { afterAll, beforeAll, expect, test } from "bun:test";
import { Hono } from "hono";
import { GitError } from "./git/exec";
import { type AppEnv, errorResponse } from "./http";
import { type TestApp, testApp } from "./test-utils";

let t: TestApp;

beforeAll(async () => {
  t = await testApp();
});

afterAll(() => t.cleanup());

test("a NUL byte in a git argument is refused before git runs, as a 400", async () => {
  await expect(t.ctx.repos.git.run(["log", "--author=\u0000x"])).rejects.toMatchObject({ reason: "invalid_argument" });
  const app = new Hono<AppEnv>();
  app.onError((error, c) => errorResponse(c, error));
  app.get("/api/x", async () => {
    await t.ctx.repos.git.text(["rev-parse", "a\u0000b"]);
    return new Response("unreachable");
  });
  app.get("/api/y", () => {
    throw new GitError("git log failed", "exit", 128, "fatal: bad revision", ["log"]);
  });
  const res = await app.request("/api/x");
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: { code: "invalid_request", message: "Invalid character in input" } });
  // Other git failures stay internal errors.
  expect((await app.request("/api/y")).status).toBe(500);
});
