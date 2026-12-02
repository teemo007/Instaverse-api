import { randomBytes } from "node:crypto";
import type { CookieOptions, RequestHandler } from "express";

import User from "../models/user.js";
import { isValidEmail, normalizeEmail } from "../services/authValidation.js";
import { sendEmail } from "../services/email.js";
import { hashSessionToken } from "../services/session.js";

export const verificationCookieName = () => process.env.NODE_ENV === "production"
  ? "__Host-instaverse_email_verification"
  : "instaverse_email_verification";
const tokenPattern = /^[a-f0-9]{64}$/;
const tokenLifetimeMs = 24 * 60 * 60_000;
const resendIntervalMs = 60_000;

export const verificationCookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/",
});

export const pendingVerification = {
  emailVerifiedAt: { $exists: false },
  emailVerificationBrowserHash: { $type: "string" },
  googleSubject: { $exists: false },
} as const;

export const verificationFields = {
  emailVerificationBrowserHash: 1,
  emailVerificationHash: 1,
  emailVerificationExpiresAt: 1,
  emailVerificationSentAt: 1,
} as const;

export async function sendVerificationLink(email: string): Promise<void> {
  try {
    const link = new URL("/verify-email", process.env.FRONTEND_ORIGIN);
    const local = process.env.NODE_ENV !== "production" &&
      link.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(link.hostname);
    if (link.protocol !== "https:" && !local) throw new Error("Invalid frontend origin.");

    const token = randomBytes(32).toString("hex");
    const emailVerificationHash = hashSessionToken(token);
    const now = new Date();
    const user = await User.findOneAndUpdate(
      {
        email,
        ...pendingVerification,
        $or: [
          { emailVerificationSentAt: { $exists: false } },
          { emailVerificationSentAt: { $lte: new Date(now.getTime() - resendIntervalMs) } },
        ],
      },
      {
        $set: {
          emailVerificationHash,
          emailVerificationExpiresAt: new Date(now.getTime() + tokenLifetimeMs),
          emailVerificationSentAt: now,
        },
      },
      { projection: { _id: 1 } },
    );
    if (!user) return;

    link.hash = new URLSearchParams({ token }).toString();
    try {
      await sendEmail(email, "Verify your Kapsule email", [
        "If you signed up for Kapsule, open this link within 24 hours in the browser you used to register:",
        link.href,
        "To continue on another device, use Forgot password on the sign-in page.",
        "If you did not sign up, you can ignore this email.",
      ].join("\n\n"));
    } catch {
      await User.updateOne({ _id: user._id, emailVerificationHash }, {
        $unset: { emailVerificationSentAt: 1 },
      });
      console.error("Verification email could not be delivered.");
    }
  } catch {
    console.error("Verification email could not be issued.");
  }
}

export const resendVerification: RequestHandler = async (req, res) => {
  res.status(202).json({ message: "If your email is awaiting verification, you will receive a link." });
  const email: unknown = req.body?.email;
  if (isValidEmail(email)) await sendVerificationLink(normalizeEmail(email));
};

export const verifyEmail: RequestHandler = async (req, res, next) => {
  const token: unknown = req.body?.token;
  const cookie = verificationCookieName();
  const browser: unknown = req.cookies?.[cookie];
  const invalid = { message: "This verification link is invalid. Open it in the browser used to sign up." };
  if (typeof token !== "string" || !tokenPattern.test(token) ||
      typeof browser !== "string" || !tokenPattern.test(browser)) {
    return res.status(400).json(invalid);
  }

  try {
    const filter = {
      ...pendingVerification,
      emailVerificationBrowserHash: hashSessionToken(browser),
      emailVerificationHash: hashSessionToken(token),
    };
    const now = new Date();
    const user = await User.findOneAndUpdate(
      { ...filter, emailVerificationExpiresAt: { $gt: now } },
      { $set: { emailVerifiedAt: now }, $unset: verificationFields },
      { projection: { _id: 1 } },
    );
    if (user) {
      res.clearCookie(cookie, verificationCookieOptions());
      return res.status(204).end();
    }
    if (await User.exists({ ...filter, emailVerificationExpiresAt: { $lte: now } })) {
      return res.status(410).json({ message: "This verification link has expired." });
    }
    return res.status(400).json(invalid);
  } catch (error) {
    next(error);
  }
};
