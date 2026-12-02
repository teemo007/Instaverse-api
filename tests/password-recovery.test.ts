import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import bcrypt from "bcryptjs";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import { OAuth2Client } from "google-auth-library";
import request from "supertest";

import { createApp } from "../createApp.js";
import { forgotPassword, resetPassword } from "../controllers/passwordRecovery.js";
import Session from "../models/session.js";
import User from "../models/user.js";
import { createSession, resolveSession } from "../services/session.js";

test("recovery endpoints validate JSON, use neutral acknowledgments and limit requests", async () => {
  const app = createApp();
  await request(app).post("/user/password/reset").send({ token: "invalid" }).expect(400);
  await request(app).post("/user/password/forgot").type("text").send("email").expect(415);
  for (let i = 0; i < 4; i++) {
    await request(app).post("/user/password/forgot").send({}).expect(202);
  }
  await request(app).post("/user/password/forgot").send({}).expect(429);
});

async function invoke(handler: typeof forgotPassword, body: object) {
  const reply = {
    code: 200, body: undefined as unknown,
    status(code: number) { this.code = code; return this; },
    json(value: unknown) { this.body = value; return this; },
    end() { return this; },
  };
  await handler({ body } as Request, reply as unknown as Response, (error) => { throw error; });
  return { code: reply.code, body: reply.body };
}

const uri = process.env.PASSWORD_RESET_TEST_URI;
test("reset token lifecycle, concurrent consumption and session revocation", { skip: !uri }, async (t) => {
  assert.ok(uri && /^mongodb:\/\/(localhost|127\.0\.0\.1):\d+\//.test(uri));
  await mongoose.connect(uri, { dbName: "recovery_test_" + randomUUID().replaceAll("-", "") });
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  process.env.FRONTEND_ORIGIN = "https://frontend.example";
  process.env.GMAIL_CLIENT_ID = "test";
  process.env.GMAIL_CLIENT_SECRET = "test";
  process.env.GMAIL_REFRESH_TOKEN = "test";
  process.env.GMAIL_USER = "sender@example.test";
  t.mock.method(OAuth2Client.prototype, "getAccessToken", async () => ({ token: "test-access" }));
  const tokens: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-access");
    const message = Buffer.from(JSON.parse(String(init.body)).raw, "base64url").toString();
    const [headers = "", encodedBody] = message.split("\r\n\r\n");
    assert.ok(headers.split("\r\n").includes("To: member@example.test"));
    assert.ok(headers.split("\r\n").includes("From: Kapsule <sender@example.test>"));
    const body = Buffer.from(encodedBody!, "base64").toString();
    const token = /https:\/\/frontend\.example\/reset-password#token=([a-f0-9]{64})/.exec(body)?.[1];
    assert.ok(token);
    tokens.push(token);
    return new globalThis.Response();
  });
  const user = await User.create({ username: "Member", email: "member@example.test", password: "old hash" });
  const other = await User.create({ username: "Other", email: "other@example.test" });
  const sessions = await Promise.all([createSession(user._id), createSession(user._id), createSession(other._id)]);
  const issue = () => invoke(forgotPassword, { email: " Member@Example.test " });
  const result = await issue();
  assert.equal(result.code, 202);
  for (const email of ["unknown@example.test", other.email]) {
    assert.deepEqual(await invoke(forgotPassword, { email }), result);
  }
  assert.equal(tokens.length, 1);
  const stored = await User.findById(user._id).select("+passwordResetHash +passwordResetExpiresAt");
  assert.equal(stored?.passwordResetHash, createHash("sha256").update(tokens[0]!).digest("hex"));
  const remaining = stored!.passwordResetExpiresAt!.getTime() - Date.now();
  assert.ok(remaining > 29 * 60_000 && remaining <= 30 * 60_000);
  const password = "new password for testing";
  const reset = (token: string) => invoke(resetPassword, { token, password });
  await issue();
  assert.equal((await reset(tokens[0]!)).code, 400);
  await User.updateOne({ _id: user._id }, { passwordResetExpiresAt: new Date(0) });
  assert.equal((await reset(tokens[1]!)).code, 400);
  await issue();
  const current = tokens[2]!;
  assert.equal((await invoke(resetPassword, { token: current, password: "short" })).code, 400);
  const failing = t.mock.method(Session, "deleteMany", () => { throw new Error("session failure"); });
  await assert.rejects(reset(current), /session failure/);
  failing.mock.restore();
  assert.ok(await resolveSession(sessions[0].sessionToken));
  const replies = await Promise.all([reset(current), reset(current)]);
  assert.deepEqual(replies.map((reply) => reply.code).sort(), [204, 400]);
  assert.equal((await reset(current)).code, 400);
  const updated = await User.findById(user._id).select("+password +passwordResetHash");
  assert.ok(await bcrypt.compare(password, updated!.password!));
  assert.ok(updated?.emailVerifiedAt instanceof Date);
  assert.equal(updated?.passwordResetHash, undefined);
  assert.equal(await resolveSession(sessions[0].sessionToken), null);
  assert.equal(await resolveSession(sessions[1].sessionToken), null);
  assert.ok(await resolveSession(sessions[2].sessionToken));
});
