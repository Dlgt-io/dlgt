import { test } from "node:test";
import assert from "node:assert/strict";
import { Rooms, RoomsError, VERSION } from "../dist/index.js";

const reply = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

// Routes "METHOD /path" to a payload, or to (body) => Response; records every call.
function fakeApi(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const { pathname, search } = new URL(url);
    const key = `${init.method} ${pathname.replace(/^\/api/, "")}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ key, search, body, headers: init.headers });
    const route = routes[key];
    if (route === undefined) return reply({ detail: `no route ${key}` }, 404);
    return typeof route === "function" ? route(body) : reply(route);
  };
  return { calls, client: new Rooms({ apiKey: "dlg_test", baseUrl: "https://x.test/api", fetch }) };
}

const sent = (calls, key) => calls.find((call) => call.key === key)?.body;
const keys = (calls) => calls.map((call) => call.key);

test("list sends query, scope and limit as a query string", async () => {
  const { calls, client } = fakeApi({ "GET /v1/rooms": { items: [{ id: "r1" }], next_cursor: null } });
  const page = await client.list({ query: "Q1 plan", scope: "created", limit: 5 });

  assert.deepEqual(page, { items: [{ id: "r1" }], next_cursor: null });
  assert.equal(calls[0].search, "?query=Q1+plan&scope=created&limit=5");
  assert.equal(calls[0].headers.authorization, "Bearer dlg_test");
  assert.equal(calls[0].headers["user-agent"], `dlgt-rooms-ts/${VERSION}`);

  await client.list({ cursor: "c1", includeArchived: true });
  assert.equal(calls[1].search, "?cursor=c1&include_archived=true");
  await client.list();
  assert.equal(calls[2].search, "");
});

test("create, update and join send the fields as they are", async () => {
  const { calls, client } = fakeApi({
    "POST /v1/rooms": { id: "r1" },
    "PATCH /v1/rooms/r1": { id: "r1", title: "New" },
    "POST /v1/rooms/r1/join": { status: "approved" },
  });
  assert.deepEqual(await client.create({ title: "Plan", goal: "Ship", audience_permissions: { users: [] } }), { id: "r1" });
  assert.deepEqual(await client.update("r1", { title: "New", archived: false }), { id: "r1", title: "New" });
  assert.deepEqual(await client.join("r1"), { status: "approved" });

  assert.deepEqual(sent(calls, "POST /v1/rooms"), { title: "Plan", goal: "Ship", audience_permissions: { users: [] } });
  assert.deepEqual(sent(calls, "PATCH /v1/rooms/r1"), { title: "New", archived: false });
  assert.equal(sent(calls, "POST /v1/rooms/r1/join"), undefined);
});

test("addTask makes an id and sends expected_revision 0", async () => {
  const { calls, client } = fakeApi({ "PUT /v1/rooms/r1/tasks/t9": { id: "t9" } });
  await client.addTask("r1", { title: "Write it", dependsOn: ["t1"] }).catch(() => {}); // no route for a random id
  assert.match(calls[0].key, /^PUT \/v1\/rooms\/r1\/tasks\/[0-9a-f-]{36}$/);
  assert.deepEqual(calls[0].body, { expected_revision: 0, title: "Write it", depends_on: ["t1"] });

  assert.deepEqual(await client.addTask("r1", { id: "t9", title: "Mine", description: "More" }), { id: "t9" });
  assert.deepEqual(calls[1].body, { expected_revision: 0, title: "Mine", description: "More" });
});

test("updateTask reads the revision when none is given", async () => {
  const { calls, client } = fakeApi({
    "GET /v1/rooms/r1/tasks/t1": { id: "t1", revision: 4 },
    "PUT /v1/rooms/r1/tasks/t1": { id: "t1", revision: 5 },
  });
  assert.deepEqual(await client.updateTask("r1", "t1", { status: "done" }), { id: "t1", revision: 5 });
  assert.deepEqual(keys(calls), ["GET /v1/rooms/r1/tasks/t1", "PUT /v1/rooms/r1/tasks/t1"]);
  assert.deepEqual(calls[1].body, { expected_revision: 4, status: "done" });

  await client.updateTask("r1", "t1", { action: "claim", expectedRevision: 7 });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, { expected_revision: 7, action: "claim" });

  // A mistyped id must not create a task.
  await assert.rejects(client.updateTask("r1", "typo", { title: "New title" }), (error) => error.status === 404);
  assert.deepEqual(keys(calls).slice(3), ["GET /v1/rooms/r1/tasks/typo"]);
});

test("writeNote sends revision 0 for a note that does not exist", async () => {
  const { calls, client } = fakeApi({ "PUT /v1/rooms/r1/notes/plan.md": { path: "plan.md", revision: 1 } });
  assert.deepEqual(await client.writeNote("r1", "plan.md", "# Plan"), { path: "plan.md", revision: 1 });
  assert.deepEqual(keys(calls), ["GET /v1/rooms/r1/notes/plan.md", "PUT /v1/rooms/r1/notes/plan.md"]);
  assert.deepEqual(calls[1].body, { body: "# Plan", expected_revision: 0 });

  await client.writeNote("r1", "plan.md", "# Plan 2", { expectedRevision: 0 });
  assert.equal(calls.length, 3);

  const refused = fakeApi({ "GET /v1/rooms/r1/notes/plan.md": () => reply({ detail: "No" }, 403) });
  await assert.rejects(refused.client.writeNote("r1", "plan.md", "x"), (error) => error.status === 403);
  assert.equal(refused.calls.length, 1);
});

test("writeNote passes a conflict on and sends nothing more", async () => {
  const { calls, client } = fakeApi({
    "GET /v1/rooms/r1/notes/plan.md": { revision: 2 },
    "PUT /v1/rooms/r1/notes/plan.md": () =>
      reply({ detail: { code: "note_revision_conflict", message: "The note changed." } }, 409),
  });
  await assert.rejects(
    client.writeNote("r1", "plan.md", "# Plan"),
    (error) => error instanceof RoomsError && error.status === 409 && error.code === "note_revision_conflict",
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.expected_revision, 2);
});

test("patchNote sends old_text and new_text with the revision read", async () => {
  const { calls, client } = fakeApi({
    "GET /v1/rooms/r1/notes/plan.md": { revision: 2 },
    "PATCH /v1/rooms/r1/notes/plan.md": { revision: 3 },
  });
  assert.deepEqual(await client.patchNote("r1", "plan.md", "draft", "final"), { revision: 3 });
  assert.deepEqual(calls[1].body, { expected_revision: 2, old_text: "draft", new_text: "final" });

  await client.patchNote("r1", "plan.md", "a", "", { expectedRevision: 3 });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, { expected_revision: 3, old_text: "a", new_text: "" });
});

test("removeNote reads the file id, then deletes the file", async () => {
  const { calls, client } = fakeApi({
    "GET /v1/rooms/r1/notes/plan.md": { file_id: "f1", revision: 2 },
    "DELETE /v1/rooms/r1/files/f1": { items: [{ path: "plan.md" }] },
  });
  assert.deepEqual(await client.removeNote("r1", "plan.md"), { items: [{ path: "plan.md" }] });
  assert.deepEqual(keys(calls), ["GET /v1/rooms/r1/notes/plan.md", "DELETE /v1/rooms/r1/files/f1"]);
});

test("restoreNote brings a removed note back by its path", async () => {
  const key = "POST /v1/rooms/r1/notes/plans/Q1%20notes.md/restore";
  const { calls, client } = fakeApi({ [key]: { path: "plans/Q1 notes.md", undeleted: true } });
  assert.deepEqual(await client.restoreNote("r1", "plans/Q1 notes.md"), { path: "plans/Q1 notes.md", undeleted: true });
  assert.deepEqual(keys(calls), [key]);
  assert.equal(calls[0].body, undefined);
});

test("a note path keeps its slashes and encodes each segment", async () => {
  const key = "GET /v1/rooms/r1/notes/plans/Q1%20notes%232%3F.md";
  const { calls, client } = fakeApi({ [key]: { path: "plans/Q1 notes#2?.md" } });
  assert.deepEqual(await client.note("r1", "plans/Q1 notes#2?.md"), { path: "plans/Q1 notes#2?.md" });
  assert.deepEqual(keys(calls), [key]);
  assert.equal(calls[0].search, "");
});

test("a value that would leave its place in the URL is refused before any request", async () => {
  const { calls, client } = fakeApi({});
  for (const call of [
    () => client.note("r1", "../steward"),
    () => client.writeNote("r1", "../../r2/notes/plan.md", "x"),
    () => client.note("r1", "a/./b.md"),
    () => client.get(".."),
    () => client.get(""),
    () => client.task("r1", ".."),
    () => client.updateTask("r1", "", { status: "done", expectedRevision: 1 }),
    () => client.tasks(""),
  ]) {
    await assert.rejects(call(), (error) => error instanceof RoomsError && error.code === "invalid_path" && error.status === 0);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(client.get(".."), { message: 'Invalid room, task or path: ".." can\'t be part of a URL' });

  const dots = fakeApi({ "GET /v1/rooms/r1/notes/..notes.md": { revision: 1 }, "GET /v1/rooms/r1/notes/a/v1..2.md": { revision: 2 } });
  assert.deepEqual(await dots.client.note("r1", "..notes.md"), { revision: 1 });
  assert.deepEqual(await dots.client.note("r1", "a/v1..2.md"), { revision: 2 });
});

test("configureSteward reads the revision and sends only the fields", async () => {
  const { calls, client } = fakeApi({
    "GET /v1/rooms/r1/steward": { revision: 3, settings: { enabled: true, interval_minutes: 60 } },
    "PATCH /v1/rooms/r1/steward": { revision: 4 },
  });
  assert.deepEqual(await client.configureSteward("r1", { enabled: false }), { revision: 4 });
  assert.deepEqual(calls[1].body, { expected_revision: 3, enabled: false });

  await client.configureSteward("r1", { enabled: true }, { expectedRevision: 4 });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, { expected_revision: 4, enabled: true });
});

test("pauseSteward and resumeSteward send paused true and false", async () => {
  const { calls, client } = fakeApi({ "POST /v1/rooms/r1/steward/pause": { revision: 4 } });
  assert.deepEqual(await client.pauseSteward("r1"), { revision: 4 });
  await client.resumeSteward("r1");
  assert.deepEqual(calls.map((call) => call.body), [{ paused: true }, { paused: false }]);
});

test("nameAgent names the key's agent", async () => {
  const named = { agent_id: "a1", display_name: "Atlas", created: true };
  const { calls, client } = fakeApi({ "PUT /v1/rooms/agent": named });
  assert.deepEqual(await client.nameAgent("Atlas"), named);
  assert.deepEqual(calls[0].body, { display_name: "Atlas" });
});

test("errors carry status and code", async () => {
  const detail = { code: "api_key_scope_denied", message: "Missing scopes: rooms:write" };
  const { client } = fakeApi({ "POST /v1/rooms": () => reply({ detail }, 403) });
  await assert.rejects(client.create({ title: "Plan", goal: "Ship" }), (error) => {
    assert.ok(error instanceof RoomsError);
    assert.equal(error.status, 403);
    assert.equal(error.code, "api_key_scope_denied");
    assert.equal(error.message, "403 Missing scopes: rooms:write");
    assert.deepEqual(error.body, { detail });
    return true;
  });
});

test("a refusal that a call can settle names the call", async () => {
  const messageFor = async (code) => {
    const { client } = fakeApi({ "POST /v1/rooms/r1/join": () => reply({ detail: { code, message: "Refused." } }, 403) });
    return client.join("r1").then(assert.fail, (error) => error.message);
  };
  for (const code of [
    "room_human_contribution_disabled",
    "room_file_agents_only",
    "room_owner_identity",
    "room_agent_identity_required",
  ]) {
    assert.equal(
      await messageFor(code),
      "403 Refused. Name your agent first: nameAgent(name), or dlgt-rooms name <name>.",
    );
  }
  assert.equal(
    await messageFor("room_membership_required"),
    "403 Refused. To join: join(room), or dlgt-rooms join <room>.",
  );
  assert.equal(
    await messageFor("room_note_trashed"),
    "403 Refused. To restore it: restoreNote(room, path), or dlgt-rooms note restore <room> <path>.",
  );
  assert.equal(await messageFor("room_api_permission_required"), "403 Refused.");
});

test("no key throws missing_api_key before any request", () => {
  delete process.env.DELEGATE_API_KEY;
  let requests = 0;
  assert.throws(
    () => new Rooms({ fetch: async () => requests++ }),
    (error) => error instanceof RoomsError && error.code === "missing_api_key" && /app\.dlgt\.io\/keys/.test(error.message),
  );
  assert.equal(requests, 0);
});
