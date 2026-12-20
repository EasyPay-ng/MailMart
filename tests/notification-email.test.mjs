import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAILMART_DASHBOARD_URL,
  normalizeEmailAddress,
  buildNotificationEmail,
  notificationMailDocumentId
} from "../scripts/notification-email.mjs";

test("registered email addresses are trimmed and malformed addresses are rejected", () => {
  assert.equal(normalizeEmailAddress("  Buyer.Name+mail@example.com  "), "Buyer.Name+mail@example.com");
  assert.equal(normalizeEmailAddress("buyer@sub.example.ng"), "buyer@sub.example.ng");
  for (const value of [
    "", "not-an-email", "missing-domain@", "@example.com", "buyer@example",
    "buyer@-example.com", "buyer@example-.com", "buyer..name@example.com",
    ".buyer@example.com", "buyer.@example.com", "buyer @example.com",
    "buyer@example.com extra", "buyer@@example.com"
  ]) {
    assert.equal(normalizeEmailAddress(value), "", value);
  }
  assert.equal(normalizeEmailAddress("x".repeat(65) + "@example.com"), "");
});

test("notification email includes text and safe HTML with a MailMart dashboard link", () => {
  const email = buildNotificationEmail({
    title: "Order Update",
    message: "Your order <A&B> is ready.\nOpen your dashboard."
  });
  assert.equal(email.subject, "Order Update | MailMart");
  assert.match(email.text, /Your order <A&B> is ready\./);
  assert.match(email.text, new RegExp(DEFAULT_MAILMART_DASHBOARD_URL.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")));
  assert.match(email.html, /Your order &lt;A&amp;B&gt; is ready\.<br>Open your dashboard\./);
  assert.match(email.html, /href="https:\/\/easypay-ng\.github\.io\/MailMart\/dashboard\.html"/);
  assert.doesNotMatch(email.html, /<A&B>/);
});

test("email subjects remove line breaks and unsafe dashboard URLs fall back to production", () => {
  const email = buildNotificationEmail({ title: "MailMart · 3 updates\r\nBcc: victim@example.com", message: "Updates" }, {
    dashboardUrl: "javascript:alert(1)"
  });
  assert.equal(email.subject, "MailMart · 3 updates Bcc: victim@example.com");
  assert.doesNotMatch(email.subject, /[\r\n]/);
  assert.match(email.html, /href="https:\/\/easypay-ng\.github\.io\/MailMart\/dashboard\.html"/);
  assert.match(email.text, new RegExp(DEFAULT_MAILMART_DASHBOARD_URL.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")));
});

test("mail queue IDs are safe, deterministic per recipient and digest anchor", () => {
  const first = notificationMailDocumentId("member-uid-1", "buyer_paid:order:ord-1");
  assert.equal(first, notificationMailDocumentId("member-uid-1", "buyer_paid:order:ord-1"));
  assert.notEqual(first, notificationMailDocumentId("member-uid-2", "buyer_paid:order:ord-1"));
  assert.notEqual(first, notificationMailDocumentId("member-uid-1", "buyer_shipped:order:ord-1"));
  assert.match(first, /^mailmart-notification-[a-f0-9]{64}$/);
  assert.throws(() => notificationMailDocumentId("", "key"));
  assert.throws(() => notificationMailDocumentId("member", ""));
});
