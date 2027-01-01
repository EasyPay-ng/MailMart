// The desk's own question to the seller.
//
// A message used to be one four-field write, and in production that write was
// refused while everything else on the same mail worked. The message is now
// the smallest write that can succeed — `adminReply` alone — with the audit
// fields (who asked, when) as a second, best-effort step, so a rule that
// objects to the trail can never stop the seller from being asked.
import test from "node:test";
import assert from "node:assert/strict";
import { createApp, profile } from "./helpers/firebase-mock.mjs";

const deskUser = { uid: "desk", email: "desk@example.com" };

function seed(extra = {}) {
  return {
    "users/desk": { ...profile("desk"), isSubAdmin: true },
    "users/buyer": profile("buyer", 0),
    "sales/desk-1": {
      uid: "buyer", email: "sold@example.com", password: "private", status: "pending",
      submissions: [], claimedBy: "desk", claimedByEmail: "desk@example.com", claimedAt: 5,
      verificationType: "prompt", verificationStatus: "requested", verificationRequestedAt: 6,
      verificationValue: "", sellerName: "Buyer", sellerPhone: "08030000000",
      sellerEmail: "buyer@example.com", createdAt: 1
    },
    ...extra
  };
}

test("the question reaches the seller, and the trail follows it", async () => {
  const app = await createApp(seed());
  const desk = await app.load("js/emaildesk.js");

  await desk.messageSeller({ id: "desk-1" }, "  Is the recovery phone still yours?  ", deskUser);

  const sale = app.data("sales/desk-1");
  assert.equal(sale.adminReply, "Is the recovery phone still yours?", "trimmed, and on the seller's page");
  assert.equal(sale.adminReplyBy, "desk@example.com");
  assert.ok(sale.adminReplyAt, "the audit trail says when");
  assert.ok(sale.updatedAt, "and the document was touched");
});

test("a refused audit trail does not lose the message", async () => {
  const app = await createApp(seed());
  const desk = await app.load("js/emaildesk.js");
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    // First commit (the message) lands; every later one to this mail is refused.
    app.failAfter("sales/desk-1", 1);
    await desk.messageSeller({ id: "desk-1" }, "Send the code please", deskUser);
  } finally {
    console.warn = originalWarn;
  }

  const sale = app.data("sales/desk-1");
  assert.equal(sale.adminReply, "Send the code please", "the seller was still asked");
  assert.equal(sale.adminReplyBy, undefined, "the refused field is absent, not invented");
  assert.ok(warnings.some((line) => /audit/.test(line)), "the refusal is reported, not hidden");
});

test("a refused message says which write failed, not just the Firestore code", async () => {
  const app = await createApp(seed());
  const desk = await app.load("js/emaildesk.js");
  app.failAfter("sales/desk-1", 0);

  const err = await desk.messageSeller({ id: "desk-1" }, "hello", deskUser).then(() => null, (e) => e);
  assert.ok(err, "it throws");
  assert.match(err.message, /The message itself was refused/);
  assert.equal(err.plainMessageRefused, true, "the page can tell this apart from a lost claim");
  assert.equal(app.data("sales/desk-1").adminReply, undefined, "nothing reached the seller");
});

test("the message is one bounded field, so it cannot be refused for carrying too much", async () => {
  const app = await createApp(seed());
  const desk = await app.load("js/emaildesk.js");

  // A 200-character box can hold 800 bytes of UTF-8; the rules bound bytes.
  const message = "₦".repeat(190) + " done";
  await desk.messageSeller({ id: "desk-1" }, message, deskUser);

  assert.equal(app.data("sales/desk-1").adminReply, message);
});
