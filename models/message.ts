import mongoose from "mongoose";

const schema = new mongoose.Schema({
  conversation: { type: String, required: true },
  sender: { type: String, required: true },
  sequence: { type: Number, required: true },
  clientMessageId: { type: String, required: true },
  type: { type: String, enum: ["text", "post"], default: "text" },
  text: { type: String, required(this: { type: string }) { return this.type === "text"; } },
  storyId: { type: String, required(this: { type: string }) { return this.type === "post"; } },
  createdAt: { type: Date, required: true },
  readAt: { type: Date, default: null },
}, { versionKey: false });
schema.index({ conversation: 1, sequence: 1 }, { unique: true });
schema.index({ conversation: 1, sender: 1, clientMessageId: 1 }, { unique: true });
schema.index({ conversation: 1, readAt: 1, sender: 1, sequence: 1 });
export default mongoose.model("Message", schema);
