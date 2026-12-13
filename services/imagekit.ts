import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";

export const MAX_IMAGE_SIZE = 5 * 1024 * 1024;
// Avatars are cropped and resized in the browser, so they are small.
export const MAX_AVATAR_SIZE = 1024 * 1024;

export type ImagePurpose = "story" | "avatar";

export interface UploadAuthorization {
  token: string;
  expire: number;
  fields: Record<string, string>;
}

export interface StoryImageInput {
  image?: unknown;
  imageFileId?: unknown;
  imageWidth?: unknown;
  imageHeight?: unknown;
}

export interface StoryImageMetadata {
  image: string;
  imageFileId?: string;
  imageWidth?: number;
  imageHeight?: number;
}

export class ImageKitError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const getConfig = () => {
  const publicKey = process.env.IMAGEKIT_PUBLIC_KEY?.trim();
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY?.trim();
  const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT?.trim().replace(/\/+$/, "");
  if (!publicKey || !privateKey || !urlEndpoint) {
    throw new ImageKitError("Image uploads are unavailable. Configure IMAGEKIT_PUBLIC_KEY, IMAGEKIT_PRIVATE_KEY and IMAGEKIT_URL_ENDPOINT on the server.", 503);
  }
  try {
    if (new URL(urlEndpoint).protocol !== "https:") throw new Error();
  } catch {
    throw new ImageKitError("Configure a valid HTTPS IMAGEKIT_URL_ENDPOINT on the server.", 503);
  }
  return { publicKey, privateKey, urlEndpoint };
};

const imageFolder = (userId: string, purpose: ImagePurpose = "story") =>
  `/instaverse/${purpose === "avatar" ? "avatars" : "stories"}/${userId}`;

