// The mail desk pays what it approves.
//
// Whoever is holding a mail approves it, types the payout, and credits the
// seller's wallet from the same card. The desk path is deliberately narrower
// than the administrator's: it may only pay a mail it holds, it names the sale
// on the wallet (`lastPayoutSaleId`) so the rules can tie the credit to that
// mail, and it refuses a seller who was invited by another member because that
// payout also releases the inviter's reward — an administrator's write.
import test from "node:test";
import assert from "node:assert/strict";
import { createApp, profile } from "./helpers/firebase-mock.mjs";

const desk = { uid: "desk1", email: "desk1@example.com" };
const otherDesk = { uid: "desk2", email: "desk2@example.com" };
const admin = { uid: "admin", email: "baasituoppor01@gmail.com" };

function seed(extra = {}) {
  return {
    "users/seller": profile("seller", 200),
    "sales/s1": {
      id: "s1", uid: "seller", email: "sold@example.com", status: "approved",
      payout: 1500, claimedBy: "desk1", claimedByEmail: "desk1@example.com",
      submissions: [], reviewedBy: "desk1@example.com"
    },
    ...extra
  };
}
const held = (extra = {}) => ({ id: "s1", uid: "seller", claimedBy: "desk1", status: "approved", ...extra });

test("the desk credits the seller of the mail it holds, and the ledger says who did", async () => {
  const app = await createApp(seed());
  const wallet = await app.load("js/wallet.js");

  await wallet.payEmailSale({ sale: held(), amount: 1500, deskUser: desk });

  const seller = app.data("users/seller");
  assert.equal(seller.balance, 1700);
  // The wallet names the mail the credit came from: that is what the rules
  // check the new balance against, and what stops the same sale paying twice.
  assert.equal(seller.lastPayoutSaleId, "s1");

  const sale = app.data("sales/s1");
  assert.equal(sale.status, "paid");
  assert.equal(sale.payout, 1500);
  assert.ok(sale.paidAt, "the sale records when it was paid");

  const row = app.data("transactions/email_payout_s1");
  assert.equal(row.type, "email_payout");
  assert.equal(row.uid, "seller");
  assert.equal(row.amount, 1500);
  assert.equal(row.balanceAfter, 1700);
  assert.equal(row.reviewedBy, "desk1@example.com", "the desk account that paid is on the row");
  assert.equal(row.direction, "credit");
  assert.equal(row.status, "completed");
});

test("the desk types the amount; the approver's figure is what the wallet receives", async () => {
  const app = await createApp(seed());
  const wallet = await app.load("js/wallet.js");

  await wallet.payEmailSale({ sale: held(), amount: 0.1 + 0.2, deskUser: desk });

  assert.equal(app.data("users/seller").balance, 200.3);
  assert.equal(app.data("sales/s1").payout, 0.3);
  assert.equal(app.data("transactions/email_payout_s1").balanceAfter, 200.3);
});

test("one paid mail credits one wallet once", async () => {
  const app = await createApp(seed());
  const wallet = await app.load("js/wallet.js");

  await wallet.payEmailSale({ sale: held(), amount: 1500, deskUser: desk });
  await assert.rejects(
    wallet.payEmailSale({ sale: held({ status: "paid" }), amount: 1500, deskUser: desk }),
    /already been paid/
  );
  assert.equal(app.data("users/seller").balance, 1700, "nothing moved a second time");
});

test("a desk account cannot pay a mail another desk account is holding", async () => {
  const app = await createApp(seed());
  const wallet = await app.load("js/wallet.js");

  await assert.rejects(
    wallet.payEmailSale({ sale: held({ claimedBy: "desk2" }), amount: 1500, deskUser: otherDesk }),
    /holding this mail/
  );
  assert.equal(app.data("users/seller").balance, 200);
  assert.equal(app.data("sales/s1").status, "approved");
  assert.equal(app.data("transactions/email_payout_s1"), undefined);
});

test("an invited seller's payout stays with an administrator, and nothing moves for the desk", async () => {
  const app = await createApp(seed({ "users/seller": profile("seller", 200, "referrer") }));
  const wallet = await app.load("js/wallet.js");

  await assert.rejects(
    wallet.payEmailSale({ sale: held(), amount: 1500, deskUser: desk }),
    /invited by another member/
  );
  assert.equal(app.data("users/seller").balance, 200);
  assert.equal(app.data("users/seller").lastPayoutSaleId, undefined);
  assert.equal(app.data("sales/s1").status, "approved");
  assert.equal(app.data("transactions/email_payout_s1"), undefined);
});

test("an administrator at the desk keeps the administrator path, referral reward and all", async () => {
  const { referral } = await import("./helpers/firebase-mock.mjs");
  const app = await createApp(seed({
    "users/seller": profile("seller", 200, "referrer"),
    "users/referrer": profile("referrer", 100),
    "referrals/seller": referral("seller", "referrer", { emailSaleId: null, firstPaidEmailSaleId: null })
  }));
  const wallet = await app.load("js/wallet.js");

  await wallet.payEmailSale({ sale: held(), amount: 1500, adminUser: admin });

  assert.equal(app.data("users/seller").balance, 1700);
  // An administrator's credit is not tied to a desk claim.
  assert.equal(app.data("users/seller").lastPayoutSaleId, undefined);
  assert.equal(app.data("transactions/email_payout_s1").reviewedBy, "baasituoppor01@gmail.com");
  assert.equal(app.data("referrals/seller").emailSaleId, "s1", "the inviter's reward is recorded");
  assert.equal(app.data("users/referrer").balance, 300, "the inviter is paid in the same transaction");
});

test("the desk cannot pay a sale that has not been approved, or for nothing", async () => {
  const app = await createApp(seed({ "sales/s1": { ...seed()["sales/s1"], status: "pending" } }));
  const wallet = await app.load("js/wallet.js");

  await assert.rejects(wallet.payEmailSale({ sale: held({ status: "pending" }), amount: 1500, deskUser: desk }),
    /Approve/);
  await assert.rejects(wallet.payEmailSale({ sale: held(), amount: 0, deskUser: desk }),
    /Enter the payout amount/);
  assert.equal(app.data("users/seller").balance, 200);
});
