import { rateLimit } from "express-rate-limit";

const sharedOptions = {
  windowMs: 15 * 60 * 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: "Too many authentication attempts. Please try again later.",
    code: "RATE_LIMITED",
  },
} as const;

export const authRateLimit = rateLimit({
  ...sharedOptions,
  limit: 20,
});

export const recoveryRateLimit = rateLimit({
  ...sharedOptions,
  limit: 5,
});

export const resendVerificationRateLimit = rateLimit({ ...sharedOptions, limit: 5 });
export const verifyEmailRateLimit = rateLimit({ ...sharedOptions, limit: 20 });

export const passwordRateLimit = rateLimit({
  ...sharedOptions,
  limit: 5,
});

export const accountRateLimit = (limit = 30) => rateLimit({
  windowMs: 60_000,
  limit,
  keyGenerator: req => req.userId!,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests.", code: "RATE_LIMITED" },
});

export const searchRateLimit = accountRateLimit();
export const profileRateLimit = accountRateLimit(60);
export const avatarRateLimit = accountRateLimit(10);
