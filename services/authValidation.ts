export interface PublicUser {
  _id: string;
  username: string;
  email: string;
  avatar?: string;
}

interface PublicUserSource {
  _id: unknown;
  username: string;
  email: string;
  avatar?: string | null;
}

export interface DuplicateEmail {
  email: string;
  count: number;
}

export const normalizeEmail = (value: string): string =>
  value.trim().toLowerCase();

// oxlint-disable-next-line no-control-regex -- Reject control characters in email addresses.
const EMAIL_PATTERN = /^[^\s@,;<>:"()\\\x00-\x1f\x7f]+@[^\s@,;<>:"()\\\x00-\x1f\x7f]+\.[^\s@,;<>:"()\\\x00-\x1f\x7f]+$/u;

export const isValidEmail = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const email = normalizeEmail(value);
  return email.length <= 254 && EMAIL_PATTERN.test(email);
};

export const validatePassword = (value: unknown): string => {
  if (typeof value !== "string" || value.length < 12 || value.length > 128) {
    throw new TypeError("Password must contain between 12 and 128 characters.");
  }

  return value;
};

export const toPublicUser = (user: PublicUserSource): PublicUser => ({
  _id: String(user._id),
  username: user.username,
  email: user.email,
  ...(user.avatar ? { avatar: user.avatar } : {}),
});

export const findDuplicateEmails = (
  emails: readonly string[],
): DuplicateEmail[] => {
  const counts = new Map<string, number>();

  for (const email of emails) {
    const normalized = normalizeEmail(email);
    counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  }

  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([email, count]) => ({ email, count }))
    .sort((left, right) => left.email.localeCompare(right.email));
};
import User from "../models/user.js";


export const findUserForPassword = (email: string) =>
  User.findOne({ email: normalizeEmail(email) }).select("+password +emailVerificationBrowserHash");
