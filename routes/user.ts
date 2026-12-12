import { Router } from "express";
import authentication from "../middlewares/authentication.js";
import { requireCsrf } from "../middlewares/csrf.js";
import {
  authRateLimit,
  searchRateLimit,
  passwordRateLimit,
  recoveryRateLimit,
  resendVerificationRateLimit,
  verifyEmailRateLimit,
} from "../middlewares/rateLimits.js";
import { requireJson } from "../middlewares/requireJson.js";
import { forgotPassword, resetPassword } from "../controllers/passwordRecovery.js";
import { resendVerification, verifyEmail } from "../controllers/emailVerification.js";
import {
  getSession,
  googleLink,
  googleSignin,
  signin,
  signout,
  signup,
} from "../controllers/users.js";

import { searchUsers } from "./friends.js";

const router = Router();
router.get("/search", authentication, searchRateLimit, searchUsers);

router.post("/password/forgot", requireJson, recoveryRateLimit, forgotPassword);
router.post("/password/reset", requireJson, recoveryRateLimit, resetPassword);

router.post("/signin", requireJson, passwordRateLimit, signin);
router.post("/signup", requireJson, authRateLimit, signup);
router.post("/resend-verification", requireJson, resendVerificationRateLimit, resendVerification);
router.post("/verify-email", requireJson, verifyEmailRateLimit, verifyEmail);
router.post("/google", requireJson, authRateLimit, googleSignin);
router.post("/google/link", requireJson, passwordRateLimit, googleLink);
router.get("/session", getSession);
router.post("/signout", authentication, requireCsrf, requireJson, signout);

export default router;
