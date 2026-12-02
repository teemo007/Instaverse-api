import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { LoginTicket, OAuth2Client } from "google-auth-library";
import mongoose from "mongoose";
import request from "supertest";

import { createApp } from "../createApp.js";
import Session from "../models/session.js";
import User from "../models/user.js";
import { createSession, hashSessionToken } from "../services/session.js";

test("verifies a link only with its registration browser and consumes it once", async (t) => {
  const token = "ab".repeat(32);
  const browser = "cd".repeat(32);
  let consumed = false;
  const update = t.mock.method(User, "findOneAndUpdate", async (
    filter: { emailVerificationHash: string; emailVerificationBrowserHash: string },
    changes: { $set: { emailVerifiedAt: Date }; $unset: { emailVerificationHash: number } },
  ) => {
    assert.equal(filter.emailVerificationHash, hashSessionToken(token));
    assert.equal(filter.emailVerificationBrowserHash, hashSessionToken(browser));
    assert.ok(changes.$set.emailVerifiedAt instanceof Date);
    assert.equal(changes.$unset.emailVerificationHash, 1);
    if (consumed) return null;
    consumed = true;
    return { _id: "user" };
  });
  t.mock.method(User, "exists", async () => null);
  const app = createApp();
  const verify = () => request(app).post("/user/verify-email").send({ token });

  await verify().expect(400);
  assert.equal(update.mock.callCount(), 0);
  const confirm = () => verify().set("Cookie", `instaverse_email_verification=${browser}`);
  const replies = await Promise.all([confirm(), confirm()]);
  assert.deepEqual(replies.map(({ status }) => status).sort(), [204, 400]);
  assert.ok(replies.every(({ headers }) => !String(headers["set-cookie"]).includes("instaverse_session=")));
});

test("expired links are distinguished from invalid links", async (t) => {
  t.mock.method(User, "findOneAndUpdate", async () => null);
  t.mock.method(User, "exists", async (filter: { emailVerificationExpiresAt: { $lte: Date } }) => {
    assert.ok(filter.emailVerificationExpiresAt.$lte instanceof Date);
    return { _id: "user" };
  });
  await request(createApp()).post("/user/verify-email")
    .set("Cookie", `instaverse_email_verification=${"ab".repeat(32)}`)
    .send({ token: "cd".repeat(32) }).expect(410);
});

test("resend returns a neutral response and limits repeated requests", async () => {
  const app = createApp();
  const resend = () => request(app).post("/user/resend-verification");
  await resend().type("text").send("email").expect(415);
  for (let i = 0; i < 5; i++) {
    await resend().send({}).expect(202, {
      message: "If your email is awaiting verification, you will receive a link.",
    });
  }
  await resend().send({}).expect(429);
});

const uri = process.env.PASSWORD_RESET_TEST_URI;
test("MongoDB backs registration, token rotation and Google claiming", { skip: !uri, timeout: 15_000 }, async (t) => {
  assert.ok(uri && /^mongodb:\/\/(localhost|127\.0\.0\.1):\d+\//.test(uri));
  await mongoose.connect(uri, { dbName: "verify_test_" + randomUUID().replaceAll("-", "") });
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  t.mock.method(OAuth2Client.prototype, "getAccessToken", async () => ({ token: "test-access" }));
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => new LoginTicket("envelope", {
    iss: "https://accounts.google.com", sub: "subject", aud: "test-id",
    iat: 1, exp: 4_000_000_000, email: "another@gmail.com", email_verified: true,
  }));
  for (const [name, value] of Object.entries({
    FRONTEND_ORIGIN: "https://frontend.example",
    GOOGLE_CLIENT_ID: "test-id",
    GMAIL_CLIENT_ID: "test-id",
    GMAIL_CLIENT_SECRET: "test-secret",
    GMAIL_REFRESH_TOKEN: "test-refresh",
    GMAIL_USER: "sender@example.test",
  })) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  const tokens: string[] = [];
  const delivery = new EventEmitter();
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const message = Buffer.from(JSON.parse(String(init.body)).raw, "base64url").toString();
    const body = Buffer.from(message.split("\r\n\r\n")[1]!, "base64").toString();
    const token = /\/verify-email#token=([a-f0-9]{64})/.exec(body)?.[1];
    assert.ok(token);
    tokens.push(token);
    delivery.emit("email");
    return new globalThis.Response();
  });
  const app = createApp();
  const browser = request.agent(app);
  const password = "sample password for test";
  const email = "member@example.test";
  const register = (client: typeof browser, address: string) => client.post("/user/signup")
    .send({ email: address, username: "member", password, confirmPassword: password })
    .expect(201, { verificationRequired: true });
  const signin = (address: string) => request(app).post("/user/signin").send({ email: address, password });
  const confirm = (token: string) => browser.post("/user/verify-email").send({ token });
  const firstDelivery = once(delivery, "email", { signal: t.signal });
  await register(browser, email);
  await firstDelivery;
  await signin(email).expect(403);
  assert.equal(await Session.countDocuments(), 0);
  const first = tokens[0]!;
  assert.ok(first);
  await User.updateOne({ email }, { emailVerificationExpiresAt: new Date(0), emailVerificationSentAt: new Date(0) });
  await confirm(first).expect(410);
  const resendDelivery = once(delivery, "email", { signal: t.signal });
  const resend = () => request(app).post("/user/resend-verification")
    .set("X-Forwarded-For", "192.0.2.10").send({ email }).expect(202);
  await resend();
  await resendDelivery;
  await resend();
  await confirm(first).expect(400);
  const second = tokens[1]!;
  assert.ok(second);
  assert.equal(tokens.length, 2);
  await request(app).post("/user/verify-email").send({ token: second }).expect(400);
  const replies = await Promise.all([confirm(second), confirm(second)]);
  assert.deepEqual(replies.map(({ status }) => status).sort(), [204, 400]);
  await signin(email).expect(200);

  const another = request.agent(app);
  const anotherDelivery = once(delivery, "email", { signal: t.signal });
  await register(another, "another@gmail.com");
  await anotherDelivery;
  const pending = await User.findOne({ email: "another@gmail.com" });
  assert.ok(pending);
  const previous = await createSession(pending._id);
  await request(app).post("/user/google").send({ credential: "test" }).expect(200);
  await signin("another@gmail.com").expect(401);
  assert.equal(await Session.countDocuments({ tokenHash: hashSessionToken(previous.sessionToken) }), 0);
  const claimed = await User.findById(pending._id).select("+password +emailVerificationHash");
  assert.ok(claimed?.emailVerifiedAt instanceof Date);
  assert.equal(claimed?.emailVerificationHash, undefined);
  assert.equal(claimed?.password, undefined);
});
