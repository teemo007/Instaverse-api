import mongoose from "mongoose";
import Story, { type IStory } from "../models/storyContent.js";
import { syncLikes } from "../services/notifications.js";
import Comment from "../models/comment.js";
import User from "../models/user.js";
import { ImageKitError, resolveStoryImage } from "../services/imagekit.js";
import type { NextFunction, RequestHandler, Response } from "express";

const storyWriteError = (res: Response, next: NextFunction, error: unknown) => {
  if (error instanceof ImageKitError) {
    return res.status(error.status).json({ message: error.message });
  }
  if (error instanceof mongoose.Error.ValidationError) {
    return res.status(400).json({ message: "Provide a caption, username and valid image for the story." });
  }
  return next(error);
};

type StoryDocument = { userId: unknown; toJSON(): Record<string, unknown> };

// Stories keep a copy of the author's name, but the avatar is read live so a
// new avatar shows on old posts too.
const withAuthorAvatars = async (stories: StoryDocument[], { includeComments = true } = {}) => {
  const ids = [...new Set(stories.map(story => String(story.userId)))].filter(id => mongoose.isValidObjectId(id));
  const authors = ids.length
    ? await User.find({ _id: { $in: ids }, avatar: { $exists: true } }).select("avatar").lean()
    : [];
  const avatars = new Map(authors.map(author => [String(author._id), author.avatar]));
  return stories.map(story => {
    const avatar = avatars.get(String(story.userId));
    const { comments, ...fields } = story.toJSON();
    return {
      ...fields,
      ...(includeComments ? { comments } : {}),
      commentCount: Array.isArray(comments) ? comments.length : 0,
      ...(avatar ? { avatar } : {}),
    };
  });
};

const withAuthorAvatar = async (story: StoryDocument) => (await withAuthorAvatars([story]))[0];

const withComments = {
  path: "comments",
  populate: {
    path: "user_id",
    select: "username avatar",
  },
};

const getStories: RequestHandler = async (_req, res, next) => {
  try {
    const stories = await Story.find({})
      .sort({ postDate: -1, _id: -1 })
      .populate(withComments);

    res.status(200).json(await withAuthorAvatars(stories));
  } catch (error: unknown) {
    next(error);
  }
};

const getStoryPage: RequestHandler = async (req, res, next) => {
  const { before, limit = "20", userId } = req.query;
  if (typeof limit !== "string" || !/^[1-9]\d?$/.test(limit) || Number(limit) > 50) {
    return res.status(400).json({ message: "Limit must be an integer from 1 to 50." });
  }
  if (userId !== undefined && (typeof userId !== "string" || !mongoose.isObjectIdOrHexString(userId))) {
    return res.status(400).json({ message: "Invalid author id." });
  }
  const author = userId ? { userId } : {};
  const filter: mongoose.QueryFilter<IStory> = { ...author };
  if (before !== undefined) {
    const [timestamp, id, ...extra] = typeof before === "string" ? before.split("|") : [];
    const postDate = new Date(timestamp ?? "");
    if (!id || extra.length || !mongoose.isObjectIdOrHexString(id) ||
        !Number.isFinite(postDate.getTime()) || postDate.toISOString() !== timestamp) {
      return res.status(400).json({ message: "Invalid story cursor." });
    }
    filter.$or = [{ postDate: { $lt: postDate } }, { postDate, _id: { $lt: id } }];
  }

  try {
    const pageSize = Number(limit);
    const stories = await Story.find(filter)
      .sort({ postDate: -1, _id: -1 })
      .limit(pageSize + 1);
    const page = stories.slice(0, pageSize);
    const last = page.at(-1);
    const nextCursor = stories.length > pageSize && last ? `${last.postDate.toISOString()}|${last._id}` : null;
    const counts = userId ? { total: await Story.countDocuments(author) } : {};
    res.status(200).json({ items: await withAuthorAvatars(page, { includeComments: false }), nextCursor, ...counts });
  } catch (error: unknown) {
    next(error);
  }
};

