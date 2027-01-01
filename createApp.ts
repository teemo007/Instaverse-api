import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";

import corsOptions from "./config/corsOptions.js";
import { errorHandler, notFound } from "./middlewares/errorHandler.js";
import commentRoutes from "./routes/comments.js";
import imageRoutes from "./routes/images.js";
import storyRoutes, { storyRoutesV2 } from "./routes/stories.js";
import conversationRoutes from "./routes/conversations.js";
import notificationRoutes from "./routes/notifications.js";
import friendRoutes from "./routes/friends.js";
import userRoutes from "./routes/user.js";

type Environment = Record<string, string | undefined>;

export const JSON_BODY_LIMIT = "100kb";

export const validateProductionEnvironment = (environment: Environment): void => {
  if (environment.NODE_ENV !== "production") {
    return;
  }

  const required = ["FRONTEND_ORIGIN", "GOOGLE_CLIENT_ID"] as const;
  const missing = required.filter((name) => !environment[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing production environment variables: ${missing.join(", ")}`);
  }
};

export const createApp = () => {
  const app = express();

  app.set("trust proxy", 1);
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(cookieParser());
  // Images upload straight to ImageKit, so API bodies are small JSON documents.
  app.use(["/conversations", "/notifications"], (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  // Reject compressed requests before decompression.
  app.use(express.json({ limit: JSON_BODY_LIMIT, inflate: false }));

  app.use("/stories", storyRoutes);
  app.use("/v2/stories", storyRoutesV2);
  app.use("/conversations", conversationRoutes);
  app.use("/notifications", notificationRoutes);
  app.use("/friends", friendRoutes);
  app.use("/user", userRoutes);
  app.use("/comments", commentRoutes);
  app.use("/images", imageRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
};
