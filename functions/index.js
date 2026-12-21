const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { createHash } = require("node:crypto");
const {
  normalizeCatalog, serviceKind, validNigerianPhone, money, customerPrice,
  matchPlan, providerOutcome, verificationNotFound, apiMessage
} = require("./src/core");

initializeApp();
const db = getFirestore();
const GSUBZ_API_KEY = defineSecret("GSUBZ_API_KEY");
const BASE = "https://api.gsubz.com";
const CATALOG_TTL_MS = 60_000;
let catalogCache = { at: 0, rows: [] };

function requireCustomer(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to use VTU services.");
  if (request.auth.token.email_verified !== true) {
    throw new HttpsError("failed-precondition", "Verify your MailMart email before purchasing.");
  }
  return request.auth;
}
function apiKey() {
  const value = GSUBZ_API_KEY.value();
  if (!value) throw new HttpsError("failed-precondition", "GSUBZ is not configured yet. Contact MailMart support.");
  return value;
}
async function gsubz(path, { method = "GET", fields = null, authenticated = false, timeoutMs = 15000 } = {}) {
  const url = new URL(path, BASE);
  const headers = { Accept: "application/json" };
  const body = fields ? new URLSearchParams(fields) : undefined;
  if (body) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (authenticated) headers.Authorization = `Bearer ${apiKey()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method, headers, body, signal: controller.signal });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error(`GSUBZ returned an unreadable response (HTTP ${response.status}).`); }
    if (!response.ok && !data?.status) {
      throw new Error(`GSUBZ request failed (HTTP ${response.status}).`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}
async function listServices(force = false) {
  if (!force && Date.now() - catalogCache.at < CATALOG_TTL_MS && catalogCache.rows.length) return catalogCache.rows;
  const payload = await gsubz("/api/category/");
  const rows = normalizeCatalog(payload);
  if (!rows.length) throw new Error("GSUBZ returned no supported airtime, data, electricity, or cable services.");
  catalogCache = { at: Date.now(), rows };
  return rows;
}
function publicPlan(plan) {
  const cost = Number(plan?.api_price);
  const price = Number(plan?.price);
  return {
    value: String(plan?.value ?? ""),
    name: String(plan?.displayName || plan?.name || plan?.value || "Plan").slice(0, 120),
    price: Number.isFinite(price) && price > 0 ? price : null,
    apiPrice: Number.isFinite(cost) && cost > 0 ? cost : null,
    customerPrice: customerPrice(plan)
  };
}
async function plansFor(serviceID) {
  const url = new URL("/api/plans/", BASE);
  url.searchParams.set("service", serviceID);
  const payload = await gsubz(url.pathname + url.search);
  if (payload?.status && providerOutcome(payload) === "failed") throw new Error(apiMessage(payload) || "Could not load plans from GSUBZ.");
  return Array.isArray(payload?.plans) ? payload.plans : [];
}
async function verifyBill(serviceID, billersCode, meterType = "") {
  const fields = { api: apiKey(), serviceID, billersCode };
  if (meterType) fields.type = meterType;
  return gsubz("/api/verify-customer/", { method: "POST", fields, authenticated: true, timeoutMs: 20000 });
}
function safeOrder(order) {
  return {
    id: order.id,
    status: order.status,
    serviceName: order.serviceName,
    category: order.category,
    kind: order.kind,
    productName: order.productName,
    phone: order.phone || "",
    amount: order.amount,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    providerReference: order.providerReference || "",
    message: order.message || "",
    token: order.token || "",
    customerName: order.customerName || ""
  };
}
function requireService(rows, serviceID) {
  const service = rows.find((row) => row.serviceID === String(serviceID || "").toLowerCase());
  if (!service || !serviceKind(service.serviceID, service.category === "airtime" ? "airtime" : service.category === "tv" ? "tv" : service.category)) {
    throw new HttpsError("invalid-argument", "Choose an active GSUBZ service from the catalog.");
  }
  return service;
}

exports.getVtuCatalog = onCall({ timeoutSeconds: 30 }, async (request) => {
  requireCustomer(request);
  try { return { services: await listServices() }; }
  catch (error) {
    console.error("GSUBZ catalog unavailable:", error.message);
    throw new HttpsError("unavailable", "Could not load GSUBZ services right now. Try again shortly.");
  }
});

exports.getVtuPlans = onCall({ timeoutSeconds: 30 }, async (request) => {
  requireCustomer(request);
  const serviceID = String(request.data?.serviceID || "").toLowerCase();
  try {
    const service = requireService(await listServices(), serviceID);
    if (!["data", "tv"].includes(service.kind)) return { plans: [] };
    const plans = await plansFor(serviceID);
    const available = plans.flatMap((raw) => {
      try {
        const plan = publicPlan(raw);
        return plan.value && plan.customerPrice > 0 ? [plan] : [];
      } catch { return []; }
    });
    return { plans: available };
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error("GSUBZ plans unavailable:", error.message);
    throw new HttpsError("unavailable", "Could not load plans for this service. Try again shortly.");
  }
});

exports.verifyVtuCustomer = onCall({ secrets: [GSUBZ_API_KEY], timeoutSeconds: 35 }, async (request) => {
  requireCustomer(request);
  const serviceID = String(request.data?.serviceID || "").toLowerCase();
  const billersCode = String(request.data?.billersCode || "").trim();
  const meterType = String(request.data?.meterType || "").toLowerCase();
  try {
    const service = requireService(await listServices(), serviceID);
    if (!["tv", "electricity"].includes(service.kind)) throw new HttpsError("invalid-argument", "Customer verification is only needed for TV and electricity.");
    if (!/^[A-Za-z0-9-]{5,32}$/.test(billersCode)) throw new HttpsError("invalid-argument", "Enter a valid decoder or meter number.");
    if (service.kind === "electricity" && !["prepaid", "postpaid"].includes(meterType)) throw new HttpsError("invalid-argument", "Choose prepaid or postpaid.");
    const response = await verifyBill(serviceID, billersCode, service.kind === "electricity" ? meterType : "");
    if (providerOutcome(response) !== "successful") throw new HttpsError("failed-precondition", apiMessage(response) || "GSUBZ could not verify that customer number.");
    const content = response.content || {};
    const customerName = String(content.customerName || "").trim().slice(0, 120);
    if (!customerName) throw new HttpsError("failed-precondition", "GSUBZ did not return a customer name. Do not continue with this number.");
    return { customerName, address: String(content.address || "").slice(0, 180), meterType: String(content.meterType || meterType).slice(0, 30) };
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error("GSUBZ verification unavailable:", error.message);
    throw new HttpsError("unavailable", "Could not verify this customer number. Try again shortly.");
  }
});

function orderRequestId(orderId) { return `mm_${orderId}`; }
async function settleSuccessful(orderRef, provider) {
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`vtuOrders/${orderRef.id}`);
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const data = snap.data();
    if (data.status !== "processing" && !(data.status === "completed" && !data.token)) return;
    const transactionRef = db.doc(`transactions/vtu_${orderRef.id}`);
    tx.update(ref, {
      status: "completed", providerReference: String(provider.transactionID || provider.transaction_id || "").slice(0, 100),
      token: String(provider.token || "").slice(0, 100),
      message: apiMessage(provider) || "Purchase successful.", updatedAt: FieldValue.serverTimestamp()
    });
    tx.update(transactionRef, { status: "completed", providerReference: String(provider.transactionID || provider.transaction_id || "").slice(0, 100), updatedAt: FieldValue.serverTimestamp() });
  });
}
async function settleFailed(orderRef, provider) {
  await db.runTransaction(async (tx) => {
    const ref = db.doc(`vtuOrders/${orderRef.id}`);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data().status !== "processing") return;
    const data = snap.data();
    const userRef = db.doc(`users/${data.uid}`);
    const walletSnap = await tx.get(userRef);
    if (!walletSnap.exists) throw new Error("Wallet missing while refunding a failed VTU transaction.");
    const balance = Math.round((Number(walletSnap.data().balance || 0) + data.amount + Number.EPSILON) * 100) / 100;
    const transactionRef = db.doc(`transactions/vtu_${orderRef.id}`);
    const refundRef = db.doc(`transactions/vtu_refund_${orderRef.id}`);
    tx.update(userRef, { balance, updatedAt: FieldValue.serverTimestamp() });
    tx.update(ref, { status: "refunded", message: apiMessage(provider) || "The provider declined the purchase. Your wallet has been refunded.", updatedAt: FieldValue.serverTimestamp() });
    tx.update(transactionRef, { status: "refunded", updatedAt: FieldValue.serverTimestamp() });
    tx.create(refundRef, {
      type: "vtu_refund", direction: "credit", status: "completed", uid: data.uid, email: data.email,
      amount: data.amount, balanceAfter: balance, vtuOrderId: orderRef.id,
      reference: data.serviceName, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    });
  });
}
async function providerStatus(requestID) {
  return gsubz("/api/verify/", { method: "POST", fields: { api: apiKey(), requestID }, authenticated: true, timeoutMs: 15000 });
}
async function reconcile(orderRef, requestID) {
  try {
    const response = await providerStatus(requestID);
    const outcome = providerOutcome(response, true);
    if (outcome === "successful") await settleSuccessful(orderRef, response);
    else if (outcome === "failed") await settleFailed(orderRef, response);
    else if (verificationNotFound(response)) {
      const order = await orderRef.get();
      const createdAt = order.data()?.createdAt;
      const createdMs = createdAt?.toMillis ? createdAt.toMillis() : (createdAt?.seconds ? createdAt.seconds * 1000 : 0);
      // Give GSUBZ time to index a just-submitted transaction. If it still
      // cannot find this stable request ID after five minutes, safely release
      // the reserved MailMart funds instead of leaving the order stuck.
      if (order.exists && createdMs && Date.now() - createdMs >= 5 * 60 * 1000) {
        await settleFailed(orderRef, { api_response: "GSUBZ could not find this transaction after five minutes. The reserved MailMart wallet amount has been released." });
      }
    }
  } catch (error) {
    console.error("GSUBZ status check inconclusive:", error.message);
  }
  const current = await orderRef.get();
  return current.exists ? safeOrder({ id: orderRef.id, ...current.data() }) : null;
}

exports.purchaseVtu = onCall({ secrets: [GSUBZ_API_KEY], timeoutSeconds: 120 }, async (request) => {
  const auth = requireCustomer(request);
  apiKey(); // Fail closed before any MailMart wallet debit if the secret is not configured.
  const input = request.data || {};
  const serviceID = String(input.serviceID || "").toLowerCase();
  const idempotencyKey = String(input.idempotencyKey || "");
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)) throw new HttpsError("invalid-argument", "Refresh the page and try again.");
  let service;
  let charge;
  let plan = null;
  let phone;
  let billersCode = "";
  let meterType = "";
  let customerName = "";
  try {
    service = requireService(await listServices(true), serviceID);
    phone = validNigerianPhone(input.phone);
    if (!phone) throw new HttpsError("invalid-argument", "Enter a valid Nigerian mobile number, for example 08031234567.");
    if (service.kind === "airtime") {
      charge = money(input.amount);
      if (charge < 100) throw new HttpsError("invalid-argument", "Airtime purchases start at ₦100.");
    } else if (service.kind === "data" || service.kind === "tv") {
      const plans = await plansFor(serviceID);
      plan = matchPlan(plans, input.planValue);
      if (!plan) throw new HttpsError("failed-precondition", "That plan is no longer available. Reload the live plans and choose again.");
      charge = customerPrice(plan);
      const displayedPrice = money(input.expectedAmount, "Displayed price");
      if (Math.abs(displayedPrice - charge) > 0.009) {
        throw new HttpsError("failed-precondition", "The provider price changed. Reload the current plans and confirm the new amount before paying.");
      }
    } else if (service.kind === "electricity") {
      charge = money(input.amount);
      if (charge < 100) throw new HttpsError("invalid-argument", "Electricity purchases start at ₦100.");
    } else {
      throw new HttpsError("invalid-argument", "This product is not enabled in MailMart yet.");
    }
    if (["tv", "electricity"].includes(service.kind)) {
      billersCode = String(input.billersCode || "").trim();
      meterType = service.kind === "electricity" ? String(input.meterType || "").toLowerCase() : "";
      if (!/^[A-Za-z0-9-]{5,32}$/.test(billersCode)) throw new HttpsError("invalid-argument", "Enter a valid decoder or meter number.");
      if (service.kind === "electricity" && !["prepaid", "postpaid"].includes(meterType)) throw new HttpsError("invalid-argument", "Choose prepaid or postpaid.");
      if (input.confirmCustomer !== true) throw new HttpsError("failed-precondition", "Verify the customer and confirm the name before paying.");
      const verification = await verifyBill(serviceID, billersCode, meterType);
      if (providerOutcome(verification) !== "successful") throw new HttpsError("failed-precondition", apiMessage(verification) || "GSUBZ could not verify that customer number.");
      customerName = String(verification.content?.customerName || "").trim().slice(0, 120);
      if (!customerName) throw new HttpsError("failed-precondition", "GSUBZ did not return a customer name. Purchase stopped.");
    }
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error("GSUBZ purchase validation failed:", error.message);
    throw new HttpsError("unavailable", "Could not confirm the current price or customer details. Nothing was charged.");
  }

  const digest = createHash("sha256").update(`${auth.uid}:${idempotencyKey}`).digest("hex").slice(0, 40);
  const orderRef = db.doc(`vtuOrders/${digest}`);
  const now = FieldValue.serverTimestamp();
  const productName = plan ? String(plan.displayName || plan.name || plan.value).slice(0, 120) : (service.kind === "airtime" ? `${service.displayName} airtime` : "Electricity token/payment");
  const orderData = {
    uid: auth.uid, email: String(auth.token.email || ""),
    serviceID, serviceName: service.displayName, category: service.category, kind: service.kind,
    productName, planValue: plan ? String(plan.value) : "", phone, amount: charge,
    billersCode, meterType, customerName, status: "processing", requestID: orderRequestId(digest),
    createdAt: now, updatedAt: now
  };
  let existingOrder = null;
  try {
    await db.runTransaction(async (tx) => {
      const prior = await tx.get(orderRef);
      if (prior.exists) { existingOrder = prior.data(); return; }
      const walletRef = db.doc(`users/${auth.uid}`);
      const wallet = await tx.get(walletRef);
      if (!wallet.exists) throw new HttpsError("failed-precondition", "Finish setting up your MailMart profile first.");
      const balance = Number(wallet.data().balance || 0);
      if (!Number.isFinite(balance) || balance < charge) throw new HttpsError("failed-precondition", `You need ${new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(charge)} available in your wallet.`);
      const balanceAfter = Math.round((balance - charge + Number.EPSILON) * 100) / 100;
      tx.update(walletRef, { balance: balanceAfter, updatedAt: FieldValue.serverTimestamp() });
      tx.create(orderRef, orderData);
      tx.create(db.doc(`transactions/vtu_${digest}`), {
        type: "vtu_purchase", direction: "debit", status: "processing", uid: auth.uid,
        email: String(auth.token.email || ""), amount: charge, balanceAfter,
        vtuOrderId: digest, reference: `${service.displayName} · ${productName}`,
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
      });
    });
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error("Could not reserve MailMart wallet balance:", error.message);
    throw new HttpsError("internal", "Could not safely reserve your wallet balance. No order was sent to GSUBZ.");
  }

  if (existingOrder) {
    // A replay can race the original provider call. Never ask GSUBZ to verify
    // or resend from this path; only the explicit order-status action checks it.
    return safeOrder({ id: orderRef.id, ...existingOrder });
  }

  const fields = {
    api: apiKey(), serviceID, phone, requestID: orderData.requestID,
    amount: ["data", "tv"].includes(service.kind) ? "" : String(charge)
  };
  if (service.kind === "data") fields.plan = String(plan.value);
  if (service.kind === "tv") {
    fields.variation_code = String(plan.value);
    fields.customerID = billersCode;
  }
  if (service.kind === "electricity") {
    fields.customerID = billersCode;
    fields.variation_code = meterType;
  }

  try {
    const provider = await gsubz("/api/pay/", { method: "POST", fields, authenticated: true, timeoutMs: 70000 });
    const outcome = providerOutcome(provider);
    if (outcome === "successful") await settleSuccessful(orderRef, provider);
    else if (outcome === "failed") await settleFailed(orderRef, provider);
    else return await reconcile(orderRef, orderData.requestID);
  } catch (error) {
    console.error("GSUBZ purchase response was inconclusive; verifying before any retry:", error.message);
    return await reconcile(orderRef, orderData.requestID);
  }
  const finalOrder = await orderRef.get();
  return safeOrder({ id: orderRef.id, ...finalOrder.data() });
});

exports.checkVtuOrder = onCall({ secrets: [GSUBZ_API_KEY], timeoutSeconds: 35 }, async (request) => {
  const auth = requireCustomer(request);
  const id = String(request.data?.orderId || "");
  if (!/^[a-f0-9]{40}$/.test(id)) throw new HttpsError("invalid-argument", "Invalid VTU order reference.");
  const orderRef = db.doc(`vtuOrders/${id}`);
  const snapshot = await orderRef.get();
  if (!snapshot.exists || snapshot.data().uid !== auth.uid) throw new HttpsError("not-found", "VTU order not found.");
  const order = snapshot.data();
  if (order.status !== "processing" && !(order.status === "completed" && order.kind === "electricity" && !order.token)) {
    return safeOrder({ id, ...order });
  }
  return reconcile(orderRef, order.requestID);
});
