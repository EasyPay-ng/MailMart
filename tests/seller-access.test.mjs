import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { createApp, admin, profile } from "./helpers/firebase-mock.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("grantSellerAccess restores the isSeller flag on an approved legacy profile", async () => {
  const legacy = profile("seller");
  delete legacy.isSeller;
  const app = await createApp({ "users/seller": legacy }, { user: admin });
  const market = await app.load("js/marketplace.js");

  await market.grantSellerAccess("seller", admin);
  const updated = app.data("users/seller");
  assert.equal(updated.isSeller, true);
  assert.equal(updated.sellerAccessReviewedBy, admin.email);
  assert.equal(typeof updated.updatedAt, "number");
  // Nothing else on the profile is touched.
  assert.equal(updated.balance, 0);
  assert.equal(updated.uid, "seller");
});

test("grantSellerAccess requires a signed-in caller and a target uid", async () => {
  const app = await createApp({ "users/seller": profile("seller") }, { user: admin });
  const market = await app.load("js/marketplace.js");
  await assert.rejects(market.grantSellerAccess("", admin), /Choose a seller/);

  const signedOut = await createApp({ "users/seller": profile("seller") });
  const signedOutMarket = await signedOut.load("js/marketplace.js");
  await assert.rejects(signedOutMarket.grantSellerAccess("seller", admin), /not signed in/i);
});

test("listApprovedKyc returns only approved applications so admins can spot missing seller flags", async () => {
  const seed = {
    "kyc/seller": { uid: "seller", status: "approved", fullName: "Seller" },
    "kyc/newcomer": { uid: "newcomer", status: "pending", fullName: "Newcomer" }
  };
  const app = await createApp(seed, { user: admin });
  const market = await app.load("js/marketplace.js");
  const approved = await market.listApprovedKyc();
  assert.deepEqual(approved.map((row) => row.uid), ["seller"]);
});

test("watchMyProfile subscribes to the signed-in seller's own user document", async () => {
  const app = await createApp({ "users/seller": profile("seller", 1200) }, { user: { uid: "seller", email: "seller@example.com" } });
  const market = await app.load("js/marketplace.js");
  assert.equal(typeof market.watchMyProfile, "function");
  const unsubscribe = market.watchMyProfile(() => {});
  assert.equal(typeof unsubscribe, "function");
});

test("an approved seller with the isSeller flag can post a listing when the listing fee is zero", async () => {
  const seller = { uid: "seller", email: "seller@example.com" };
  const app = await createApp({
    "users/seller": profile("seller", 0),
    "settings/platform": { listingFee: 0 }
  }, { user: seller });
  const market = await app.load("js/marketplace.js");
  const listing = await market.createListing({
    title: "Phone", description: "Good condition", category: "Phones",
    image: "data:image/jpeg;base64," + "a".repeat(1000), gallery: [], variants: [],
    price: 50000, discountPrice: 0, stock: 1, lowStockThreshold: 3,
    deliveryDefault: 500, deliveryByState: {}, fulfillmentMode: "seller",
    deliveryEtaDays: 3, installmentEnabled: false, warehouseRequired: false, warehouseVerified: false
  });
  const stored = app.data("listings/" + listing.id);
  assert.equal(stored.sellerUid, "seller");
  assert.equal(stored.status, "active");
  assert.equal(stored.listingFeePaid, 0);
});

