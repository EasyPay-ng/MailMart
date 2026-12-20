import test from "node:test";
import assert from "node:assert/strict";
import {
  REFERRAL_AMOUNTS, referralCodeFor, normalizeReferralCode, affiliateCommissionFor, orderRewardPlan
} from "../js/referral-policy.js";
import { createApp, order, referral } from "./helpers/firebase-mock.mjs";
import {
  createMarketplaceBannerId,
  isMarketplaceBannerImage,
  normalizeMarketplaceBannerLink,
  normalizeMarketplaceBanners,
  stableMarketplaceBannerId,
  MAX_MARKETPLACE_BANNERS,
  MAX_MARKETPLACE_BANNER_IMAGE_CHARS,
  MAX_MARKETPLACE_BANNER_TOTAL_CHARS
} from "../js/marketplace-banner-policy.js";

test("agreed amounts and collision-free case-sensitive codes", () => {
  assert.deepEqual(REFERRAL_AMOUNTS, { emailSale: 200, purchaseReferrer: 500, purchaseBuyer: 200, affiliateRate: 0.05 });
  assert.notEqual(referralCodeFor("AbcdefghOne"), referralCodeFor("abcdefghTwo"));
  assert.equal(normalizeReferralCode(" MM-AbC123 "), "MM-AbC123");
  assert.throws(() => normalizeReferralCode("MM-../users"));
  assert.throws(() => referralCodeFor(""));
});
test("5% default affiliate commission is rounded to kobo and excludes delivery/service fees", () => {
  assert.equal(affiliateCommissionFor(1000), 50);
  assert.equal(affiliateCommissionFor(99.99), 5);
  assert.equal(affiliateCommissionFor(123.45), 6.17);
  assert.equal(affiliateCommissionFor(0), 0);
  for (const value of [NaN, Infinity, -1, "100"]) assert.throws(() => affiliateCommissionFor(value));
  const plan = orderRewardPlan(order(), referral("buyer", "referrer", { firstCompletedOrderId: "one" }));
  assert.deepEqual(plan.map((r) => r.amount), [500, 200, 50]);
});
test("no fixed bonus on repeats or later orders, but affiliate commission remains per sale", () => {
  assert.equal(orderRewardPlan(order(), referral("buyer", "referrer", { purchaseOrderId: "older" })).length, 1);
  assert.equal(orderRewardPlan(order(), referral("buyer", "referrer", { firstCompletedOrderId: "older" })).length, 1);
  assert.deepEqual(orderRewardPlan(order("one", { affiliateUid: null }), null), []);
});
test("unpaid, cancelled, refunded, undelivered and self-dealing orders never qualify", () => {
  for (const status of ["pending_payment", "paid", "shipped", "cancelled", "refunded"]) {
    assert.throws(() => orderRewardPlan(order("one", { status })));
  }
  assert.throws(() => orderRewardPlan(order("one", { paidAt: null })));
  assert.throws(() => orderRewardPlan(order("one", { sellerUid: "buyer" })));
  for (const affiliateUid of ["buyer", "seller"]) assert.throws(() => orderRewardPlan(order("one", { affiliateUid })));
  assert.throws(() => orderRewardPlan(order(), referral("someone-else")));
});

test("marketplace banner links allow same-origin paths and HTTPS, never unsafe protocols", () => {
  const base = "https://mailmart.example/dashboard.html";
  assert.equal(normalizeMarketplaceBannerLink("", base), "");
  assert.equal(normalizeMarketplaceBannerLink("marketplace.html?item=abc#top", base), "/marketplace.html?item=abc#top");
  assert.equal(normalizeMarketplaceBannerLink("https://mailmart.example/orders.html", base), "/orders.html");
  assert.equal(normalizeMarketplaceBannerLink("https://offers.example/campaign", base), "https://offers.example/campaign");
  for (const unsafe of ["javascript:alert(1)", "http://offers.example", "https://user:pass@offers.example", "https://offers.example/" + "a".repeat(1000)]) {
    assert.equal(normalizeMarketplaceBannerLink(unsafe, base), null, unsafe.slice(0, 40));
  }
});

test("marketplace banners are bounded, uniquely identified and normalize legacy slides", () => {
  const image = "data:image/jpeg;base64,AAAA";
  assert.equal(isMarketplaceBannerImage(image), true);
  assert.equal(isMarketplaceBannerImage("data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(isMarketplaceBannerImage("https://example.com/image.jpg"), false);

  const slides = normalizeMarketplaceBanners([
    image,
    { id: "banner-fixed", image, alt: "  Summer sale  ", link: "/marketplace.html" },
    { id: "banner-fixed", image, alt: "unsafe link", link: "javascript:alert(1)" },
    { id: "bad-id", image, alt: "External", link: "https://offers.example/" }
  ], "https://mailmart.example/dashboard.html");
  assert.equal(slides.length, 4);
  assert.equal(slides[0].alt, "Marketplace banner 1");
  assert.equal(slides[0].link, "");
  assert.equal(slides[1].alt, "Summer sale");
  assert.equal(slides[1].link, "/marketplace.html");
  assert.equal(slides[2].link, "", "unsafe saved destinations are discarded when rendering");
  assert.equal(slides[3].link, "https://offers.example/");
  assert.equal(new Set(slides.map((slide) => slide.id)).size, slides.length);
  assert.ok(slides.every((slide) => /^banner-[a-z0-9]{1,32}$/.test(slide.id)));
  assert.match(createMarketplaceBannerId(), /^banner-[a-z0-9]{1,32}$/);
  assert.match(stableMarketplaceBannerId(image), /^banner-[a-z0-9]{1,32}$/);
});

test("banner carousel image and total limits stay within the Firestore-safe envelope", () => {
  assert.equal(MAX_MARKETPLACE_BANNERS, 5);
  const valid = "data:image/jpeg;base64," + "A".repeat(150_000);
  assert.ok(valid.length < MAX_MARKETPLACE_BANNER_IMAGE_CHARS);
  assert.ok(MAX_MARKETPLACE_BANNER_TOTAL_CHARS < 1_000_000);
  assert.equal(normalizeMarketplaceBanners(Array(8).fill("data:image/jpeg;base64,AAAA")).length, 5);
  assert.equal(normalizeMarketplaceBanners(Array(5).fill(valid)).length, 4, "oversized aggregate data is dropped without breaking earlier slides");
});

test("banner event tracking atomically increments counters and sanitizes the admin summary", async () => {
  const app = await createApp({}, { user: { uid: "shopper" } });
  const wallet = await app.load("js/wallet.js");
  assert.equal(await wallet.trackMarketplaceBannerEvent("not-a-banner", "impressions"), false);
  assert.equal(await wallet.trackMarketplaceBannerEvent("banner-abc", "views"), false);
  await wallet.trackMarketplaceBannerEvent("banner-abc", "impressions");
  await wallet.trackMarketplaceBannerEvent("banner-abc", "impressions");
  await wallet.trackMarketplaceBannerEvent("banner-abc", "clicks");
  const saved = app.data("marketplaceBannerAnalytics/banner-abc");
  assert.equal(saved.impressions, 2);
  assert.equal(saved.clicks, 1);
  const summary = await wallet.loadMarketplaceBannerAnalytics(["banner-abc", "banner-abc", "bad-id", "banner-empty"]);
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), {
    "banner-abc": { impressions: 2, clicks: 1 },
    "banner-empty": { impressions: 0, clicks: 0 }
  });
});
