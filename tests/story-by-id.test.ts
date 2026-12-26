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
  assert.ok(Array.isArray(feed));
  assert.deepEqual(single, feed.find((item: { _id: string }) => item._id === id));
  assert.equal(single.avatar, "https://ik.imagekit.io/test/avatar.jpg");
  assert.equal(single.comments[0].user_id.username, "Alice");
  assert.equal(single.commentCount, 1);
  const { body: page } = await app.get("/v2/stories").expect(200);
  const { comments, ...summary } = single;
  assert.equal(comments.length, 1);
  assert.deepEqual(page, { items: [summary], nextCursor: null });

  assert.deepEqual((await app.get("/stories/" + id.toUpperCase()).expect(200)).body, single);

  const edited = await a.patch("/stories/" + id, { caption: "Updated" }).expect(200);
  assert.deepEqual(edited.body.comments, [comments[0]._id]);
  assert.equal(edited.body.commentCount, 1);


  await app.get("/stories/not-an-id").expect(400);
  await app.get("/stories/" + "0".repeat(24)).expect(404);
  await Story.deleteOne({ _id: story._id });
  await app.get("/stories/" + id).expect(404);
});

test("legacy clients get the complete feed while v2 clients page by author", { skip: !socialUri }, async t => {
  const { app, a, b } = await socialFixture(t);
  const postDate = new Date("2026-01-01T00:00:00.000Z");
  const rows = await Story.insertMany([a.id, b.id, a.id].map((userId, index) => ({
    userId, postDate, username: "Author", caption: String(index), image: "test-image",
  })));
  const ids = rows.map(row => String(row._id)).reverse();
  const { body: feed } = await app.get("/stories").query({ limit: 1, userId: a.id }).expect(200);
  assert.ok(Array.isArray(feed));
  assert.deepEqual(feed.map(item => item._id), ids);
  for (const post of feed) {
    assert.deepEqual(post.comments, []);
    assert.equal(post.commentCount, 0);
  }

  const query = { userId: a.id, limit: 1 };
  const { body: first } = await app.get("/v2/stories").query(query).expect(200);
  assert.equal(first.total, 2);
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0]._id, ids[0]);
  assert.equal(first.items[0].commentCount, 0);
  assert.equal("comments" in first.items[0], false);
  assert.ok(first.nextCursor);
  const { body: last } = await app.get("/v2/stories").query({ ...query, before: first.nextCursor }).expect(200);
  assert.equal(last.total, 2);
  assert.equal(last.items.length, 1);
  assert.equal(last.items[0]._id, ids[2]);
  assert.equal(last.nextCursor, null);
  await app.get("/v2/stories").query({ before: "invalid" }).expect(400);
});
