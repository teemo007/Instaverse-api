import { Router } from "express";
import mongoose from "mongoose";
import { asyncRoute } from "../middlewares/asyncRoute.js";
import authentication from "../middlewares/authentication.js";
import { requireCsrf } from "../middlewares/csrf.js";
import { HttpError } from "../middlewares/errorHandler.js";
import Notification from "../models/notification.js";
import User from "../models/user.js";

const router = Router();
router.use(authentication, requireCsrf);

const unread = (recipient: string) => Notification.countDocuments({ recipient, unread: true });

router.get("/unread", asyncRoute(async (req, res) => {
  res.json({ unreadCount: await unread(req.userId!) });
}));

router.get("/", asyncRoute(async (req, res) => {
  const recipient = req.userId!;
  const { before, limit = "20" } = req.query;
  if (typeof limit !== "string" || !/^[1-9]\d?$/.test(limit) || Number(limit) > 50) {
    throw new HttpError(400, "Invalid notification limit.");
  }
  const filter: mongoose.QueryFilter<mongoose.InferSchemaType<typeof Notification.schema>> = { recipient };
  if (before !== undefined) {
    const [time, id, ...rest] = typeof before === "string" ? before.split("|") : [];
    const occurredAt = new Date(time ?? "");
    if (!id || rest.length || !mongoose.isObjectIdOrHexString(id) ||
        !Number.isFinite(occurredAt.getTime()) || occurredAt.toISOString() !== time) {
      throw new HttpError(400, "Invalid notification cursor.");
    }
    filter.$or = [{ occurredAt: { $lt: occurredAt } }, { occurredAt, _id: { $lt: id } }];
  }
  const rows = await Notification.find(filter).sort({ occurredAt: -1, _id: -1 })
    .limit(Number(limit) + 1).lean();
  const page = rows.slice(0, Number(limit));
  const last = page.at(-1);
  const users = await User.find({ _id: { $in: page.map(row => row.actor) } })
    .select("username avatar").lean();
  const actors = new Map(users.map(user => [String(user._id), user]));
  const items = page.map(row => ({
    id: row._id, kind: row.kind, actor: actors.get(row.actor) ?? null,
    storyId: row.storyId, count: row.count, occurredAt: row.occurredAt, unread: row.unread,
    commentId: row.kind === "comment" || row.kind === "reply" ? row.source : undefined,
  }));
  res.json({
    items, unreadCount: await unread(recipient),
    nextCursor: last && rows.length > page.length ? `${last.occurredAt.toISOString()}|${last._id}` : null,
  });
}));

router.post("/read-all", asyncRoute(async (req, res) => {
  const recipient = req.userId!;
  await Notification.updateMany({ recipient, unread: true }, { $set: { unread: false } });
  res.json({ unreadCount: await unread(recipient) });
}));

router.post("/:id/read", asyncRoute(async (req, res) => {
  const recipient = req.userId!;
  const { id } = req.params;
  if (!mongoose.isObjectIdOrHexString(id)) throw new HttpError(400, "Invalid notification.");
  const result = await Notification.updateOne({ _id: id, recipient }, { $set: { unread: false } });
  if (!result.matchedCount) throw new HttpError(404, "Notification not found.");
  res.json({ unreadCount: await unread(recipient) });
}));

export default router;
