import { Router } from "express";
import mongoose, { type ClientSession } from "mongoose";
import { asyncRoute } from "../middlewares/asyncRoute.js";
import authentication from "../middlewares/authentication.js";
import { requireCsrf } from "../middlewares/csrf.js";
import { requireJson } from "../middlewares/requireJson.js";
import { HttpError } from "../middlewares/errorHandler.js";
import { accountRateLimit } from "../middlewares/rateLimits.js";
import Conversation from "../models/conversation.js";
import Friendship, { pairId } from "../models/friendship.js";
import Message from "../models/message.js";
import { peerId } from "./friends.js";

const router = Router();
router.use(authentication, requireCsrf);
const sendRateLimit = accountRateLimit();

const unavailable = () => new HttpError(404, "Conversation unavailable.");
const transaction = <T>(work: (session: ClientSession) => Promise<T>) =>
  mongoose.connection.transaction(work, { readConcern: { level: "snapshot" } });

function allowedPair(id: string, me: string) {
  return { _id: id, status: "accepted" as const, $or: [{ requester: me }, { recipient: me }] };
}

async function lockFriendship(id: string, me: string, session: ClientSession) {
  // A real write makes a concurrent block or unfriend conflict with this transaction.
  const result = await Friendship.updateOne(allowedPair(id, me), { $inc: { __v: 1 } }, { session });
  if (!result.matchedCount) throw unavailable();
}

router.post("/", requireJson, asyncRoute(async (req, res) => {
  const me = req.userId!;
  const peer = peerId(me, req.body?.peerId);
  const id = pairId(me, peer);
  await transaction(async session => {
    await lockFriendship(id, me, session);
    await Conversation.updateOne({ _id: id }, { $setOnInsert: { participants: [me, peer].sort() } },
      { upsert: true, session });
  });
  res.json({ id });
}));

router.get("/", asyncRoute(async (req, res) => {
  const me = req.userId!;
  const inbox = await transaction(async session => {
    const friends = await Friendship.find({ status: "accepted",
      $or: [{ requester: me }, { recipient: me }] }).distinct("_id").session(session);
    const rows = await Conversation.find({ _id: { $in: friends }, participants: me })
      .sort({ "lastMessage.createdAt": -1, _id: 1 }).session(session).lean();
    const counts = await Message.aggregate<{ _id: string; count: number }>([
      { $match: { conversation: { $in: rows.map(row => row._id) }, sender: { $ne: me }, readAt: null } },
      { $group: { _id: "$conversation", count: { $sum: 1 } } },
    ]).session(session);
    const unread = new Map(counts.map(row => [row._id, row.count]));
    return rows.map(row => ({ id: row._id, peerId: row.participants.find(id => id !== me),
      lastMessage: row.lastMessage, unreadCount: unread.get(row._id) ?? 0 }));
  });
  res.json(inbox);
}));

async function getConversation(id: string, me: string, session: ClientSession) {
  if (!await Friendship.exists(allowedPair(id, me)).session(session)) throw unavailable();
  const row = await Conversation.findOne({ _id: id, participants: me }).session(session).lean();
  if (!row) throw unavailable();
  return row;
}

router.post("/:id/messages", requireJson, sendRateLimit, asyncRoute(async (req, res) => {
  const id = req.params.id!;
  const me = req.userId!;
  const { text, clientMessageId } = req.body ?? {};
  if (typeof text !== "string" || !text.trim() || /\p{Surrogate}/u.test(text) || Array.from(text).length > 2000 ||
      typeof clientMessageId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(clientMessageId)) {
    throw new HttpError(400, "Provide message text and a client message ID.");
  }
  const message = await transaction(async session => {
    await lockFriendship(id, me, session);
    const row = await Conversation.findOne({ _id: id, participants: me }).session(session);
    if (!row) throw unavailable();
    const key = { conversation: id, sender: me, clientMessageId };
    const existing = await Message.findOne(key).session(session).lean();
    if (existing) {
      if (existing.text !== text) throw new HttpError(409, "Message ID already used.");
      return existing;
    }
    const summary = { sender: me, text, createdAt: new Date(), sequence: row.sequence + 1 };
    const message = new Message({ ...key, ...summary });
    await message.save({ session });
    row.sequence = summary.sequence;
    row.lastMessage = summary;
    await row.save({ session });
    return message.toObject();
  });
  res.json(message);
}));

function cursor(value: unknown) {
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new HttpError(400, "Invalid message cursor.");
  }
  return Number(value);
}

router.get("/:id/messages", asyncRoute(async (req, res) => {
  const { after, before } = req.query;
  if (after !== undefined && before !== undefined) throw new HttpError(400, "Choose one cursor.");
  const id = req.params.id!;
  const sequence = after !== undefined ? { $gt: cursor(after) } : before !== undefined ? { $lt: cursor(before) } : undefined;
  const rows = await transaction(async session => {
    await getConversation(id, req.userId!, session);
    return Message.find({ conversation: id, ...(sequence && { sequence }) })
      .sort({ sequence: after !== undefined ? 1 : -1 }).limit(30).session(session).lean();
  });
  res.json(after !== undefined ? rows : rows.reverse());
}));

router.post("/:id/read", requireJson, asyncRoute(async (req, res) => {
  const id = req.params.id!;
  const me = req.userId!;
  const sequence: unknown = req.body?.sequence;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) {
    throw new HttpError(400, "Invalid read position.");
  }
  await transaction(async session => {
    await lockFriendship(id, me, session);
    const row = await Conversation.findOne({ _id: id, participants: me }).session(session);
    if (!row) throw unavailable();
    if (sequence > row.sequence) throw new HttpError(400, "Unknown read position.");
    await Message.updateMany({ conversation: id, sender: { $ne: me }, readAt: null, sequence: { $lte: sequence } },
      { $set: { readAt: new Date() } }, { session });
  });
  res.sendStatus(204);
}));

export default router;
