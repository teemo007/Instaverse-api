import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { Request, Response } from "express";
import mongoose, { Types } from "mongoose";

import { likeStory } from "../controllers/stories.js";
import Story from "../models/storyContent.js";

const storyId = "507f191e810c19729de860ea";
const userId = "507f1f77bcf86cd799439011";

beforeEach(() => {
  mock.method(mongoose.connection, "transaction", (run: () => Promise<unknown>) => run());
});
afterEach(() => mock.restoreAll());

async function toggleLike(id = storyId) {
  let status = 200;
  let body: unknown;
  const res = {
    status(code: number) { status = code; return this; },
    json(value: unknown) { body = value; },
    send(value: unknown) { body = value; },
  };
  const req: Partial<Request> = { userId, params: { id } };
  await likeStory(req as Request, res as unknown as Response, (error) => {
    if (error) throw error;
  });
  return { status, body };
}

test("a toggle sends one update that evaluates the current likes in MongoDB", async (t) => {
  const commentId = new Types.ObjectId();
  const updatedStory = { _id: new Types.ObjectId(storyId), userId: new Types.ObjectId(userId), likes: [userId], comments: [commentId] };
  t.mock.method(mongoose.model("User").collection, "find", () => ({ toArray: async () => [] }));
  const read = t.mock.method(Story.collection, "findOne", async () => updatedStory);
  const expectedUpdate = [{
    $set: {
      likes: {
        $let: {
          vars: { currentLikes: { $ifNull: ["$likes", []] } },
          in: {
            $cond: [
              { $in: [userId, "$$currentLikes"] },
              { $filter: { input: "$$currentLikes", as: "like", cond: { $ne: ["$$like", userId] } } },
              { $concatArrays: ["$$currentLikes", [userId]] },
            ],
          },
        },
      },
    },
  }];
  const write = t.mock.method(Story.collection, "findOneAndUpdate", async (
    filter: unknown, update: unknown, options?: { returnDocument?: string },
  ) => {
    assert.deepEqual(filter, { _id: updatedStory._id });
    assert.deepEqual(update, expectedUpdate);
    assert.equal(options?.returnDocument, "after");
    return updatedStory;
  });

  const result = await toggleLike();

  assert.equal(read.mock.callCount(), 0, "a preceding read can race with another toggle");
  assert.equal(write.mock.callCount(), 1);
  assert.equal(result.status, 200);
  assert.deepEqual((result.body as { comments: unknown[] }).comments, [commentId]);
  assert.equal((result.body as { commentCount: number }).commentCount, 1);
  assert.deepEqual((result.body as { likes: string[] }).likes, [userId]);
});

test("toggling a missing story returns 404", async (t) => {
  t.mock.method(Story.collection, "findOneAndUpdate", async () => null);

  assert.deepEqual(await toggleLike(), { status: 404, body: { message: "Story not found." } });
});

test("an invalid story ID is rejected before writing", async (t) => {
  t.mock.method(Story.collection, "findOneAndUpdate", () => assert.fail("Unexpected database write"));

  assert.equal((await toggleLike("invalid")).status, 404);
});

test("database errors reach the error handler", async (t) => {
  const error = new Error("Database unavailable");
  t.mock.method(Story.collection, "findOneAndUpdate", async () => { throw error; });

  await assert.rejects(toggleLike(), (caught) => caught === error);
});
