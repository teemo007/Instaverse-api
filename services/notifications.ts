import type { ClientSession, Types } from "mongoose";
import Notification from "../models/notification.js";

type Event = { recipient: string; actor: string } & (
  | { kind: "comment" | "reply"; storyId: string; commentId: string }
  | { kind: "accepted" }
);

export async function notify(event: Event, session: ClientSession) {
  const { actor, recipient, kind } = event;
  if (recipient === actor) return;
  const source = event.kind === "accepted" ? actor : event.commentId;
  const fields = { actor, occurredAt: new Date(), unread: true };
  // Re-friending reuses the same row. Replaying a comment preserves its read state.
  await Notification.updateOne({ recipient, kind, source },
    event.kind === "accepted"
      ? { $set: fields }
      : { $setOnInsert: { ...fields, storyId: event.storyId } },
    { session, upsert: true });
}

export async function syncLikes(
  story: { _id: Types.ObjectId; userId: Types.ObjectId; likes: string[] },
  actor: string,
  session: ClientSession,
) {
  const recipient = String(story.userId);
  if (actor === recipient) return;
  const source = String(story._id);
  const key = { recipient, kind: "like", source } as const;
  // The story toggle appends new likes, so the last remaining actor is the newest.
  const likes = story.likes.filter(id => id !== recipient);
  const latest = likes.at(-1);
  if (!latest) {
    await Notification.deleteOne(key, { session });
    return;
  }
  const summary = { actor: latest, count: likes.length };
  if (likes.includes(actor)) {
    await Notification.updateOne(key, { $set: {
      ...summary, storyId: source, unread: true, occurredAt: new Date(),
    } }, { session, upsert: true });
  } else {
    // An unlike must not generate an alert or revive a read notification.
    await Notification.updateOne(key, { $set: summary }, { session });
  }
}
