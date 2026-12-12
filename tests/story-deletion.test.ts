import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Request, RequestHandler, Response } from "express";
import mongoose, { type ClientSession } from "mongoose";

import CommentController from "../controllers/comments.js";
import { deleteStory } from "../controllers/stories.js";
import Comment from "../models/comment.js";
import Story from "../models/storyContent.js";
import { cleanupOrphanComments } from "../scripts/cleanup-orphan-comments.js";

const storyId = "507f191e810c19729de860ea";
const owner = "507f1f77bcf86cd799439011";
const session = {} as ClientSession;

async function invoke(handler: RequestHandler, req: Partial<Request>) {
  let status = 200;
  let body: unknown;
  const res = {
    status(code: number) { status = code; return this; },
    json(value: unknown) { body = value; },
  };
  await handler(req as Request, res as unknown as Response, (error) => {
    if (error) throw error;
  });
  return { status, body };
}

const invokeDelete = (id = storyId) => invoke(deleteStory, { userId: owner, params: { id } });

function mockDeletion(t: TestContext, deletedCount = 1) {
  const story = { _id: new mongoose.Types.ObjectId(storyId), userId: owner };
  t.mock.method(Story, "findById", async () => story);
  t.mock.method(Story, "findByIdAndDelete", async () => story);
  const transaction = t.mock.method(mongoose.connection, "transaction", (run: (session: ClientSession) => Promise<unknown>) => run(session));
  const deleteOne = t.mock.method(Story, "deleteOne", async () => ({ deletedCount }));
  return { story, transaction, deleteOne };
}

test("deleting a story removes all its comments and replies in the same transaction", async (t) => {
  const { story, transaction, deleteOne } = mockDeletion(t);
  const deleteComments = t.mock.method(Comment, "deleteMany", async () => ({ deletedCount: 2 }));

  assert.deepEqual(await invokeDelete(), { status: 200, body: { message: "Story deleted successfully" } });
  assert.equal(transaction.mock.callCount(), 1);
  assert.deepEqual(deleteOne.mock.calls[0]?.arguments, [{ _id: story._id, userId: owner }, { session }]);
  assert.deepEqual(deleteComments.mock.calls[0]?.arguments, [{ story_id: story._id }, { session }]);
});

test("a concurrent deletion returns 404 without a second comment deletion", async (t) => {
  mockDeletion(t, 0);
  t.mock.method(Comment, "deleteMany", () => assert.fail("No second cascade expected"));

  assert.deepEqual(await invokeDelete(), { status: 404, body: { message: "Story not found." } });
});

test("a failed cascade is forwarded instead of responding with success", async (t) => {
  mockDeletion(t);
  const error = new Error("Could not delete comments");
  t.mock.method(Comment, "deleteMany", async () => { throw error; });

  await assert.rejects(invokeDelete(), (caught) => caught === error);
});

function mockOrphans(t: TestContext, ids: mongoose.Types.ObjectId[]) {
  const cursor = {
    async *[Symbol.asyncIterator]() {
      for (const _id of ids) yield { _id };
    },
    async close() {},
  };
  t.mock.method(Comment, "aggregate", (pipeline: unknown[]) => {
    assert.deepEqual(pipeline, [
      { $project: { story_id: 1 } },
      { $lookup: { from: Story.collection.name, localField: "story_id", foreignField: "_id", as: "story" } },
      { $match: { "story.0": { $exists: false } } },
      { $project: { _id: 1 } },
    ]);
    return { cursor: () => cursor };
  });
}

test("orphan cleanup counts candidates by default without deleting", async (t) => {
  mockOrphans(t, [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()]);
  t.mock.method(Comment, "deleteMany", () => assert.fail("Dry run must not delete"));

  assert.deepEqual(await cleanupOrphanComments(), { found: 2, deleted: 0 });
});

test("orphan cleanup deletes only candidate IDs in bounded batches", async (t) => {
  const ids = Array.from({ length: 501 }, () => new mongoose.Types.ObjectId());
  const batches: mongoose.Types.ObjectId[][] = [];
  mockOrphans(t, ids);
  t.mock.method(Comment, "deleteMany", async (filter: { _id: { $in: mongoose.Types.ObjectId[] } }) => {
    batches.push([...filter._id.$in]);
    return { deletedCount: filter._id.$in.length };
  });

  assert.deepEqual(await cleanupOrphanComments(true), { found: 501, deleted: 501 });
  assert.deepEqual(batches, [ids.slice(0, 500), ids.slice(500)]);
});

const testUri = process.env.STORY_DELETION_TEST_URI;
test("story deletion and cleanup against a MongoDB replica set", { skip: !testUri }, async (t) => {
  const url = new URL(testUri!);
  assert.equal(url.protocol, "mongodb:");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Use a local test replica set");
  await mongoose.connect(testUri!, { dbName: `story_deletion_test_${randomUUID()}`, serverSelectionTimeoutMS: 5000 });
  t.after(async () => {
    try {
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  const createStory = () => Story.create({ caption: "Test", username: "test", userId: owner, image: "test-image" });
  const createThread = async (id: mongoose.Types.ObjectId) => {
    const parent = await Comment.create({ story_id: id, user_id: owner, content: "Comment" });
    await Comment.create({ story_id: id, user_id: owner, content: "Reply", parentId: parent._id });
    return parent;
  };

  const deleted = await createStory();
  const retained = await createStory();
  await createThread(deleted._id);
  await createThread(retained._id);

  await t.test("a failure after both deletes rolls back the story and its thread", async (t) => {
    const deleteMany = Comment.deleteMany.bind(Comment);
    const failure = new Error("Abort cascade after writing to MongoDB");
    t.mock.method(Comment, "deleteMany", async (...args: Parameters<typeof Comment.deleteMany>) => {
      await deleteMany(...args);
      throw failure;
    });

    await assert.rejects(invokeDelete(String(deleted._id)), (error) => error === failure);
    assert.ok(await Story.exists({ _id: deleted._id }));
    assert.equal(await Comment.countDocuments({ story_id: deleted._id }), 2);
  });

  assert.equal((await invokeDelete(String(deleted._id))).status, 200);
  assert.equal(await Story.exists({ _id: deleted._id }), null);
  assert.equal(await Comment.countDocuments({ story_id: deleted._id }), 0);
  assert.equal(await Comment.countDocuments({ story_id: retained._id }), 2);

  const concurrent = await createStory();
  const parent = await createThread(concurrent._id);
  const [deletion, reply] = await Promise.all([
    invokeDelete(String(concurrent._id)),
    invoke(CommentController.addReplyToCommenet, {
      userId: owner,
      params: { story_id: String(concurrent._id), parentCommentId: String(parent._id) },
      body: { content: "Concurrent reply" },
    }),
  ]);
  assert.equal(deletion.status, 200);
  assert.ok([201, 404].includes(reply.status));
  assert.equal(await Comment.countDocuments({ story_id: concurrent._id }), 0);

  await createThread(deleted._id);
  assert.deepEqual(await cleanupOrphanComments(), { found: 2, deleted: 0 });
  assert.equal(await Comment.countDocuments({ story_id: deleted._id }), 2);
  assert.deepEqual(await cleanupOrphanComments(true), { found: 2, deleted: 2 });
  assert.deepEqual(await cleanupOrphanComments(), { found: 0, deleted: 0 });
  assert.equal(await Comment.countDocuments({ story_id: retained._id }), 2);
});
