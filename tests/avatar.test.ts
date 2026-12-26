import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, test } from "node:test";

import Comment from "../models/comment.js";
import Story from "../models/storyContent.js";
import {
  createUploadAuthorization,
  deleteImageKitFile,
  resolveAvatarImage,
} from "../services/imagekit.js";
import { socialFixture, socialUri } from "./socialFixture.js";

const userId = "507f1f77bcf86cd799439011";
const fileId = "681c2748432c476416f3e190";
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
const avatarFile = (owner: string, id = fileId) => ({
  fileId: id,
  name: "me.webp",
  filePath: `/instaverse/avatars/${owner}/me.webp`,
  fileType: "image",
  size: 40_000,
  width: 512,
  height: 512,
});

beforeEach(() => {
  process.env.IMAGEKIT_PUBLIC_KEY = "public_test";
  process.env.IMAGEKIT_PRIVATE_KEY = "private_test";
  process.env.IMAGEKIT_URL_ENDPOINT = "https://ik.imagekit.io/test";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env = { ...originalEnv };
});

test("avatar uploads are signed for the avatar folder with a 1 MB limit", () => {
  const auth = createUploadAuthorization(userId, { type: "image/webp", size: 40_000, purpose: "avatar" });
  const payload = jwt.verify(auth.token, "private_test", { algorithms: ["HS256"] });
  if (typeof payload === "string") assert.fail("Expected an object JWT payload");
  assert.equal(payload.folder, `/instaverse/avatars/${userId}`);
  assert.ok(String(payload.checks).includes('"file.size" <= 1048576'));
  assert.match(auth.fields.fileName ?? "", /\.webp$/);
  // Stories keep their own folder when no purpose is given.
  assert.equal(createUploadAuthorization(userId, { type: "image/gif", size: 10 }).fields.folder, `/instaverse/stories/${userId}`);
});

test("avatar upload signing rejects GIFs, files over 1 MB and unknown purposes", () => {
  for (const input of [
    { type: "image/gif", size: 10, purpose: "avatar" },
    { type: "image/avif", size: 10, purpose: "avatar" },
    { type: "image/png", size: 1024 * 1024 + 1, purpose: "avatar" },
    { type: "image/png", size: 10, purpose: "banner" },
  ]) {
    assert.throws(() => createUploadAuthorization(userId, input), { status: 400 });
  }
});

test("an avatar must be a public image in the user's own avatar folder", async () => {
  globalThis.fetch = async () => Response.json(avatarFile(userId));
  assert.deepEqual(await resolveAvatarImage(fileId, userId), {
    avatar: `https://ik.imagekit.io/test/instaverse/avatars/${userId}/me.webp`,
    avatarFileId: fileId,
  });

  for (const changes of [
    { filePath: `/instaverse/stories/${userId}/me.webp` },
    { filePath: "/instaverse/avatars/507f1f77bcf86cd799439012/me.webp" },
  ]) {
    globalThis.fetch = async () => Response.json({ ...avatarFile(userId), ...changes });
    await assert.rejects(resolveAvatarImage(fileId, userId), { status: 403 });
  }
  for (const changes of [{ size: 1024 * 1024 + 1 }, { name: "me.gif" }, { isPrivateFile: true }, { fileType: "non-image" }]) {
    globalThis.fetch = async () => Response.json({ ...avatarFile(userId), ...changes });
    await assert.rejects(resolveAvatarImage(fileId, userId), { status: 400 });
  }
  globalThis.fetch = () => assert.fail("Malformed ids never reach ImageKit");
  for (const id of [undefined, "", "../files", "x".repeat(24)]) {
    await assert.rejects(resolveAvatarImage(id, userId), { status: 400 });
  }
});

test("deleting a replaced file is best effort", async () => {
  globalThis.fetch = async (url, options) => {
    assert.equal(url, `https://api.imagekit.io/v1/files/${fileId}`);
    assert.equal(options?.method, "DELETE");
    assert.equal(new Headers(options?.headers).get("Authorization"), `Basic ${Buffer.from("private_test:").toString("base64")}`);
    return new Response(null, { status: 204 });
  };
  assert.equal(await deleteImageKitFile(fileId), true);
  globalThis.fetch = async () => new Response(null, { status: 404 });
  assert.equal(await deleteImageKitFile(fileId), true);
  globalThis.fetch = async () => { throw new Error("offline"); };
  assert.equal(await deleteImageKitFile(fileId), false);
});

