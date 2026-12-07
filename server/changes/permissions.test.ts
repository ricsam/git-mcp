import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TestUser } from "../test-utils";
import { type World, world } from "./testing";

type Who = { name: string; user: (w: World) => TestUser | null };

const WHO: Who[] = [
  { name: "anonymous", user: () => null },
  { name: "signed-in stranger", user: (w) => w.dave },
  { name: "reader", user: (w) => w.carol },
  { name: "writer (author)", user: (w) => w.bob },
  { name: "writer (other)", user: (w) => w.erin },
  { name: "maintainer", user: (w) => w.maintainer! },
  { name: "owner (admin)", user: (w) => w.alice },
  { name: "instance administrator", user: (w) => w.admin },
];

declare module "./testing" {
  interface World {
    maintainer?: TestUser;
  }
}

async function setup(visibility: "public" | "internal" | "private") {
  const w = await world({ visibility });
  w.maintainer = w.t.user({ name: "Maria", handle: "maria", email: "maria@example.com" });
  w.t.collaborator(w.repo, w.maintainer, "maintain");
  return w;
}

/** The status of what each kind of person gets for one action. */
async function matrix(w: World, action: (user: TestUser | null, who: Who) => Promise<number>): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const who of WHO) result[who.name] = await action(who.user(w), who);
  return result;
}

