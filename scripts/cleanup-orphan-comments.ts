import "dotenv/config";
import { fileURLToPath } from "node:url";
import mongoose, { type Types } from "mongoose";

import Comment from "../models/comment.js";
import Story from "../models/storyContent.js";

const batchSize = 500;

export async function cleanupOrphanComments(apply = false) {
  const orphans = Comment.aggregate<{ _id: Types.ObjectId }>([
    { $project: { story_id: 1 } },
    { $lookup: { from: Story.collection.name, localField: "story_id", foreignField: "_id", as: "story" } },
    { $match: { "story.0": { $exists: false } } },
    { $project: { _id: 1 } },
  ]).cursor({ batchSize });
  const batch: Types.ObjectId[] = [];
  let found = 0;
  let deleted = 0;

  const deleteBatch = async () => {
    const result = await Comment.deleteMany({ _id: { $in: batch } });
    deleted += result.deletedCount;
    batch.length = 0;
  };

  try {
    for await (const { _id } of orphans) {
      found++;
      if (!apply) continue;
      batch.push(_id);
      if (batch.length === batchSize) await deleteBatch();
    }
    if (batch.length) await deleteBatch();
    return { found, deleted };
  } finally {
    await orphans.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
    console.error("Usage: npm run cleanup:orphan-comments -- [--apply]");
    process.exitCode = 1;
    return;
  }
  if (!process.env.MONGO_URI) {
    console.error("Missing MONGO_URI");
    process.exitCode = 1;
    return;
  }

  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    const apply = args[0] === "--apply";
    const result = await cleanupOrphanComments(apply);
    console.log(JSON.stringify({ dryRun: !apply, ...result }));
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main().catch(() => {
    console.error("Orphan comment cleanup failed. Check database connectivity and permissions.");
    process.exitCode = 1;
  });
}
