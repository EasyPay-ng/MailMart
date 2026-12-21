import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import core from "../functions/src/core.js";
const {
  normalizeCatalog, serviceKind, validNigerianPhone, money, customerPrice,
  matchPlan, providerOutcome, verificationNotFound
} = core;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("GSUBZ catalog exposes only supported Nigerian airtime, data, electricity and TV services", () => {
  const catalog = normalizeCatalog([
    { name: "artime", services: [{ serviceID: "mtn", displayName: "MTN Airtime" }, { serviceID: "unknown", displayName: "Unknown" }] },
    { name: "data", services: [{ serviceID: "mtn_sme", displayName: "MTN SME" }, { serviceID: "airtel_gifting" }] },
    { name: "electricity", services: [{ serviceID: "kaduna-electric", displayName: "Kaduna" }] },
    { name: "tv", services: [{ serviceID: "gotv", displayName: "GOtv" }] },
    { name: "socials", services: [{ serviceID: "socials" }] }
  ]);
  assert.deepEqual(catalog.map(({ serviceID, category }) => [serviceID, category]), [
    ["mtn", "airtime"], ["mtn_sme", "data"], ["airtel_gifting", "data"],
    ["kaduna-electric", "electricity"], ["gotv", "tv"]
  ]);
  assert.equal(serviceKind("mtn", "artime"), "airtime");
  assert.equal(serviceKind("dstv", "tv"), "tv");
  assert.equal(serviceKind("not a service", "data"), null);
});

test("Nigerian phone validation requires local mobile format and preserves digits", () => {
  assert.equal(validNigerianPhone("0803 123 4567"), "08031234567");
  assert.equal(validNigerianPhone("+2348031234567"), null);
  assert.equal(validNigerianPhone("080312345"), null);
  assert.equal(validNigerianPhone("12031234567"), null);
});

test("money and live plan price helpers reject invalid values and never undercut provider cost", () => {
  assert.equal(money("100.55"), 100.55);
  for (const value of [0, -1, Infinity, "n/a"]) assert.throws(() => money(value));
  assert.equal(customerPrice({ price: "1000", api_price: "900" }), 1000);
  assert.equal(customerPrice({ price: "800", api_price: "900" }), 900);
  assert.equal(customerPrice({ price: "800", api_price: "900.001" }), 900.01);
  assert.equal(customerPrice({ api_price: "51.23" }), 51.23);
  assert.throws(() => customerPrice({ price: "0", api_price: "-2" }));
  assert.equal(matchPlan([{ value: 257 }, { value: "259" }], 257).value, 257);
  assert.equal(matchPlan([{ value: "257" }], "missing"), null);
});

test("provider outcome only treats explicit successful and failed statuses as final", () => {
  assert.equal(providerOutcome({ status: "successful" }), "successful");
  assert.equal(providerOutcome({ status: "failed" }), "failed");
  assert.equal(providerOutcome({ status: "TRANSACTION_SUCCESSFUL" }, true), "successful");
  assert.equal(providerOutcome({ status: "TRANSACTION_FAILED", code: "404", description: "CONTENT_NOT_FOUND_API_OR_NOT_FOUND" }, true), "unknown");
  assert.equal(providerOutcome({ status: "failed", code: "404", description: "CONTENT_NOT_FOUND" }, true), "unknown");
  assert.equal(verificationNotFound({ code: "404", description: "CONTENT_NOT_FOUND" }), true);
  assert.equal(providerOutcome({ status: "TRANSACTION_FAILED", code: "206" }, true), "failed");
  assert.equal(providerOutcome({ status: "pending" }), "unknown");
  assert.equal(providerOutcome({}), "unknown");
});

test("GSUBZ calls are server-only and orders can only be written by Cloud Functions", async () => {
  const functions = await fs.readFile(path.join(root, "functions/index.js"), "utf8");
  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");
  const html = await fs.readFile(path.join(root, "vtu.html"), "utf8");
  const frontend = await fs.readFile(path.join(root, "js/vtu-page.js"), "utf8");
  assert.match(functions, /defineSecret\("GSUBZ_API_KEY"\)/);
  assert.match(functions, /headers\.Authorization/);
  assert.match(functions, /apiKey\(\)/);
  assert.match(functions, /request\.auth\.token\.email_verified !== true/);
  assert.match(functions, /status: "refunded"/);
  assert.match(functions, /\/api\/verify\//);
  assert.match(rules, /match \/vtuOrders\/{orderId} \{\s*allow read:[\s\S]*?allow create, update, delete: if false;/);
  assert.match(html, /src="js\/vtu-page\.js"/);
  assert.match(frontend, /httpsCallable\(functions, name\)/);
  assert.match(frontend, /async function loadCatalog\(\)/);
  assert.match(frontend, /showMessage\(catalogErrorMessage\(error\), "warn"\)/);
  assert.match(html, /id="retryCatalog"/);
  assert.doesNotMatch(frontend, /api\.gsubz\.com|Authorization/);
  assert.doesNotMatch(frontend, /ap_[A-Za-z0-9]{24,}/, "the provider credential must not be embedded in frontend code");
});
