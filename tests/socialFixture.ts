import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import mongoose from "mongoose";
import request from "supertest";
import { createApp } from "../createApp.js";
import User from "../models/user.js";
import { createSession, SESSION_COOKIE_NAME } from "../services/session.js";

export const socialUri = process.env.SOCIAL_TEST_URI;
export async function socialFixture(t: TestContext) {
  const url = new URL(socialUri!);
  assert.equal(url.protocol, "mongodb:");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  await mongoose.connect(socialUri!, { dbName: "social_test_" + randomUUID(), serverSelectionTimeoutMS: 5000 });
  t.after(async () => {
    try { await mongoose.connection.dropDatabase(); }
    finally { await mongoose.disconnect(); }
  });
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  const app = request(createApp());
  async function user(username: string) {
    const row = await User.create({ username, email: randomUUID() + "@example.com" });
    const session = await createSession(row._id);
    const headers = { Cookie: SESSION_COOKIE_NAME + "=" + session.sessionToken,
      Origin: "http://localhost:5173", "X-CSRF-Token": session.csrfToken };
    return {
      id: String(row._id),
      get: (path: string) => app.get(path).set(headers),
      post: (path: string, body = {}) => app.post(path).set(headers).send(body),
      patch: (path: string, body = {}) => app.patch(path).set(headers).send(body),
      put: (path: string, body = {}) => app.put(path).set(headers).send(body),
      del: (path: string) => app.delete(path).set(headers),
    };
  }
  return { app, a: await user("A.test"), b: await user("Alice"), c: await user("Carol") };
}