test("setting, replacing and removing an avatar", { skip: !socialUri }, async t => {
  const { app, a, b } = await socialFixture(t);
  const deleted: string[] = [];
  globalThis.fetch = async (url, options) => {
    const match = /files\/([a-f\d]{24})(\/details)?$/.exec(String(url));
    assert.ok(match, `Unexpected request to ${String(url)}`);
    if (options?.method === "DELETE") {
      deleted.push(match[1]!);
      return new Response(null, { status: 204 });
    }
    return Response.json(avatarFile(a.id, match[1]));
  };
  const first = "681c2748432c476416f3e191";
  const second = "681c2748432c476416f3e192";

  await app.put("/user/me/avatar").send({ avatarFileId: first }).expect(401);
  await a.put("/user/me/avatar", { avatarFileId: "nope" }).expect(400);

  const set = await a.put("/user/me/avatar", { avatarFileId: first }).expect(200);
  const avatar = set.body.user.avatar as string;
  assert.equal(avatar, `https://ik.imagekit.io/test/instaverse/avatars/${a.id}/me.webp`);
  assert.equal(set.body.user._id, a.id);
  assert.equal(set.body.user.avatarFileId, undefined);
  assert.equal((await a.get("/user/session").expect(200)).body.user.avatar, avatar);

  // Everyone else sees it on the profile, in search and in friend lists.
  assert.equal((await b.get("/user/" + a.id).expect(200)).body.avatar, avatar);
  assert.equal((await b.get("/user/search?q=A.t").expect(200)).body[0].avatar, avatar);
  await a.post("/friends/requests/" + b.id).expect(200);
  assert.equal((await b.get("/friends/requests").expect(200)).body.incoming[0].avatar, avatar);
  await b.post("/friends/requests/" + a.id + "/accept").expect(200);
  assert.equal((await b.get("/friends").expect(200)).body[0].avatar, avatar);
  assert.equal((await a.get("/friends").expect(200)).body[0].avatar, undefined);

  // Posts and comments read the author's avatar live, including old ones.
  const story = await Story.create({ caption: "hi", username: "A.test", userId: a.id, image: "https://example.test/p.jpg" });
  const comment = await Comment.create({ story_id: story._id, user_id: a.id, content: "first" });
  await Story.updateOne({ _id: story._id }, { $push: { comments: comment._id } });
  const [feed] = (await b.get("/stories").expect(200)).body;
  assert.equal(feed.avatar, avatar);
  assert.equal(feed.comments[0].user_id.avatar, avatar);
  assert.equal(feed.commentCount, 1);
  const page = (await b.get("/v2/stories").expect(200)).body;
  assert.equal(page.items[0].avatar, avatar);
  assert.equal(page.items[0].commentCount, 1);
  assert.equal("comments" in page.items[0], false);
  assert.equal((await b.get(`/comments/${story._id}`).expect(200)).body[0].user_id.avatar, avatar);

  // Replacing the avatar deletes only the file it replaced.
  await a.put("/user/me/avatar", { avatarFileId: second }).expect(200);
  await a.put("/user/me/avatar", { avatarFileId: second }).expect(200);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(deleted, [first]);

  const removed = await a.del("/user/me/avatar").expect(200);
  assert.equal(removed.body.user.avatar, undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(deleted, [first, second]);
  assert.equal((await a.get("/user/session").expect(200)).body.user.avatar, undefined);
  assert.equal((await b.get("/user/" + a.id).expect(200)).body.avatar, undefined);
  assert.equal((await b.get("/stories").expect(200)).body[0].avatar, undefined);

  // A story image cannot be used as an avatar.
  globalThis.fetch = async () => Response.json({ ...avatarFile(a.id, first), filePath: `/instaverse/stories/${a.id}/me.webp` });
  await a.put("/user/me/avatar", { avatarFileId: first }).expect(403);
});