test("sell.html gates posting on both approval and the seller flag, and explains permission failures", async () => {
  const sell = await fs.readFile(path.join(root, "sell.html"), "utf8");
  const script = sell.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  assert.match(script, /watchMyProfile\(/);
  assert.match(script, /kyc\.status === "approved" && sellerProfile && sellerProfile\.isSeller === true/);
  assert.match(script, /seller permission[\s\S]*missing on your account/);
  assert.match(script, /isPermissionDenied\(err\)[\s\S]*setup-check\.html/);
  assert.match(script, /Math\.min\(99, Math\.max\(1, Math\.floor\(Number\(\$\("fLowStock"\)\.value\) \|\| 3\)\)\)/);
});

test("image helper falls back from createImageBitmap and gives a clear format error", async () => {
  const source = await fs.readFile(path.join(root, "js/image.js"), "utf8");
  assert.match(source, /Promise\.resolve\(\)\.then\(\(\) => createImageBitmap\(file\)\)\.catch\(viaImage\)/);
  assert.match(source, /Could not read that image\. Please choose a JPEG or PNG photo/);

  // Simulate a browser where createImageBitmap rejects (e.g. HEIC) and <img> fails too.
  const context = vm.createContext({
    createImageBitmap: async () => { throw new Error("The source image could not be decoded."); },
    URL: { createObjectURL: () => "blob:fake", revokeObjectURL: () => {} },
    Image: class { set src(_) { queueMicrotask(() => this.onerror && this.onerror()); } }
  });
  const module = new vm.SourceTextModule(source, { context });
  await module.link(() => {});
  await module.evaluate();
  await assert.rejects(module.namespace.fileToBase64({ type: "image/heic" }),
    /Could not read that image\. Please choose a JPEG or PNG photo/);
});

const listingDraft = {
  title: "Lenovo IdeaPad S110 Mini Laptop – 2GB", description: "Works, charger included",
  category: "Computers & Laptops", image: "data:image/jpeg;base64," + "a".repeat(1000),
  gallery: [], variants: [], price: 85000, discountPrice: 0, stock: 1, lowStockThreshold: 3,
  deliveryDefault: 1500, deliveryByState: {}, fulfillmentMode: "seller",
  deliveryEtaDays: 3, installmentEnabled: false, installmentCount: 0, installmentMonths: 0,
  installmentDelivery: "after_full", warehouseRequired: false, warehouseVerified: false
};

test("a verified seller with a funded wallet pays the listing fee and the item is posted", async () => {
  const seller = { uid: "seller", email: "seller@example.com" };
  const app = await createApp({
    "users/seller": { ...profile("seller", 1000), isSeller: true },
    "settings/platform": { listingFee: 250 }
  }, { user: seller });
  const market = await app.load("js/marketplace.js");

  const ref = await market.createListing(listingDraft);

  const stored = app.data("listings/" + ref.id);
  assert.equal(stored.status, "active");
  assert.equal(stored.listingFeePaid, 250);
  assert.equal(stored.sellerUid, "seller");

  const wallet = app.data("users/seller");
  assert.equal(wallet.balance, 750);
  assert.equal(wallet.lastListingFeeId, ref.id);

  const fee = app.data("transactions/listing_fee_" + ref.id);
  assert.equal(fee.type, "listing_fee");
  assert.equal(fee.direction, "debit");
  assert.equal(fee.status, "completed");
  assert.equal(fee.amount, 250);
  assert.equal(fee.listingId, ref.id);
  assert.equal(fee.uid, "seller");
  assert.equal(fee.balanceAfter, 750);

  /* Nothing else was written: the post is one transaction (wallet, ledger row
     and listing), and it never reads the ledger row it is about to create.
     A transaction read of a document that does not exist is refused by the
     rules, so that pre-read is what turned a paid post into permission-denied. */
  const paths = Object.keys(app.all()).sort();
  assert.deepEqual(paths, [
    "listings/" + ref.id, "settings/platform", "transactions/listing_fee_" + ref.id, "users/seller"
  ]);
  const source = await fs.readFile(path.join(root, "js/marketplace.js"), "utf8");
  const createListingSource = source.slice(source.indexOf("export async function createListing"),
    source.indexOf("export async function updateListing"));
  assert.doesNotMatch(createListingSource, /t\.get\(feeRef\)/);
});

test("a wallet that cannot cover the listing fee is told so before anything is written", async () => {
  const seller = { uid: "seller", email: "seller@example.com" };
  const app = await createApp({
    "users/seller": { ...profile("seller", 100), isSeller: true },
    "settings/platform": { listingFee: 250 }
  }, { user: seller });
  const market = await app.load("js/marketplace.js");

  await assert.rejects(market.createListing(listingDraft), /needs .*250.* to post this listing/i);
  assert.equal(app.data("users/seller").balance, 100);
  assert.deepEqual(Object.keys(app.all()).sort(), ["settings/platform", "users/seller"]);
});
