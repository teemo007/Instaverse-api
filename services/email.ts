import { OAuth2Client } from "google-auth-library";

// oxlint-disable-next-line no-control-regex -- Reject control characters in mail headers.
const mailbox = /^[^\s@,;<>:"()\\\x00-\x1f\x7f]+@[^\s@,;<>:"()\\\x00-\x1f\x7f]+$/u;

export async function sendEmail(to: string, subject: string, text: string): Promise<void> {
  const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_USER } = process.env;
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REFRESH_TOKEN || !GMAIL_USER) {
    throw new Error("Gmail sender is not configured.");
  }
  if (!mailbox.test(to) || !mailbox.test(GMAIL_USER) || /[\r\n]/.test(subject)) {
    throw new Error("Invalid email headers.");
  }

  const auth = new OAuth2Client(GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: GMAIL_REFRESH_TOKEN });
  const { token } = await auth.getAccessToken();
  if (!token) throw new Error("Gmail authorization failed.");

  const message = [
    `From: Kapsule <${GMAIL_USER}>`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(text.replace(/\r?\n/g, "\r\n")).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "",
  ].join("\r\n");
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ raw: Buffer.from(message).toString("base64url") }),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Gmail send failed (HTTP ${response.status}).`);
}
