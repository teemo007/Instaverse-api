import assert from "node:assert/strict";
import { test } from "node:test";
import { socialFixture, socialUri } from "./socialFixture.js";

test("public profile with the viewer's relationship", { skip: !socialUri }, async t => {
  const { app, a, b, c } = await socialFixture(t);
  const profile = (who: typeof a, id: string) => who.get("/user/" + id);
  const relationship = async (who: typeof a, id: string) => (await profile(who, id).expect(200)).body.relationship;

  await app.get("/user/" + b.id).expect(401);
  await profile(a, "not-an-id").expect(400);
  await profile(a, "0".repeat(24)).expect(404);
  assert.deepEqual((await profile(a, b.id.toUpperCase()).expect(200)).body,
    { id: b.id, username: "Alice", relationship: "none" });
  assert.deepEqual((await profile(a, a.id).expect(200)).body, { id: a.id, username: "A.test", relationship: "self" });
  await a.get("/user/session").expect(200);
  await a.get("/user/search?q=Ali").expect(200);

  await a.post("/friends/requests/" + b.id).expect(200);
  assert.equal(await relationship(a, b.id), "outgoing");
  assert.equal(await relationship(b, a.id), "incoming");
  await b.post("/friends/requests/" + a.id + "/accept").expect(200);
  assert.equal(await relationship(a, b.id), "friends");
  assert.equal(await relationship(b, a.id), "friends");

  // Only the blocker sees the block.
  await a.post("/friends/blocks/" + b.id).expect(204);
  assert.equal(await relationship(a, b.id), "blocked");
  assert.equal(await relationship(b, a.id), "none");
  await b.post("/friends/blocks/" + a.id).expect(204);
  assert.equal(await relationship(b, a.id), "blocked");
  await a.del("/friends/blocks/" + b.id).expect(204);
  assert.equal(await relationship(a, b.id), "none");
  assert.equal(await relationship(b, a.id), "blocked");
  await b.del("/friends/blocks/" + a.id).expect(204);
  assert.equal(await relationship(b, a.id), "none");

  for (let i = 0; i < 60; i++) await profile(c, a.id).expect(200);
  await profile(c, a.id).expect(429);
  await c.get("/user/search?q=A").expect(200);
});
