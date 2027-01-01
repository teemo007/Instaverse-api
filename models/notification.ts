import mongoose from "mongoose";

const schema = new mongoose.Schema({
  recipient: { type: String, required: true },
  actor: { type: String, required: true },
  kind: { type: String, enum: ["like", "comment", "reply", "accepted"], required: true },
  source: { type: String, required: true },
  storyId: String,
  count: { type: Number, default: 1 },
  occurredAt: { type: Date, required: true },
  unread: { type: Boolean, default: true },
});

schema.index({ recipient: 1, kind: 1, source: 1 }, { unique: true });
schema.index({ recipient: 1, occurredAt: -1, _id: -1 });
schema.index({ recipient: 1, unread: 1 });

export default mongoose.model("Notification", schema);
