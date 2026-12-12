import mongoose from "mongoose";

const schema = new mongoose.Schema({
  conversation: { type: String, required: true },
  sender: { type: String, required: true },
  sequence: { type: Number, required: true },
  clientMessageId: { type: String, required: true },
  text: { type: String, required: true },
  createdAt: { type: Date, required: true },
  readAt: { type: Date, default: null },
}, { versionKey: false });
schema.index({ conversation: 1, sequence: 1 }, { unique: true });
schema.index({ conversation: 1, sender: 1, clientMessageId: 1 }, { unique: true });
schema.index({ conversation: 1, readAt: 1, sender: 1, sequence: 1 });
export default mongoose.model("Message", schema);
