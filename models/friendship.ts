import mongoose from "mongoose";

export function pairId(first: string, second: string): string {
  return [first, second].sort().join(":");
}

const schema = new mongoose.Schema({
  // A canonical primary key gives both directions the same unique index entry.
  _id: { type: String, required: true },
  requester: { type: String, required: true },
  recipient: { type: String, required: true },
  status: { type: String, enum: ["none", "pending", "accepted", "blocked"], required: true },
  blockedBy: { type: [String], default: [] },
});
schema.index({ requester: 1, status: 1 });
schema.index({ recipient: 1, status: 1 });

export default mongoose.model("Friendship", schema);
