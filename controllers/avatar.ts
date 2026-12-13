import { asyncRoute } from "../middlewares/asyncRoute.js";
import { HttpError } from "../middlewares/errorHandler.js";
import User from "../models/user.js";
import { toPublicUser } from "../services/authValidation.js";
import { deleteImageKitFile, ImageKitError, resolveAvatarImage } from "../services/imagekit.js";

// Swaps the stored avatar and returns the file it replaced, so each request
// deletes only the file that it itself took out of use.
const replaceAvatar = async (userId: string, next: { avatar: string; avatarFileId: string } | null) => {
  const update = next ? { $set: next } : { $unset: { avatar: 1, avatarFileId: 1 } };
  const previous = await User.findByIdAndUpdate(userId, update, { returnDocument: "before" })
    .select("+avatarFileId");
  if (!previous) throw new HttpError(401, "Sign in required.");
  if (previous.avatarFileId && previous.avatarFileId !== next?.avatarFileId) {
    void deleteImageKitFile(previous.avatarFileId);
  }
  return toPublicUser({ _id: previous._id, username: previous.username, email: previous.email, avatar: next?.avatar });
};

export const setAvatar = asyncRoute(async (req, res) => {
  let avatar;
  try {
    avatar = await resolveAvatarImage(req.body?.avatarFileId, req.userId!);
  } catch (error) {
    if (error instanceof ImageKitError) throw new HttpError(error.status, error.message);
    throw error;
  }
  res.json({ user: await replaceAvatar(req.userId!, avatar) });
});

export const removeAvatar = asyncRoute(async (req, res) => {
  res.json({ user: await replaceAvatar(req.userId!, null) });
});
