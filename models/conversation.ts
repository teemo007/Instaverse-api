import mongoose from "mongoose";

const lastMessageSchema = new mongoose.Schema({
  sequence: { type: Number, required: true },
  sender: { type: String, required: true },
  type: { type: String, enum: ["text", "post"], default: "text" },
  text: { type: String, required: true },
  createdAt: { type: Date, required: true },
}, { _id: false });

const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  participants: { type: [String], required: true },
  sequence: { type: Number, required: true, default: 0 },
  lastMessage: { type: lastMessageSchema, default: null },
});
schema.index({ participants: 1, "lastMessage.createdAt": -1 });
export default mongoose.model("Conversation", schema);
