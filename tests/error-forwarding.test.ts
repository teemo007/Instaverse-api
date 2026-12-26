import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import type { NextFunction, Request, Response } from "express";

import CommentController from "../controllers/comments.js";
import { getStories, getStoryPage } from "../controllers/stories.js";
import { signin, signup } from "../controllers/users.js";
import Comment from "../models/comment.js";
import Story from "../models/storyContent.js";
import User from "../models/user.js";

const response = () => {
  const result = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { result.statusCode = code; return result; },
    json(body: unknown) { result.body = body; return result; },
  };
  return result as unknown as Response & { statusCode: number; body: unknown };
};

const nextCapture = () => {
  let received: unknown;
  return {
    next: ((error: unknown) => { received = error; }) as NextFunction,
    error: () => received,
  };
};

afterEach(() => mock.restoreAll());

test("signin forwards unexpected errors to the shared handler", async () => {
  const failure = new Error("database unavailable");
  mock.method(User, "findOne", () => ({
    select: async () => { throw failure; },
  }) as unknown as ReturnType<typeof User.findOne>);
  const req = { body: { email: "person@example.com", password: "secret" } } as Request;
  const res = response();
  const capture = nextCapture();

  await signin(req, res, capture.next);

  assert.equal(capture.error(), failure);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, undefined);
});

test("getStories forwards unexpected errors to the shared handler", async () => {
  const failure = new Error("database unavailable");
  mock.method(Story.collection, "find", async () => { throw failure; });
  const res = response();
  const capture = nextCapture();

  await getStories({ query: {} } as Request, res, capture.next);

  assert.equal(capture.error(), failure);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, undefined);
});

test("the original feed stays an array even with query parameters", async () => {
  const find = mock.method(Story.collection, "find", () => ({ toArray: async () => [] }));
  const res = response();
  const capture = nextCapture();
  await getStories({ query: { limit: "1" } } as unknown as Request, res, capture.next);
  assert.equal(capture.error(), undefined);
  assert.deepEqual(res.body, []);
  assert.equal(find.mock.calls[0]?.arguments[1]?.limit, undefined);
});

test("getStoryPage requests newest posts first with a stable order for equal dates", async () => {
  const find = mock.method(Story.collection, "find", () => ({ toArray: async () => [] }));
  const res = response();
  const capture = nextCapture();

  await getStoryPage({ query: {} } as Request, res, capture.next);

  assert.equal(capture.error(), undefined);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { items: [], nextCursor: null });
  assert.equal(find.mock.calls[0]?.arguments[1]?.limit, 21);
  const sort = find.mock.calls[0]?.arguments[1]?.sort;
  assert.deepEqual(Object.entries(sort ?? {}), [["postDate", -1], ["_id", -1]]);
});

test("auth handlers reject malformed request bodies with stable errors", async () => {
  const cases = [
    { handler: signin, status: 401, code: "INVALID_CREDENTIALS" },
    { handler: signup, status: 400, code: "VALIDATION_FAILED" },
  ];

  for (const { handler, status, code } of cases) {
    const capture = nextCapture();
    const res = response();

    await handler({ body: undefined } as Request, res, capture.next);

    assert.equal(capture.error(), undefined);
    assert.equal(res.statusCode, status);
    assert.equal((res.body as { code: string }).code, code);
  }
});

test("reply creation rejects malformed request bodies without touching the database", async () => {
  mock.method(Comment, "exists", () => assert.fail("No lookup expected"));
  const capture = nextCapture();
  const res = response();
  const req = {
    body: undefined,
    params: {
      story_id: "507f1f77bcf86cd799439011",
      parentCommentId: "507f191e810c19729de860ea",
    },
    userId: "user-123",
  } as unknown as Request;

  await CommentController.addReplyToCommenet(req, res, capture.next);

  assert.equal(capture.error(), undefined);
  assert.equal(res.statusCode, 400);
  assert.equal((res.body as { code: string }).code, "VALIDATION_FAILED");
});

test("the feed bounds reads, counts comments and breaks date ties by id", async () => {
  const postDate = new Date("2026-01-01T00:00:00.000Z");
  const ids = ["3", "2", "1"].map(value => value.padStart(24, "0"));
  const rows = ids.map(_id => ({ _id, postDate, comments: [ids[0], ids[1]] }));
  const find = mock.method(Story.collection, "find", () => ({ toArray: async () => rows }));
  const capture = nextCapture();
  const res = response();
  await getStoryPage({ query: { limit: "2" } } as unknown as Request, res, capture.next);
  assert.equal(capture.error(), undefined);
  const page = res.body as { items: { _id: string; commentCount: number }[]; nextCursor: string };
  assert.deepEqual(page.items.map(item => String(item._id)), ids.slice(0, 2));
  assert.equal(page.items[0]?.commentCount, 2);
  assert.equal("comments" in page.items[0]!, false);
  assert.equal(page.nextCursor, postDate.toISOString() + "|" + ids[1]);
  assert.equal(find.mock.calls[0]?.arguments[1]?.limit, 3);

  rows.splice(0, 2);
  await getStoryPage({ query: { before: page.nextCursor } } as unknown as Request, res, capture.next);
  assert.equal(capture.error(), undefined);
  const filter = find.mock.calls[1]?.arguments[0];
  assert.deepEqual(JSON.parse(JSON.stringify(filter)), { $or: [
    { postDate: { $lt: postDate.toISOString() } },
    { postDate: postDate.toISOString(), _id: { $lt: ids[1] } },
  ] });
  assert.equal((res.body as { nextCursor: string | null }).nextCursor, null);
});

test("invalid pagination parameters fail before querying stories", async () => {
  mock.method(Story, "find", () => assert.fail("Unexpected database read"));
  for (const query of [{ limit: "0" }, { limit: "51" }, { limit: "2.5" }, { userId: "bad" },
    { before: "bad" }, { before: "2026-02-30T00:00:00.000Z|" + "a".repeat(24) }, { before: ["bad"] }]) {
    const res = response();
    await getStoryPage({ query } as unknown as Request, res, nextCapture().next);
    assert.equal(res.statusCode, 400);
  }
});

test("captions accept 2200 characters and reject longer edits", () => {
  const story = new Story({ caption: "a".repeat(2200), username: "A", image: "test", userId: "a".repeat(24) });
  assert.equal(story.validateSync(), undefined);
  story.caption += "a";
  assert.ok(story.validateSync()?.errors.caption);
});

test("an author page reports the full count for that author", async () => {
  const userId = "a".repeat(24);
  const find = mock.method(Story.collection, "find", () => ({ toArray: async () => [] }));
  const count = mock.method(Story.collection, "countDocuments", async () => 22);
  const capture = nextCapture();
  const res = response();
  await getStoryPage({ query: { userId } } as unknown as Request, res, capture.next);
  assert.equal(capture.error(), undefined);
  assert.equal(String(find.mock.calls[0]?.arguments[0]?.userId), userId);
  assert.equal(String(count.mock.calls[0]?.arguments[0]?.userId), userId);
  assert.deepEqual(res.body, { items: [], nextCursor: null, total: 22 });
});
