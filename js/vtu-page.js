import {
  app, auth, db, doc, collection, query, where, onSnapshot, onAuthStateChanged,
  getFunctions, httpsCallable, firestoreErrorHtml
} from "./firebase.js";
import { ensureUserProfile } from "./account.js";
import { formatNaira, formatDate } from "./wallet.js";

const $ = (id) => document.getElementById(id);
const functions = getFunctions(app, "us-central1");
const callable = (name) => httpsCallable(functions, name);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const labels = { airtime: "Airtime", data: "Mobile data", electricity: "Electricity", tv: "Cable TV" };
let services = [], plans = [], orders = [], busy = false, verifying = false, catalogBusy = false;
let verifiedNumberKey = "", lastPurchaseAttempt = null;
let stopOrders = null;
function showMessage(text, kind = "info") { $("pageMsg").innerHTML = `<div class="notice ${kind}">${esc(text)}</div>`; }
function selectedService() { return services.find((s) => s.serviceID === $("service").value) || null; }
function customerNumberKey() { return [$("service").value, $("billersCode").value.trim(), $("meterType").value].join("|"); }
function updateVerificationState() {
  const valid = verifiedNumberKey && verifiedNumberKey === customerNumberKey();
  $("verifiedCustomer").hidden = !valid;
  $("confirmRow").hidden = !valid;
  if (!valid) $("confirmCustomer").checked = false;
  $("verifyButton").disabled = verifying || !$("service").value || !$("billersCode").value.trim();
}
function renderPrice() {
  const service = selectedService();
  const plan = plans.find((item) => item.value === $("plan").value);
  let quote = null;
  if (service?.kind === "airtime" || service?.kind === "electricity") {
    const amount = Number($("amount").value);
    if (Number.isFinite(amount) && amount >= 100) quote = Math.round(amount * 100) / 100;
  } else if (plan) quote = plan.customerPrice;
  $("pricePreview").hidden = !quote;
  $("priceValue").textContent = quote ? formatNaira(quote) : "—";
  if (service?.kind === "airtime") $("amountHint").textContent = "Minimum ₦100. The recipient receives the amount entered.";
  if (service?.kind === "electricity") $("amountHint").textContent = "Enter the amount to pay (minimum ₦100). The final amount is confirmed live before charge.";
  if (service?.kind === "data" || service?.kind === "tv") {
    $("planPrice").textContent = plan ? `Live MailMart wallet charge: ${formatNaira(plan.customerPrice)}.` : "Prices are refreshed from GSUBZ when a provider is selected.";
  }
  const needsVerified = service && ["tv", "electricity"].includes(service.kind);
  const verified = !needsVerified || (verifiedNumberKey && verifiedNumberKey === customerNumberKey() && $("confirmCustomer").checked);
  const targetReady = service && $("phone").value.trim();
  const productReady = service?.kind === "airtime" || service?.kind === "electricity" ? Boolean(quote) : ["data", "tv"].includes(service?.kind) && Boolean(plan);
  $("purchaseButton").disabled = busy || !service || !targetReady || !productReady || !verified;
  $("purchaseButton").textContent = busy ? "Processing securely…" : (service ? `Pay ${quote ? formatNaira(quote) : "with wallet"}` : "Choose a service");
}
function renderServices() {
  const category = $("category").value;
  const matches = services.filter((service) => service.category === category);
  $("service").disabled = !matches.length;
  $("service").innerHTML = '<option value="">Choose a provider</option>' + matches.map((service) => `<option value="${esc(service.serviceID)}">${esc(service.displayName)}</option>`).join("");
  resetProductFields();
}
function resetProductFields() {
  plans = []; verifiedNumberKey = "";
  $("plan").innerHTML = '<option value="">Choose a provider first</option>';
  $("plan").disabled = true;
  $("planField").hidden = true;
  $("amountField").hidden = true;
  $("billersField").hidden = true;
  $("meterTypeField").hidden = true;
  $("verifyArea").hidden = true;
  $("verifiedCustomer").hidden = true;
  $("confirmRow").hidden = true;
  $("confirmCustomer").checked = false;
  $("pricePreview").hidden = true;
  renderPrice();
}
async function loadPlans(service) {
  plans = [];
  $("planField").hidden = false;
  $("plan").disabled = true;
  $("plan").innerHTML = '<option value="">Loading current plans…</option>';
  try {
    const result = await callable("getVtuPlans")({ serviceID: service.serviceID });
    if ($("service").value !== service.serviceID) return;
    plans = Array.isArray(result.data?.plans) ? result.data.plans : [];
    $("plan").innerHTML = '<option value="">Choose a plan</option>' + plans.map((p) => `<option value="${esc(p.value)}">${esc(p.name)} · ${esc(formatNaira(p.customerPrice))}</option>`).join("");
    $("plan").disabled = !plans.length;
    if (!plans.length) showMessage("No plans are available for that provider right now.", "warn");
  } catch (error) {
    $("plan").innerHTML = '<option value="">Plans unavailable</option>';
    showMessage(error.message || "Could not load current plans.", "bad");
  }
  renderPrice();
}
function configureService() {
  const service = selectedService();
  plans = []; verifiedNumberKey = "";
  $("planField").hidden = true;
  $("amountField").hidden = true;
  $("billersField").hidden = true;
  $("meterTypeField").hidden = true;
  $("verifyArea").hidden = true;
  $("confirmCustomer").checked = false;
  $("verifiedCustomer").hidden = true;
  if (!service) { renderPrice(); return; }
  if (["data", "tv"].includes(service.kind)) void loadPlans(service);
  if (["airtime", "electricity"].includes(service.kind)) $("amountField").hidden = false;
  if (["tv", "electricity"].includes(service.kind)) {
    $("billersField").hidden = false;
    $("verifyArea").hidden = false;
    $("billersLabel").textContent = service.kind === "tv" ? "Decoder smartcard / IUC number" : "Electricity meter number";
    $("meterTypeField").hidden = service.kind !== "electricity";
    $("billersCode").placeholder = service.kind === "tv" ? "Enter smartcard or IUC number" : "Enter meter number";
  }
  renderPrice(); updateVerificationState();
}
function displayTime(value) {
  if (!value) return "";
  const date = value?.toDate ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? "" : formatDate(date);
}
function renderOrders() {
  const items = [...orders].sort((a, b) => {
    const time = (x) => x.createdAt?.toMillis ? x.createdAt.toMillis() : new Date(x.createdAt || 0).getTime();
    return time(b) - time(a);
  });
  $("orderHistory").innerHTML = items.length ? items.slice(0, 30).map((order) => {
    const status = String(order.status || "processing");
    const note = order.message ? `<p>${esc(order.message)}</p>` : "";
    const token = order.token ? `<p><strong>Electricity token:</strong> ${esc(order.token)}</p>` : "";
    const ref = order.providerReference ? `<p>Provider reference: ${esc(order.providerReference)}</p>` : "";
    const canCheck = status === "processing" || (status === "completed" && order.kind === "electricity" && !order.token);
    const check = canCheck ? `<button class="btn small ghost" data-check-order="${esc(order.id)}">Check status</button>` : "";
    return `<article class="vtu-order"><div class="vtu-order-head"><div><h4>${esc(order.serviceName || "VTU purchase")} · ${esc(order.productName || "Purchase")}</h4><p>${esc(formatNaira(order.amount))} · ${esc(order.phone || "")}${order.customerName ? ` · Verified for ${esc(order.customerName)}` : ""} · ${esc(displayTime(order.createdAt))}</p></div><span class="vtu-status ${esc(status)}">${esc(status === "completed" ? "Completed" : status === "refunded" ? "Refunded" : "Checking")}</span></div>${note}${token}${ref}${check}</article>`;
  }).join("") : '<div class="empty"><p>No airtime or bill purchases yet.</p></div>';
}
function randomKey() {
  if (crypto.randomUUID) return crypto.randomUUID().replaceAll("-", "");
  const bytes = new Uint8Array(24); crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function idempotencyKeyFor(orderInput) {
  const fingerprint = JSON.stringify(orderInput);
  if (!lastPurchaseAttempt || lastPurchaseAttempt.fingerprint !== fingerprint) {
    lastPurchaseAttempt = { fingerprint, key: randomKey() };
  }
  return lastPurchaseAttempt.key;
}
function catalogErrorMessage(error) {
  const code = String(error?.code || "").replace(/^functions\//, "");
  if (code === "not-found") return "MailMart’s GSubz backend function isn’t deployed yet. Ask an administrator to deploy Firebase Functions and configure the GSUBZ_API_KEY secret. No wallet funds were charged.";
  if (code === "unauthenticated") return "Your sign-in expired. Sign in again to load GSubz services.";
  if (code === "failed-precondition") return error.message || "Verify your email before using GSubz services.";
  if (["unavailable", "deadline-exceeded", "internal"].includes(code)) return "Could not reach the GSubz service right now. The backend may be unavailable or not fully configured. No wallet funds were charged. Try again shortly.";
  return `${error?.message || "Could not load GSubz services."} No wallet funds were charged.`;
}
async function loadCatalog() {
  if (catalogBusy) return;
  catalogBusy = true;
  $("retryCatalog").hidden = true;
  $("category").disabled = true;
  $("category").innerHTML = '<option value="">Loading services…</option>';
  $("service").disabled = true;
  $("service").innerHTML = '<option value="">Choose a category first</option>';
  $("pageMsg").textContent = "";
  try {
    const result = await callable("getVtuCatalog")();
    services = Array.isArray(result.data?.services) ? result.data.services : [];
    const categories = [...new Set(services.map((service) => service.category))];
    $("category").innerHTML = '<option value="">Choose a service</option>' + categories.map((category) => `<option value="${esc(category)}">${esc(labels[category] || category)}</option>`).join("");
    $("category").disabled = !categories.length;
    if (!categories.length) {
      showMessage("No airtime, data, electricity, or cable providers are available right now.", "warn");
      $("retryCatalog").hidden = false;
    }
  } catch (error) {
    services = [];
    $("category").innerHTML = '<option value="">Services unavailable</option>';
    $("service").innerHTML = '<option value="">Services unavailable</option>';
    $("purchaseButton").disabled = true;
    $("purchaseButton").textContent = "Services unavailable";
    showMessage(catalogErrorMessage(error), "warn");
    $("retryCatalog").hidden = false;
  } finally {
    catalogBusy = false;
  }
}
onAuthStateChanged(auth, async (user) => {
  if (!user) { location.href = "login.html"; return; }
  try {
    await ensureUserProfile(user);
    $("loadingScreen").hidden = true; $("app").hidden = false;
    onSnapshot(doc(db, "users", user.uid), (snap) => {
      $("walletBalance").textContent = snap.exists() ? formatNaira(snap.data().balance) : "Unavailable";
    }, () => { $("walletBalance").textContent = "Unavailable"; });
    stopOrders?.();
    stopOrders = onSnapshot(query(collection(db, "vtuOrders"), where("uid", "==", user.uid)), (snapshot) => {
      orders = snapshot.docs.map((item) => ({ id: item.id, ...item.data() })); renderOrders();
    }, (error) => { $("orderHistory").innerHTML = firestoreErrorHtml(error, "your VTU purchases"); });
    await loadCatalog();
  } catch (error) {
    $("loadingScreen").innerHTML = `<div class="empty">${firestoreErrorHtml(error, "your MailMart profile")}</div>`;
  }
});
$("retryCatalog").addEventListener("click", () => { void loadCatalog(); });

$("category").addEventListener("change", renderServices);
$("service").addEventListener("change", configureService);
["plan", "amount", "phone", "billersCode", "meterType", "confirmCustomer"].forEach((id) => $(id).addEventListener("input", () => { if (id === "billersCode" || id === "meterType") updateVerificationState(); renderPrice(); }));
$("meterType").addEventListener("change", () => { verifiedNumberKey = ""; updateVerificationState(); renderPrice(); });
$("verifyButton").addEventListener("click", async () => {
  const service = selectedService(); if (!service || verifying) return;
  verifying = true; $("verifyButton").textContent = "Verifying…"; updateVerificationState();
  try {
    const result = await callable("verifyVtuCustomer")({
      serviceID: service.serviceID, billersCode: $("billersCode").value.trim(),
      meterType: service.kind === "electricity" ? $("meterType").value : ""
    });
    verifiedNumberKey = customerNumberKey();
    $("verifiedCustomer").textContent = `Registered customer: ${result.data.customerName}${result.data.address ? ` · ${result.data.address}` : ""}`;
    updateVerificationState();
  } catch (error) {
    verifiedNumberKey = ""; $("verifiedCustomer").hidden = true;
    showMessage(error.message || "Could not verify the customer number.", "bad");
  } finally { verifying = false; $("verifyButton").textContent = "Verify customer number"; updateVerificationState(); renderPrice(); }
});
$("purchaseForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const service = selectedService(); if (!service || busy) return;
  busy = true; renderPrice(); $("pageMsg").textContent = "";
  try {
    const data = {
      serviceID: service.serviceID, phone: $("phone").value.trim()
    };
    if (service.kind === "airtime" || service.kind === "electricity") data.amount = Number($("amount").value);
    if (service.kind === "data" || service.kind === "tv") {
      const selectedPlan = plans.find((item) => item.value === $("plan").value);
      data.planValue = $("plan").value;
      if (selectedPlan) data.expectedAmount = selectedPlan.customerPrice;
    }
    if (service.kind === "tv" || service.kind === "electricity") {
      data.billersCode = $("billersCode").value.trim();
      data.meterType = service.kind === "electricity" ? $("meterType").value : "";
      data.confirmCustomer = Boolean(verifiedNumberKey === customerNumberKey() && $("confirmCustomer").checked);
    }
    data.idempotencyKey = idempotencyKeyFor(data);
    const result = await callable("purchaseVtu")(data);
    const order = result.data || {};
    if (lastPurchaseAttempt && order.id) lastPurchaseAttempt.orderId = order.id;
    if (order.status === "completed") { lastPurchaseAttempt = null; showMessage(`Purchase complete. ${order.message || "Your service has been delivered."}`, "good"); }
    else if (order.status === "refunded") { lastPurchaseAttempt = null; showMessage(`The provider could not complete that purchase; your MailMart wallet was refunded. ${order.message || ""}`, "warn"); }
    else showMessage("Your order is being checked with GSUBZ. Your wallet funds are reserved; please use Check status below rather than submitting another order.", "info");
    if (service.kind === "airtime" || service.kind === "data") { $("phone").value = ""; }
  } catch (error) {
    showMessage(error.message || "Could not submit the purchase. Please check your wallet and try again.", "bad");
  } finally { busy = false; renderPrice(); }
});
$("orderHistory").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-check-order]"); if (!button) return;
  button.disabled = true; button.textContent = "Checking…";
  try {
    const result = await callable("checkVtuOrder")({ orderId: button.dataset.checkOrder });
    const order = result.data || {};
    if (["completed", "refunded"].includes(order.status) && lastPurchaseAttempt?.orderId === order.id) lastPurchaseAttempt = null;
    if (order.status === "completed") showMessage(`Purchase complete. ${order.message || "Your service has been delivered."}`, "good");
    else if (order.status === "refunded") showMessage("GSUBZ could not complete the order. The reserved wallet amount has been refunded.", "warn");
    else showMessage("GSUBZ has not confirmed the final result yet. Your funds remain reserved; check again shortly.", "info");
  } catch (error) { showMessage(error.message || "Could not check this order yet.", "bad"); }
  finally { button.disabled = false; button.textContent = "Check status"; }
});