describe("a public repository", () => {
  let w: World;
  beforeAll(async () => {
    w = await setup("public");
    await w.branch("feature", { "f.txt": "1\n" });
  });
  afterAll(() => w.cleanup());

  test("reading: everybody, anonymous included", async () => {
    const mr = await w.openMr("feature");
    for (const suffix of ["", `/${mr.number}`, `/${mr.number}/commits`, `/${mr.number}/diff`, `/${mr.number}/timeline`, `/${mr.number}/comments`]) {
      const statuses = await matrix(w, (user) => w.changes(user, "GET", suffix).then((r) => r.status));
      expect([suffix, Object.values(statuses)]).toEqual([suffix, WHO.map(() => 200)]);
    }
  });

  test("opening a merge request needs write; opening a pull request needs a signed-in user with a fork", async () => {
    const attempt = (user: TestUser | null, sourceBranch: string) => w.changes(user, "POST", "", { title: `from ${sourceBranch}`, sourceBranch });
    // Everyone gets their own branch of the same name only once, so each person tries a different one.
    const statuses: Record<string, number> = {};
    for (const [i, who] of WHO.entries()) {
      const branch = `mr-${i}`;
      await w.branch(branch, { [`mr-${i}.txt`]: "x\n" });
      statuses[who.name] = (await attempt(who.user(w), branch)).status;
    }
    expect(statuses).toEqual({
      anonymous: 401,
      "signed-in stranger": 403,
      reader: 403,
      "writer (author)": 201,
      "writer (other)": 201,
      maintainer: 201,
      "owner (admin)": 201,
      "instance administrator": 201,
    });
  });

  test("a pull request from a fork: any signed-in user who can read the target", async () => {
    const statuses: Record<string, number> = {};
    for (const [i, who] of WHO.entries()) {
      const user = who.user(w);
      if (!user) {
        statuses[who.name] = (await w.changes(null, "POST", "", { title: "x", sourceRepo: "dave/demo", sourceBranch: "main" })).status;
        continue;
      }
      // Writers and above would use branches, but a pull request from their own fork is open to them as well.
      const fork = await w.t.repo({ owner: user, name: `fork-${i}`, visibility: "public", forkOf: w.repo });
      await w.branch("work", { [`pr-${i}.txt`]: "x\n" }, { repo: fork });
      statuses[who.name] = (await w.changes(user, "POST", "", { title: "from a fork", sourceRepo: `${user.user.handle}/fork-${i}`, sourceBranch: "work" })).status;
    }
    expect(statuses).toEqual({
      anonymous: 401,
      "signed-in stranger": 201,
      reader: 201,
      "writer (author)": 201,
      "writer (other)": 201,
      maintainer: 201,
      "owner (admin)": 201,
      "instance administrator": 201,
    });
  });

  test("commenting and reviewing: every signed-in user who can read; approving needs someone other than the author", async () => {
    const mr = await w.openMr("feature", { title: "Discuss", as: w.bob }).catch(() => null);
    expect(mr).toBeNull(); // (already open)
    const number = (await w.changes(null, "GET", "?state=open")).body.items.find((i: any) => i.sourceBranch === "feature").number;
    const comment = await matrix(w, (user) => w.changes(user, "POST", `/${number}/comments`, { body: "hello" }).then((r) => r.status));
    expect(comment).toEqual({ anonymous: 401, "signed-in stranger": 201, reader: 201, "writer (author)": 201, "writer (other)": 201, maintainer: 201, "owner (admin)": 201, "instance administrator": 201 });
    const review = await matrix(w, (user) => w.changes(user, "POST", `/${number}/reviews`, { state: "commented", body: "remark" }).then((r) => r.status));
    expect(review).toEqual({ anonymous: 401, "signed-in stranger": 201, reader: 201, "writer (author)": 201, "writer (other)": 201, maintainer: 201, "owner (admin)": 201, "instance administrator": 201 });
    const approve = await matrix(w, (user) => w.changes(user, "POST", `/${number}/reviews`, { state: "approved" }).then((r) => r.status));
    expect(approve).toEqual({ anonymous: 401, "signed-in stranger": 201, reader: 201, "writer (author)": 403, "writer (other)": 201, maintainer: 201, "owner (admin)": 201, "instance administrator": 201 });
  });

  test("editing and closing: the author, or maintainers (edit) and writers (close)", async () => {
    await w.branch("edit-me", { "e.txt": "1\n" });
    const mr = await w.openMr("edit-me");
    const edit = await matrix(w, (user) => w.changes(user, "PATCH", `/${mr.number}`, { title: "Renamed" }).then((r) => r.status));
    expect(edit).toEqual({ anonymous: 401, "signed-in stranger": 403, reader: 403, "writer (author)": 200, "writer (other)": 403, maintainer: 200, "owner (admin)": 200, "instance administrator": 200 });
    const close = await matrix(w, async (user) => {
      const status = (await w.changes(user, "PATCH", `/${mr.number}`, { state: "closed" })).status;
      if (status === 200) await w.changes(w.alice, "PATCH", `/${mr.number}`, { state: "open" });
      return status;
    });
    expect(close).toEqual({ anonymous: 401, "signed-in stranger": 403, reader: 403, "writer (author)": 200, "writer (other)": 200, maintainer: 200, "owner (admin)": 200, "instance administrator": 200 });
    const view = (await w.changes(w.erin, "GET", `/${mr.number}`)).body.permissions;
    expect(view).toMatchObject({ edit: false, close: true, merge: true });
    const maintainerView = (await w.changes(w.maintainer!, "GET", `/${mr.number}`)).body.permissions;
    expect(maintainerView).toMatchObject({ edit: true, close: true, merge: true });
  });

  test("merging: write and above", async () => {
    const statuses: Record<string, number> = {};
    for (const [i, who] of WHO.entries()) {
      await w.branch(`mg-${i}`, { [`mg-${i}.txt`]: "x\n" });
      const mr = await w.openMr(`mg-${i}`, { as: w.bob });
      statuses[who.name] = (await w.changes(who.user(w), "POST", `/${mr.number}/merge`, { method: "squash" })).status;
    }
    expect(statuses).toEqual({
      anonymous: 401,
      "signed-in stranger": 403,
      reader: 403,
      "writer (author)": 200,
      "writer (other)": 200,
      maintainer: 200,
      "owner (admin)": 200,
      "instance administrator": 200,
    });
  });
});

