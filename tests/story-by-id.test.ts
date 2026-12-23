import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";

import { getStory } from "../controllers/stories.js";
import Story from "../models/storyContent.js";
import User from "../models/user.js";
import { socialFixture, socialUri } from "./socialFixture.js";

async function invokeGetStory(id: string) {
  let status = 200;
  let body: unknown;
  const res = {
    status(code: number) { status = code; return this; },
    json(value: unknown) { body = value; },
  };
  await getStory({ params: { id } } as unknown as Request, res as unknown as Response, (error) => {
    if (error) throw error;
  });
  return { status, body };
}

test("an id that is not a 24-character hex string is rejected before reading", async (t) => {
  t.mock.method(Story, "findById", () => assert.fail("Unexpected database read"));

  for (const id of ["not-an-id", "aaaaaaaaaaaa", "507f191e810c19729de860e", "507f191e810c19729de860eaa"]) {
    assert.deepEqual(await invokeGetStory(id), { status: 400, body: { message: "Invalid story id." } });
  }
});

test("an unknown story returns 404", async (t) => {
  t.mock.method(Story, "findById", () => ({ populate: async () => null }));

  assert.deepEqual(await invokeGetStory("507f191e810c19729de860ea"),
    { status: 404, body: { message: "Story not found." } });
});

test("database errors reach the error handler", async (t) => {
  const error = new Error("Database unavailable");
  t.mock.method(Story, "findById", () => ({ populate: async () => { throw error; } }));

  await assert.rejects(invokeGetStory("507f191e810c19729de860ea"), (caught) => caught === error);
});

test("GET /stories/:id returns the feed item without a session", { skip: !socialUri }, async (t) => {
  const { app, a, b } = await socialFixture(t);
  await User.updateOne({ _id: a.id }, { avatar: "https://ik.imagekit.io/test/avatar.jpg" });
  const story = await Story.create({ caption: "Shared", username: "A.test", userId: a.id, image: "test-image" });
  const id = String(story._id);
  await b.post("/comments/" + id + "/add", { content: "Nice" }).expect(201);

  const { body: feed } = await app.get("/stories").expect(200);
  const { body: single } = await app.get("/stories/" + id).expect(200);
  assert.deepEqual(single, feed.find((item: { _id: string }) => item._id === id));
  assert.equal(single.avatar, "https://ik.imagekit.io/test/avatar.jpg");
  assert.equal(single.comments[0].user_id.username, "Alice");
  assert.deepEqual((await app.get("/stories/" + id.toUpperCase()).expect(200)).body, single);

  await app.get("/stories/not-an-id").expect(400);
  await app.get("/stories/" + "0".repeat(24)).expect(404);
  await Story.deleteOne({ _id: story._id });
  await app.get("/stories/" + id).expect(404);
});
