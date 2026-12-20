import { createHash } from "node:crypto";

export const DEFAULT_MAILMART_DASHBOARD_URL = "https://easypay-ng.github.io/MailMart/dashboard.html";

/** Keep malformed or untrusted addresses out of the Trigger Email queue. */
export function normalizeEmailAddress(value) {
  const email = String(value ?? "").trim();
  if (!email || email.length > 254 || /\s/.test(email)) return "";
  const parts = email.split("@");
  if (parts.length !== 2) return "";
  const [local, domain] = parts;
  if (!local || local.length > 64 || !domain || domain.length > 253) return "";
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return "";
  if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)) return "";
  if (!/^(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z]{2,63}$/i.test(domain)) return "";
  return email;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[character]));
}

function safeDashboardUrl(value) {
  try {
    const url = new URL(value || DEFAULT_MAILMART_DASHBOARD_URL);
    if (url.protocol === "https:") return url.href;
  } catch {
    // Use the production route if an invalid URL was configured.
  }
  return DEFAULT_MAILMART_DASHBOARD_URL;
}

/** Build the Trigger Email extension's `message` payload as text and HTML. */
export function buildNotificationEmail(message, { dashboardUrl = DEFAULT_MAILMART_DASHBOARD_URL } = {}) {
  const title = String(message?.title || "MailMart notification")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 160) || "MailMart notification";
  const body = String(message?.message || "There is an update to your MailMart account.").slice(0, 8000);
  const link = safeDashboardUrl(dashboardUrl);
  const subject = (/^mailmart\b/i.test(title) ? title : `${title} | MailMart`).slice(0, 180);
  const text = `${body}\n\nOpen MailMart to view your account: ${link}`;
  const htmlBody = escapeHtml(body).replace(/\r?\n/g, "<br>");

  return {
    subject,
    text,
    html: [
      '<div style="margin:0;background:#f4f7fc;padding:28px 12px;font-family:Arial,sans-serif;color:#18304f">',
      '<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e0e9f4;border-radius:16px;padding:26px">',
      '<p style="margin:0 0 12px;color:#1768d7;font-size:12px;font-weight:700;letter-spacing:1px">MAILMART</p>',
      `<h1 style="margin:0 0 14px;font-size:22px;line-height:1.3">${escapeHtml(title)}</h1>`,
      `<p style="margin:0;color:#4c607a;font-size:15px;line-height:1.7">${htmlBody}</p>`,
      `<p style="margin:24px 0"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 18px;border-radius:9px;background:#1768d7;color:#fff;text-decoration:none;font-weight:700">Open MailMart</a></p>`,
      '<p style="margin:0;color:#7a8da5;font-size:11px;line-height:1.6">You received this service update because it relates to your MailMart account.</p>',
      '</div></div>'
    ].join("")
  };
}

/** Stable extension document ID: a retry for the same digest anchor is idempotent. */
export function notificationMailDocumentId(uid, anchorKey) {
  const account = String(uid ?? "").trim();
  const anchor = String(anchorKey ?? "").trim();
  if (!account || !anchor) throw new Error("A notification email needs a recipient and an alert key.");
  const digest = createHash("sha256").update(`${account}\n${anchor}`).digest("hex");
  return `mailmart-notification-${digest}`;
}