// Public like the feed, so a shared link opens without signing in.
const getStory: RequestHandler = async (req, res, next) => {
  const { id } = req.params;
  if (!mongoose.isObjectIdOrHexString(id)) {
    return res.status(400).json({ message: "Invalid story id." });
  }

  try {
    const story = await Story.findById(id).populate(withComments);
    if (!story) return res.status(404).json({ message: "Story not found." });
    res.json(await withAuthorAvatar(story));
  } catch (error) {
    next(error);
  }
};

const createStory: RequestHandler = async (req, res, next) => {
  if (!req.userId) return res.status(401).json({ message: "Sign in before sharing a story." });
  try {
    // The author name always comes from the signed-in account, never the request body.
    const author = await User.findById(req.userId).select("username");
    if (!author) return res.status(401).json({ message: "Sign in before sharing a story." });
    const { caption, tags } = req.body;
    const image = await resolveStoryImage(req.body, req.userId);
    const newStory = new Story({
      caption, username: author.username, tags, ...image,
      userId: req.userId,
      postDate: new Date().toISOString(),
    });
    await newStory.save();
    res.status(201).json(await withAuthorAvatar(newStory));
  } catch (error) {
    return storyWriteError(res, next, error);
  }
};

const updateStory: RequestHandler = async (req, res, next) => {
  if (!req.userId) return res.status(401).json({ message: "Sign in before editing a story." });
  const { id: _id } = req.params;

  if (!_id || !mongoose.Types.ObjectId.isValid(_id)) {
    return res.status(404).send("This id doesn't belong to any story");
  }

  try {
    const story = await Story.findById(_id);
    if (!story) return res.status(404).json({ message: "Story not found." });
    if (String(story.userId) !== req.userId) {
      return res.status(403).json({ message: "You can only edit your own stories." });
    }
    const image = await resolveStoryImage(req.body, req.userId, story);
    const changes: Record<string, unknown> = { ...image };
    for (const field of ["caption", "tags"]) {
      if (Object.hasOwn(req.body, field)) changes[field] = req.body[field];
    }
    story.set(changes);
    await story.save();
    res.json(await withAuthorAvatar(story));
  } catch (error) {
    return storyWriteError(res, next, error);
  }
};
const deleteStory: RequestHandler = async (req, res, next) => {
  if (!req.userId) return res.status(401).json({ message: "Sign in before deleting a story." });
  const { id } = req.params;

  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    return res.status(404).send("This id doesnt belong to any story");
  }

  try {
    const story = await Story.findById(id);
    if (!story) return res.status(404).json({ message: "Story not found." });
    if (String(story.userId) !== req.userId) {
      return res.status(403).json({ message: "You can only delete your own stories." });
    }
    const deleted = await mongoose.connection.transaction(async (session) => {
      const { deletedCount } = await Story.deleteOne({ _id: story._id, userId: req.userId }, { session });
      if (!deletedCount) return false;
      await Comment.deleteMany({ story_id: story._id }, { session });
      return true;
    });
    if (!deleted) return res.status(404).json({ message: "Story not found." });
    res.json({ message: "Story deleted successfully" });
  } catch (error) {
    next(error);
  }
};

const likeStory: RequestHandler = async (req, res, next) => {
  const { id } = req.params;
  const { userId } = req;

  if (!userId) return res.json({ message: "Unauthenticated User" });

  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    return res.status(404).send("This id doesn't belong to any story");
  }

  try {
    const story = await mongoose.connection.transaction(async session => {
      const updated = await Story.findByIdAndUpdate(id, [{
        $set: {
          likes: {
            $let: {
              vars: { currentLikes: { $ifNull: ["$likes", []] } },
              in: {
                $cond: [
                  { $in: [userId, "$$currentLikes"] },
                  { $filter: { input: "$$currentLikes", as: "like", cond: { $ne: ["$$like", userId] } } },
                  { $concatArrays: ["$$currentLikes", [userId]] },
                ],
              },
            },
          },
        },
      }], { returnDocument: "after", updatePipeline: true, session });
      if (updated) await syncLikes(updated, userId, session);
      return updated;
    });
    story?.$session(null);
    if (!story) return res.status(404).json({ message: "Story not found." });
    res.json(await withAuthorAvatar(story));
  } catch (error) {
    next(error);
  }
};

export {
  getStories,
  getStoryPage,
  getStory,
  createStory,
  updateStory,
  deleteStory,
  likeStory,
};