const extensions: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };
const avatarTypes = ["image/jpeg", "image/png", "image/webp"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface ProviderFile extends Record<string, unknown> {
  fileId: string;
  filePath: string;
  fileType: string;
  name: string;
  size: number;
  width: number;
  height: number;
}

const isProviderFile = (value: unknown): value is ProviderFile =>
  isRecord(value) &&
  typeof value.fileId === "string" &&
  typeof value.filePath === "string" &&
  typeof value.fileType === "string" &&
  typeof value.name === "string" &&
  typeof value.size === "number" &&
  typeof value.width === "number" &&
  typeof value.height === "number";

export const createUploadAuthorization = (userId: string, input: unknown): UploadAuthorization => {
  const { publicKey, privateKey } = getConfig();
  if (!isRecord(input) || (input.purpose !== undefined && input.purpose !== "story" && input.purpose !== "avatar")) {
    throw new ImageKitError("Choose a JPEG, PNG, WebP, GIF or AVIF image up to 5 MB.");
  }
  const purpose: ImagePurpose = input.purpose ?? "story";
  const avatar = purpose === "avatar";
  const maxSize = avatar ? MAX_AVATAR_SIZE : MAX_IMAGE_SIZE;
  const types = avatar ? avatarTypes : Object.keys(extensions);
  if (typeof input.type !== "string" || !types.includes(input.type) || !Number.isInteger(input.size) || (input.size as number) <= 0 || (input.size as number) > maxSize) {
    throw new ImageKitError(avatar
      ? "Choose a JPEG, PNG or WebP avatar up to 1 MB."
      : "Choose a JPEG, PNG, WebP, GIF or AVIF image up to 5 MB.");
  }
  // V2 verifies these exact form fields, including folder, type and overwrite restrictions.
  const fields = {
    fileName: `${randomUUID()}.${extensions[input.type] as string}`,
    folder: imageFolder(userId, purpose),
    useUniqueFileName: "true",
    overwriteFile: "false",
    isPrivateFile: "false",
    checks: `"file.size" <= ${maxSize} AND "file.mime" = "${input.type}"`,
  };
  const issuedAt = Math.floor(Date.now() / 1000);
  const token = jwt.sign({ ...fields, iat: issuedAt }, privateKey, {
    algorithm: "HS256", expiresIn: 300, keyid: publicKey,
  });
  return { token, expire: issuedAt + 300, fields };
};

export const resolveStoryImage = async (
  input: StoryImageInput,
  userId: string,
  currentStory?: StoryImageMetadata,
): Promise<StoryImageMetadata> => {
  // Caption-only edits must work for existing Base64 images and during provider outages.
  if (currentStory && (input.image === undefined || input.image === currentStory.image)) {
    return {
      image: currentStory.image,
      imageFileId: currentStory.imageFileId,
      imageWidth: currentStory.imageWidth,
      imageHeight: currentStory.imageHeight,
    };
  }

  if (typeof input.imageFileId !== "string" || !/^[a-f\d]{24}$/i.test(input.imageFileId)) {
    throw new ImageKitError("Upload an image to ImageKit before saving the story.");
  }

  const file = await fetchProviderFile(input.imageFileId);
  if (!file.filePath.startsWith(`${imageFolder(userId)}/`)) {
    throw new ImageKitError("This image does not belong to your upload folder.", 403);
  }
  if (!isUsableImage(file, MAX_IMAGE_SIZE, /\.(jpe?g|png|webp|gif|avif)$/i)) {
    throw new ImageKitError("Use a public JPEG, PNG, WebP, GIF or AVIF image up to 5 MB.");
  }
  return {
    image: publicUrl(file),
    imageFileId: file.fileId,
    imageWidth: file.width,
    imageHeight: file.height,
  };
};

const authHeader = () =>
  `Basic ${Buffer.from(`${getConfig().privateKey}:`).toString("base64")}`;

const fetchProviderFile = async (fileId: string): Promise<ProviderFile> => {
  let response;
  try {
    response = await fetch(`https://api.imagekit.io/v1/files/${fileId}/details`, {
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new ImageKitError("Unable to verify the uploaded image. Please try again.", 502);
  }
  if (!response.ok) {
    throw new ImageKitError(
      response.status === 404 ? "The uploaded image could not be found. Please upload it again." : "Unable to verify the uploaded image. Please try again.",
      response.status === 404 ? 400 : 502,
    );
  }
  let file: unknown;
  try {
    file = await response.json();
  } catch {
    throw new ImageKitError("Invalid response from the image provider. Please try again.", 502);
  }
  if (!isProviderFile(file) || file.fileId !== fileId) {
    throw new ImageKitError("Invalid response from the image provider. Please try again.", 502);
  }
  return file;
};

const isUsableImage = (file: ProviderFile, maxSize: number, names: RegExp) =>
  file.fileType === "image" && names.test(file.name) &&
  Number.isFinite(file.size) && file.size > 0 && file.size <= maxSize &&
  !file.isPrivateFile && file.isPublished !== false &&
  Number.isFinite(file.width) && file.width > 0 &&
  Number.isFinite(file.height) && file.height > 0;

const publicUrl = (file: ProviderFile) =>
  `${getConfig().urlEndpoint}${file.filePath.split("/").map(encodeURIComponent).join("/")}`;

export const resolveAvatarImage = async (
  fileId: unknown,
  userId: string,
): Promise<{ avatar: string; avatarFileId: string }> => {
  if (typeof fileId !== "string" || !/^[a-f\d]{24}$/i.test(fileId)) {
    throw new ImageKitError("Upload an avatar before saving it.");
  }
  const file = await fetchProviderFile(fileId);
  if (!file.filePath.startsWith(`${imageFolder(userId, "avatar")}/`)) {
    throw new ImageKitError("This image does not belong to your avatar folder.", 403);
  }
  if (!isUsableImage(file, MAX_AVATAR_SIZE, /\.(jpe?g|png|webp)$/i)) {
    throw new ImageKitError("Use a public JPEG, PNG or WebP avatar up to 1 MB.");
  }
  return { avatar: publicUrl(file), avatarFileId: file.fileId };
};

// Best effort: a file left behind only costs storage, so callers never fail on it.
export const deleteImageKitFile = async (fileId: string): Promise<boolean> => {
  try {
    const response = await fetch(`https://api.imagekit.io/v1/files/${encodeURIComponent(fileId)}`, {
      method: "DELETE",
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(15000),
    });
    return response.ok || response.status === 404;
  } catch {
    return false;
  }
};
