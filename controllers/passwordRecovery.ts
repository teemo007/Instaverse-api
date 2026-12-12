import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { RequestHandler } from "express";
import type { Types } from "mongoose";

import Session from "../models/session.js";
import User from "../models/user.js";
import { isValidEmail, normalizeEmail, validatePassword } from "../services/authValidation.js";
import { sendEmail } from "../services/email.js";
import { verificationFields } from "./emailVerification.js";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const ttlMs = 30 * 60 * 1000;
const invalidLink = { message: "This password reset link is invalid or has expired." };

export const forgotPassword: RequestHandler = async (req, res) => {
  // Respond before any account-specific work, including the email provider call.
  res.status(202).json({ message: "If an account exists, you will receive a reset link." });
  if (!isValidEmail(req.body?.email)) return;
  const email = normalizeEmail(req.body.email);

  try {
    const link = new URL("/reset-password", process.env.FRONTEND_ORIGIN);
    if (link.protocol !== "https:" &&
        !(process.env.NODE_ENV !== "production" && link.protocol === "http:" && link.hostname === "localhost")) {
      throw new Error("Invalid frontend origin");
    }
    const token = randomBytes(32).toString("hex");
    const user = await User.findOneAndUpdate(
      { email, password: { $type: "string" } },
      { $set: { passwordResetHash: digest(token), passwordResetExpiresAt: new Date(Date.now() + ttlMs) } },
      { projection: { email: 1 } },
    );
    if (!user) return;
    link.hash = new URLSearchParams({ token }).toString();
    await sendEmail(user.email, "Reset your Kapsule password",
      `Open this link within 30 minutes to choose a new password:\n\n${link.href}\n\nIf you did not request this, you can ignore this email.`);
  } catch {
    console.error("Password reset email could not be issued.");
  }
};

export const resetPassword: RequestHandler = async (req, res, next) => {
  const token: unknown = req.body?.token;
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    return res.status(400).json(invalidLink);
  }
  let password: string;
  try {
    password = validatePassword(req.body?.password);
  } catch {
    return res.status(400).json({ message: "Password must contain between 12 and 128 characters." });
  }
  try {
    const passwordResetHash = digest(token);
    const eligible = () => ({ passwordResetHash, passwordResetExpiresAt: { $gt: new Date() } });
    if (!await User.exists(eligible())) return res.status(400).json(invalidLink);
    const hash = await bcrypt.hash(password, 12);
    const changed = await User.db.transaction(async (session) => {
      const user = await User.findOneAndUpdate<{ _id: Types.ObjectId }>(eligible(), {
        $set: { password: hash },
        $min: { emailVerifiedAt: new Date() },
        $unset: { ...verificationFields, passwordResetHash: 1, passwordResetExpiresAt: 1 },
      }, { session, projection: { _id: 1 } });
      if (!user) return false;
      await Session.deleteMany({ userId: user._id }, { session });
      return true;
    });
    if (!changed) return res.status(400).json(invalidLink);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
};
