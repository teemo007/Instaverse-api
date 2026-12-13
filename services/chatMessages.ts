import type { ClientSession } from "mongoose";
import { HttpError } from "../middlewares/errorHandler.js";
import Story from "../models/storyContent.js";
import User from "../models/user.js";

export const SHARE_LABEL = "Shared a post";

type Content = { type: "text"; text: string } | { type: "post"; storyId: string };

export function messageContent(body: Record<string, unknown>): Content {
  const { type = "text", text, storyId } = body;
  if (type === "post" && typeof storyId === "string" && /^[a-f0-9]{24}$/i.test(storyId) && text === undefined) {
    return { type, storyId: storyId.toLowerCase() };
  }
  if (type === "text" && storyId === undefined && typeof text === "string" &&
      text.trim() && !/\p{Surrogate}/u.test(text) && Array.from(text).length <= 2000) {
    return { type, text };
  }
  throw new HttpError(400, "Provide message text or a post ID.");
}

// Posts currently have the same public visibility as the feed. Resolve only
// the fields used by cards, once per page, inside the conversation snapshot.
export async function presentMessages<T extends { type?: string; storyId?: string | null }>(
  rows: T[], session: ClientSession,
) {
  const ids = new Set(rows.flatMap(row => row.type === "post" && row.storyId ? [row.storyId] : []));
  if (!ids.size) return rows.map(row => ({ ...row, type: "text" as const }));

  const posts = await Story.find({ _id: { $in: [...ids] } })
    .select("username userId image imageFileId caption").session(session).lean();
  const authors = await User.find({ _id: { $in: posts.map(post => post.userId) } })
    .select("avatar").session(session).lean();
  const avatars = new Map(authors.map(author => [String(author._id), author.avatar]));
  const cards = new Map(posts.map(post => {
    const chars = Array.from(post.caption);
    const caption = chars.length > 120 ? chars.slice(0, 119).join("") + "…" : post.caption;
    return [String(post._id), {
      username: post.username, avatar: avatars.get(String(post.userId)),
      image: post.image, imageFileId: post.imageFileId, caption,
    }];
  }));
  return rows.map(row => {
    if (row.type !== "post") return { ...row, type: "text" as const };
    const post = cards.get(row.storyId ?? "") ?? null;
    return { ...row, post, text: post ? SHARE_LABEL : "Post unavailable" };
  });
}