describe("roles that come from groups", () => {
  test("a group's members have their group role on its repositories; shares give a role on one repository", async () => {
    const w = await world({ visibility: "private" });
    try {
      const team = w.t.group({ name: "Team", slug: "team", admin: w.alice, members: [[w.bob, "write"], [w.carol, "read"], [w.erin, "maintain"]] });
      const repo = await w.t.repo({ owner: team, name: "service", visibility: "private", init: true, createdBy: w.alice });
      const api = "/api/repos/team/service";
      await w.t.commit(repo, { branch: "feat", from: "main", files: { "f.txt": "1\n" } });
      const open = (user: any) => w.call(user, "POST", `${api}/changes`, { title: "From a branch", sourceBranch: "feat" });
      expect((await open(w.carol)).status).toBe(403); // a group reader
      expect((await open(w.dave)).status).toBe(404); // nobody
      const created = await open(w.bob); // a group writer
      expect(created.status).toBe(201);
      const number = created.body.number;
      expect((await w.call(w.dave, "GET", `${api}/changes/${number}`)).status).toBe(404);
      expect((await w.call(w.carol, "GET", `${api}/changes/${number}`)).body.permissions).toMatchObject({ merge: false, comment: true, edit: false });
      expect((await w.call(w.erin, "GET", `${api}/changes/${number}`)).body.permissions).toMatchObject({ merge: true, edit: true });
      // Share the repository with another group: its members read it and may review, but not merge.
      const guests = w.t.group({ name: "Guests", slug: "guests", admin: w.alice, members: [[w.dave, "read"]] });
      w.t.ctx.db.query("INSERT INTO repo_group_shares (repo_id, group_id, role, added_at) VALUES (?, ?, 'read', ?)").run(repo.id, guests.id, new Date().toISOString());
      expect((await w.call(w.dave, "GET", `${api}/changes/${number}`)).status).toBe(200);
      expect((await w.call(w.dave, "POST", `${api}/changes/${number}/comments`, { body: "A guest's remark" })).status).toBe(201);
      expect((await w.call(w.dave, "POST", `${api}/changes/${number}/merge`, {})).status).toBe(403);
      expect((await w.call(w.erin, "POST", `${api}/changes/${number}/merge`, { method: "merge" })).status).toBe(200);
    } finally {
      await w.cleanup();
    }
  });
});

describe("internal and private repositories", () => {
  test("internal: every signed-in user reads and comments; anonymous visitors see nothing", async () => {
    const w = await setup("internal");
    try {
      await w.branch("f", { "f.txt": "1\n" });
      const mr = await w.openMr("f");
      const read = await matrix(w, (user) => w.changes(user, "GET", `/${mr.number}`).then((r) => r.status));
      expect(read).toEqual({ anonymous: 404, "signed-in stranger": 200, reader: 200, "writer (author)": 200, "writer (other)": 200, maintainer: 200, "owner (admin)": 200, "instance administrator": 200 });
      const comment = await matrix(w, (user) => w.changes(user, "POST", `/${mr.number}/comments`, { body: "hi" }).then((r) => r.status));
      expect(comment.anonymous).toBe(401 === comment.anonymous ? 401 : 404); // anonymous callers are asked to sign in or told nothing exists
      expect(comment["signed-in stranger"]).toBe(201);
    } finally {
      await w.cleanup();
    }
  });

  test("private: only people with a role, and instance administrators, see anything", async () => {
    const w = await setup("private");
    try {
      await w.branch("f", { "f.txt": "1\n" });
      const mr = await w.openMr("f");
      for (const [method, suffix, body] of [
        ["GET", "", undefined],
        ["GET", `/${mr.number}`, undefined],
        ["GET", `/${mr.number}/diff`, undefined],
        ["POST", `/${mr.number}/comments`, { body: "hi" }],
        ["POST", `/${mr.number}/merge`, {}],
        ["POST", "", { title: "x", sourceBranch: "f" }],
      ] as const) {
        const statuses = await matrix(w, (user) => w.changes(user, method, suffix, body).then((r) => r.status));
        // Strangers and anonymous visitors cannot tell the repository exists.
        expect([method, suffix, statuses["signed-in stranger"]]).toEqual([method, suffix, 404]);
        if (method === "GET") expect([method, suffix, statuses.anonymous]).toEqual([method, suffix, 404]);
        else expect([method, suffix, [401, 404].includes(statuses.anonymous!)]).toEqual([method, suffix, true]);
      }
      const read = await matrix(w, (user) => w.changes(user, "GET", `/${mr.number}`).then((r) => r.status));
      expect(read).toEqual({ anonymous: 404, "signed-in stranger": 404, reader: 200, "writer (author)": 200, "writer (other)": 200, maintainer: 200, "owner (admin)": 200, "instance administrator": 200 });
    } finally {
      await w.cleanup();
    }
  });
});
