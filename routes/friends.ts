import mongoose from "mongoose";
import { notify } from "../services/notifications.js";
import { Router } from "express";
import type { Request } from "express";
import { asyncRoute } from "../middlewares/asyncRoute.js";
import authentication from "../middlewares/authentication.js";
import { requireCsrf } from "../middlewares/csrf.js";
import { HttpError } from "../middlewares/errorHandler.js";
import Friendship, { pairId } from "../models/friendship.js";
import User from "../models/user.js";

const router = Router();
router.use(authentication, requireCsrf);

const userId = (raw: unknown) =>
  typeof raw === "string" && /^[a-f0-9]{24}$/i.test(raw) ? raw.toLowerCase() : null;

export function peerId(me: string, raw: unknown) {
  const id = userId(raw);
  if (!id || id === me) throw new HttpError(400, "Invalid peer.");
  return id;
}

function participants(req: Request) {
  const me = req.userId!;
  const peer = peerId(me, req.params.peer);
  return { me, peer, _id: pairId(me, peer) };
}

// The shape every user list and profile shares; avatar is left out when unset.
const summary = (user: { _id: unknown; username: string; avatar?: string | null }) =>
  ({ id: String(user._id), username: user.username, ...(user.avatar ? { avatar: user.avatar } : {}) });

export const searchUsers = asyncRoute(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (!q || q.length > 50 || q.includes("\0")) throw new HttpError(400, "Provide a username prefix.");
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rows = await User.find({ _id: { $ne: req.userId }, username: new RegExp("^" + escaped, "i") })
    .select("username avatar").sort({ username: 1, _id: 1 }).limit(20).lean();
  res.json(rows.map(summary));
});

type FriendshipRow = { requester: string; status: string; blockedBy?: string[] };

function relationship(me: string, row: FriendshipRow | null) {
  switch (row?.status) {
    case "pending": return row.requester === me ? "outgoing" : "incoming";
    case "accepted": return "friends";
    // A block by the other person alone reads as "none" so the profile does not reveal it.
    case "blocked": return row.blockedBy?.includes(me) ? "blocked" : "none";
    default: return "none";
  }
}

export const getProfile = asyncRoute(async (req, res) => {
  const me = req.userId!;
  const id = userId(req.params.id);
  if (!id) throw new HttpError(400, "Invalid user.");
  const user = await User.findById(id).select("username avatar").lean();
  if (!user) throw new HttpError(404, "User not found.");
  const row = id === me ? null : await Friendship.findById(pairId(me, id)).lean();
  res.json({ ...summary(user), relationship: id === me ? "self" : relationship(me, row) });
});

const listRelationships = (pending: boolean) => asyncRoute(async (req, res) => {
  const me = req.userId!;
  const rows = await Friendship.find({ status: pending ? "pending" : "accepted",
    $or: [{ requester: me }, { recipient: me }] }).lean();
  const peer = (row: typeof rows[number]) => row.requester === me ? row.recipient : row.requester;
  const users = await User.find({ _id: { $in: rows.map(peer) } }).select("username avatar").lean();
  const profiles = new Map(users.map(u => [String(u._id), summary(u)]));
  const list = (relations: typeof rows) => relations.flatMap(row => profiles.get(peer(row)) ?? []);
  res.json(pending ? {
    incoming: list(rows.filter(row => row.recipient === me)),
    outgoing: list(rows.filter(row => row.requester === me)),
  } : list(rows));
});

router.get("/", listRelationships(false));
router.get("/requests", listRelationships(true));

router.post("/requests/:peer", asyncRoute(async (req, res) => {
  const { me, peer, _id } = participants(req);
  if (!await User.exists({ _id: peer })) throw new HttpError(404, "User not found.");
  const available = { $eq: [{ $ifNull: ["$status", "none"] }, "none"] };
  const row = await Friendship.findOneAndUpdate({ _id }, [{ $set: {
    requester: { $cond: [available, me, "$requester"] },
    recipient: { $cond: [available, peer, "$recipient"] },
    status: { $cond: [available, "pending", "$status"] },
    blockedBy: { $ifNull: ["$blockedBy", []] },
  } }], { upsert: true, returnDocument: "after", updatePipeline: true });
  if (row.status === "blocked") throw new HttpError(403, "Request unavailable.");
  res.json({ status: row.status, requester: row.requester, recipient: row.recipient });
}));

router.post("/requests/:peer/accept", asyncRoute(async (req, res) => {
  const { me, peer, _id } = participants(req);
  await mongoose.connection.transaction(async session => {
    const result = await Friendship.updateOne(
      { _id, status: "pending", recipient: me }, { status: "accepted" }, { session },
    );
    if (!result.matchedCount) throw new HttpError(409, "No incoming request.");
    await notify({ kind: "accepted", actor: me, recipient: peer }, session);
  });
  res.json({ status: "accepted" });
}));

for (const [action, role] of [["decline", "recipient"], ["cancel", "requester"]] as const) {
  router.post("/requests/:peer/" + action, asyncRoute(async (req, res) => {
    const { me, _id } = participants(req);
    const result = await Friendship.deleteOne({ _id, status: "pending", [role]: me });
    if (!result.deletedCount) throw new HttpError(409, "No matching request.");
    res.sendStatus(204);
  }));
}

router.delete("/:peer", asyncRoute(async (req, res) => {
  const { _id } = participants(req);
  await Friendship.deleteOne({ _id, status: "accepted" });
  res.sendStatus(204);
}));

router.post("/blocks/:peer", asyncRoute(async (req, res) => {
  const { me, peer, _id } = participants(req);
  if (!await User.exists({ _id: peer })) throw new HttpError(404, "User not found.");
  await Friendship.updateOne({ _id }, {
    $set: { status: "blocked" }, $setOnInsert: { requester: me, recipient: peer },
    $addToSet: { blockedBy: me },
  }, { upsert: true });
  res.sendStatus(204);
}));

router.delete("/blocks/:peer", asyncRoute(async (req, res) => {
  const { me, _id } = participants(req);
  await Friendship.updateOne({ _id, blockedBy: me }, [
    { $set: { blockedBy: { $setDifference: ["$blockedBy", [me]] } } },
    { $set: { status: { $cond: [{ $eq: [{ $size: "$blockedBy" }, 0] }, "none", "blocked"] } } },
  ], { updatePipeline: true });
  res.sendStatus(204);
}));

export default router;
