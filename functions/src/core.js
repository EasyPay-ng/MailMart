// Pure GSUBZ input/response helpers. Keep business validation independent of
// Firebase so the transaction boundary can be covered by focused tests.
const SUPPORTED_GROUPS = new Set(["airtime", "artime", "data", "electricity", "tv", "cable"]);
const AIRTIME_IDS = new Set(["mtn", "airtel", "glo", "etisalat"]);
const TV_IDS = new Set(["dstv", "gotv", "startimes"]);
const ELECTRIC_ID = /^[a-z0-9]+(?:-[a-z0-9]+|_[a-z0-9]+)*(?:-|_)electric$/i;
const DATA_ID = /^[a-z0-9_-]{2,64}$/i;

function serviceKind(serviceID, groupName = "") {
  const id = String(serviceID || "").toLowerCase();
  const group = String(groupName || "").toLowerCase();
  if (AIRTIME_IDS.has(id) && ["airtime", "artime"].includes(group)) return "airtime";
  if (DATA_ID.test(id) && group === "data") return "data";
  if (TV_IDS.has(id) && ["tv", "cable"].includes(group)) return "tv";
  if (ELECTRIC_ID.test(id) && group === "electricity") return "electricity";
  return null;
}

function normalizeCatalog(payload) {
  if (!Array.isArray(payload)) throw new Error("GSUBZ returned an invalid services catalog.");
  return payload.flatMap((group) => {
    const groupName = String(group?.name || "").toLowerCase();
    if (!SUPPORTED_GROUPS.has(groupName)) return [];
    const category = groupName === "artime" ? "airtime" : (["tv", "cable"].includes(groupName) ? "tv" : groupName);
    const services = Array.isArray(group.services) ? group.services : [];
    return services.flatMap((item) => {
      const serviceID = String(item?.serviceID || "").trim().toLowerCase();
      const kind = serviceKind(serviceID, groupName);
      if (!kind) return [];
      return [{ serviceID, displayName: String(item.displayName || serviceID).slice(0, 100), category, kind }];
    });
  });
}

function validNigerianPhone(value) {
  const phone = String(value || "").replace(/[\s()-]/g, "");
  return /^0[789][01]\d{8}$/.test(phone) ? phone : null;
}

function money(value, label = "Amount") {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) throw new Error(`${label} must be a positive amount in naira.`);
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

function customerPrice(plan) {
  const retail = Number(plan?.price);
  const api = Number(plan?.api_price);
  const candidates = [retail, api].filter((n) => Number.isFinite(n) && n > 0);
  if (!candidates.length) throw new Error("GSUBZ has not returned a usable price for this option.");
  // The public catalog price is charged, but never below our provider cost.
  return Math.ceil(Math.max(...candidates) * 100 - 1e-9) / 100;
}

function matchPlan(plans, value) {
  if (!Array.isArray(plans)) return null;
  const target = String(value ?? "");
  return plans.find((plan) => String(plan?.value ?? "") === target) || null;
}

function verificationNotFound(payload) {
  return Number(payload?.code) === 404 || /not_found/i.test(String(payload?.description || ""));
}

function providerOutcome(payload, verification = false) {
  if (verification && verificationNotFound(payload)) return "unknown";
  const status = String(payload?.status || "").toLowerCase();
  if (status === "successful" || status === "success" || status === "transaction_successful") return "successful";
  if (status === "failed" || status === "failure" || status === "transaction_failed") return "failed";
  return "unknown";
}

function apiMessage(payload) {
  return String(payload?.api_response || payload?.description || payload?.message || "").slice(0, 500);
}

module.exports = {
  SUPPORTED_GROUPS, AIRTIME_IDS, TV_IDS, serviceKind, normalizeCatalog,
  validNigerianPhone, money, customerPrice, matchPlan, providerOutcome,
  verificationNotFound, apiMessage
};
