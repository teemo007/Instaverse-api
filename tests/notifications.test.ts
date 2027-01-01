import assert from "node:assert/strict";
import { test } from "node:test";
import mongoose from "mongoose";
import Notification from "../models/notification.js";
import Story from "../models/storyContent.js";
import { notify } from "../services/notifications.js";
import { socialFixture, socialUri } from "./socialFixture.js";

test("likes are grouped per post and read state belongs to the recipient", { skip: !socialUri }, async t => {
  const { app, a, b, c } = await socialFixture(t);
  const story = await Story.create({ userId: a.id, username: "A", image: "photo", caption: "Hi" });
  const like = `/stories/${story.id}/likeStroy`;
  const list = async () => (await a.get("/notifications").expect(200).expect("Cache-Control", "no-store")).body;
  await app.get("/notifications").expect(401);
  await a.patch(like).expect(200);
  assert.equal((await list()).items.length, 0);
  await b.patch(like).expect(200);
  await c.patch(like).expect(200);
  const page = await list();
  assert.equal(page.unreadCount, 1);
  assert.equal(page.items.length, 1);
  const [item] = page.items;
  assert.equal(item.count, 2);
  assert.equal(item.actor._id, c.id);
  assert.equal(item.actor.email, undefined);
  assert.equal(item.storyId, story.id);
  const read = `/notifications/${item.id}/read`;
  await b.post(read).expect(404);
  await b.post("/notifications/read-all").expect(200);
  await a.get("/notifications/unread").expect(200, { unreadCount: 1 });
  await a.post(read).expect(200, { unreadCount: 0 });
  await a.post(read).expect(200, { unreadCount: 0 });
  await c.patch(like).expect(200);
  const remaining = (await list()).items[0];
  assert.equal(remaining.actor._id, b.id);
  assert.equal(remaining.unread, false);
  await c.patch(like).expect(200);
  assert.equal((await list()).unreadCount, 1);
  await c.patch(like).expect(200);
  await b.patch(like).expect(200);
  assert.equal((await list()).items.length, 0);
});

test("a failed notification write rolls the like back", { skip: !socialUri }, async t => {
  const { a, b } = await socialFixture(t);
  const story = await Story.create({ userId: a.id, username: "A", image: "photo", caption: "Hi" });
  t.mock.method(Notification, "updateOne", async () => { throw new Error("Simulated write failure"); });
  await b.patch(`/stories/${story.id}/likeStroy`).expect(500);
  assert.deepEqual((await Story.findById(story.id).lean())?.likes, []);
  assert.equal(await Notification.countDocuments(), 0);
});

test("comments, direct replies and acceptances link to their sources and paginate", { skip: !socialUri }, async t => {
  const { a, b, c } = await socialFixture(t);
  const story = await Story.create({ userId: a.id, username: "A", image: "photo", caption: "Hi" });
  const path = `/comments/${story.id}`;
  const comment = (await b.post(path + "/add", { content: "Hello", recipient: c.id }).expect(201)).body;
  const reply = (await c.post(path + "/reply/" + comment._id, { content: "Hey" }).expect(201)).body;
  const [alert] = (await b.get("/notifications")).body.items;
  assert.equal(alert.kind, "reply");
  assert.equal(alert.commentId, reply._id);
  assert.equal((await c.get("/notifications")).body.items.length, 0);
  await a.post("/friends/requests/" + b.id).expect(200);
  const accept = "/friends/requests/" + a.id + "/accept";
  await b.post(accept).expect(200);
  await b.post(accept).expect(409);
  await Notification.updateMany({ recipient: a.id }, { occurredAt: new Date(0) });
  const first = (await a.get("/notifications?limit=1")).body;
  assert.equal(first.unreadCount, 2);
  assert.equal(first.items[0].kind, "accepted");
  const second = (await a.get("/notifications?limit=1&before=" + encodeURIComponent(first.nextCursor))).body;
  assert.equal(second.nextCursor, null);
  assert.equal(second.items[0].commentId, comment._id);
  await a.post("/notifications/read-all").expect(200, { unreadCount: 0 });
  await mongoose.connection.transaction(session => notify({
    kind: "comment", recipient: a.id, actor: b.id, storyId: story.id, commentId: comment._id,
  }, session));
  await a.del("/stories/" + story.id).send({}).expect(200);
  await a.get("/stories/" + story.id).expect(404);
  const reloaded = (await a.get("/notifications")).body;
  assert.equal(reloaded.items.length, 2);
  assert.equal(reloaded.unreadCount, 0);
  await b.get("/notifications/unread").expect(200, { unreadCount: 1 });
  await a.get("/notifications?limit=0").expect(400);
  await a.get("/notifications?before=bad").expect(400);
  await a.post("/notifications/no/read").expect(400);
});
