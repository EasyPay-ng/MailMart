// admin-users.html: every member profile, what they registered with, and their
// wallet ledger. Read-only — firestore.rules already limits these reads to
// administrators, and money is still moved from the Wallet Admin screen.

import {
  auth, db, doc, getDoc, collection, query, where, onSnapshot, onAuthStateChanged, signOut,
  firestoreErrorHtml
} from "./firebase.js";
import { adminStatus, showAccessCheckFailure } from "./admin.js";
import { formatNaira, formatDate, describeTransaction, TX_LABELS, TRANSACTIONS } from "./wallet.js";
import { REFERRAL_STATUS } from "./referral-rewards.js";
import {
  toMillis, sortNewestFirst, displayNameOf, filterUsers, sortUsers, summarizeLedger, csvCell,
  safeImageSrc, extraFields
} from "./user-directory.js";

const USERS_PER_PAGE = 100;
const TX_PER_PAGE = 100;

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let started = false;
let users = [];
let usersReady = false;
let userLimit = USERS_PER_PAGE;
let listScroll = 0;         // where the page was before a profile was opened

let selectedUid = "";
let selection = 0;          // bumps on every change, so late replies are dropped
let stopLedger = null;
let ledger = null;          // null while loading
let ledgerError = null;
let txLimit = TX_PER_PAGE;
let related = {};           // kyc / referral / affiliate: undefined while loading

onAuthStateChanged(auth, async (user) => {
  if (!user) { location.href = "login.html"; return; }
  const access = await adminStatus(user);
  if (!access.isAdmin) {
    if (access.error) return showAccessCheckFailure(access.error);
    location.href = "dashboard.html";
    return;
  }
  start();
});

$("logoutBtn").addEventListener("click", async () => {
  try { await signOut(auth); } catch (error) { console.error(error); }
  location.href = "login.html";
});

function start() {
  if (started) return;
  started = true;
  $("loadingScreen").hidden = true;
  $("app").hidden = false;

  onSnapshot(collection(db, "users"), (snap) => {
    users = snap.docs.map((d) => ({ ...d.data(), id: d.id, uid: d.id }));
    usersReady = true;
    renderStats();
    renderList();
    renderProfile();
    renderLedger();
  }, (error) => {
    console.error("Could not load users:", error);
    $("userCount").textContent = "";
    $("userList").innerHTML = `<div class="empty">${firestoreErrorHtml(error, "the user list")}</div>`;
  });

  window.addEventListener("hashchange", () => select(uidFromHash()));
  select(uidFromHash());
}

/* ------------------------------------------------------------------ */
/* the list                                                            */
/* ------------------------------------------------------------------ */
function renderStats() {
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  $("statUsers").textContent = users.length.toLocaleString("en-NG");
  $("statNew").textContent = users.filter((u) => toMillis(u.createdAt) >= weekAgo).length.toLocaleString("en-NG");
  $("statSellers").textContent = users.filter((u) => u.isSeller === true).length.toLocaleString("en-NG");
  $("statBalances").textContent = formatNaira(users.reduce((sum, u) => sum + (Number(u.balance) || 0), 0));
}

function shortDate(value) {
  const time = toMillis(value);
  return time ? new Date(time).toLocaleDateString("en-NG", { day: "2-digit", month: "short", year: "numeric" }) : "—";
}

function avatar(user, size = "") {
  const photo = safeImageSrc(user.photoURL);
  if (photo) return `<img class="au-avatar ${size}" src="${esc(photo)}" alt="" loading="lazy" referrerpolicy="no-referrer">`;
  const initials = displayNameOf(user).split(/\s+/).slice(0, 2).map((part) => part.charAt(0)).join("").toUpperCase();
  return `<span class="au-avatar ${size}" aria-hidden="true">${esc(initials)}</span>`;
}

function renderList() {
  if (!usersReady) return;
  const rows = sortUsers(
    filterUsers(users, { term: $("userSearch").value, role: $("userFilter").value }),
    $("userSort").value
  );
  $("userCount").textContent = rows.length === users.length
    ? `${users.length} ${users.length === 1 ? "user" : "users"}`
    : `${rows.length} of ${users.length} users`;
  $("userList").innerHTML = rows.slice(0, userLimit).map((u) => `
    <button type="button" class="au-user${u.uid === selectedUid ? " selected" : ""}" data-uid="${esc(u.uid)}"
      ${u.uid === selectedUid ? 'aria-current="true"' : ""}>
      ${avatar(u)}
      <span class="au-user-body">
        <b>${esc(displayNameOf(u))}</b>
        <span class="meta">${esc(u.email || u.phone || u.uid)}</span>
        <span class="meta">Joined ${esc(shortDate(u.createdAt))}</span>
      </span>
      <span class="au-user-bal">${esc(formatNaira(u.balance))}</span>
    </button>`).join("") || '<div class="empty"><p>No user matches that search.</p></div>';
  $("moreUsers").hidden = rows.length <= userLimit;
}

for (const [id, event] of [["userSearch", "input"], ["userFilter", "change"], ["userSort", "change"]]) {
  $(id).addEventListener(event, () => { userLimit = USERS_PER_PAGE; renderList(); });
}
$("moreUsers").addEventListener("click", () => { userLimit += USERS_PER_PAGE; renderList(); });
$("userList").addEventListener("click", (event) => {
  const row = event.target.closest("button[data-uid]");
  if (row) location.hash = userHash(row.dataset.uid);
});

/* ------------------------------------------------------------------ */
/* choosing a user — kept in the address bar so Back works             */
/* ------------------------------------------------------------------ */
function userHash(uid) {
  return "#user=" + encodeURIComponent(uid);
}

function uidFromHash() {
  const match = location.hash.match(/^#user=([^&]+)$/);
  if (!match) return "";
  try {
    const uid = decodeURIComponent(match[1]);
    return uid.includes("/") ? "" : uid;
  } catch { return ""; }
}

$("backToList").addEventListener("click", () => {
  history.pushState(null, "", location.pathname + location.search);
  select("");
});

function markSelected() {
  // Update in place: re-rendering the list would drop keyboard focus.
  for (const row of $("userList").querySelectorAll("button[data-uid]")) {
    const current = row.dataset.uid === selectedUid;
    row.classList.toggle("selected", current);
    if (current) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
  }
}

function select(uid) {
  if (uid === selectedUid) return;
  if (!selectedUid) listScroll = window.scrollY;
  selectedUid = uid;
  const current = ++selection;
  stopLedger?.();
  stopLedger = null;
  ledger = null;
  ledgerError = null;
  txLimit = TX_PER_PAGE;
  related = {};
  for (const id of ["txSearch", "txType", "txStatus"]) $(id).value = "";

  $("app").classList.toggle("has-selection", Boolean(uid));
  $("noSelection").hidden = Boolean(uid);
  $("detail").hidden = !uid;
  markSelected();
  if (!uid) { window.scrollTo(0, listScroll); return; }

  renderProfile();
  renderKyc();
  renderLedger();
  loadRelated("kyc", "kyc", current);
  loadRelated("referral", "referrals", current);
  loadRelated("affiliate", "affiliateApplications", current);

  // Filtering on uid alone needs no composite index; newest-first is sorted here.
  stopLedger = onSnapshot(query(collection(db, TRANSACTIONS), where("uid", "==", uid)), (snap) => {
    if (current !== selection) return;
    ledger = sortNewestFirst(snap.docs.map((d) => ({ ...d.data(), id: d.id })));
    ledgerError = null;
    renderLedger();
  }, (error) => {
    if (current !== selection) return;
    console.error("Could not load this user's transactions:", error);
    ledgerError = error;
    renderLedger();
  });

  const top = $("detail").getBoundingClientRect().top;
  if (top < 0) window.scrollBy(0, top - 12);
}

async function loadRelated(key, collectionName, current) {
  let value;
  try {
    const snap = await getDoc(doc(db, collectionName, selectedUid));
    value = snap.exists() ? snap.data() : null;
  } catch (error) {
    console.error(`Could not load ${collectionName}:`, error);
    value = { loadError: error };
  }
  if (current !== selection) return;
  related[key] = value;
  if (key === "kyc") renderKyc();
  else renderProfile();
}

/* ------------------------------------------------------------------ */
/* profile and registration details                                    */
/* ------------------------------------------------------------------ */
function field(label, html, wide = false) {
  return `<div class="kv${wide ? " wide" : ""}"><dt class="muted">${esc(label)}</dt><dd>${html || "—"}</dd></div>`;
}

function userLink(uid) {
  const other = users.find((u) => u.uid === uid);
  return `<a href="${userHash(uid)}">${esc(other ? displayNameOf(other) : uid)}</a>`;
}

function phoneLink(phone) {
  return phone ? `<a href="tel:${esc(String(phone).replace(/[^\d+]/g, ""))}">${esc(phone)}</a>` : "";
}

function relatedText(key, render, none) {
  const value = related[key];
  if (value === undefined) return "Loading…";
  if (value?.loadError) return "Could not be loaded";
  return value ? render(value) : none;
}

function extraValue(value) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value?.toDate === "function") return formatDate(value);
  if (value && typeof value === "object") return JSON.stringify(value);
  return String(value ?? "");
}

function renderProfile() {
  if (!selectedUid) return;
  const u = users.find((row) => row.uid === selectedUid);
  $("regCard").hidden = !u;
  if (!u) {
    $("profileHead").innerHTML = usersReady
      ? `<div class="empty"><div class="big">No profile found</div><p>There is no profile for user ID ${esc(selectedUid)}.</p></div>`
      : '<p class="hint">Loading profile…</p>';
    return;
  }

  // The pill classes are borrowed for their colours.
  const roles = [
    u.isAdmin === true && '<span class="status shipped">Admin</span>',
    u.isSubAdmin === true && '<span class="status pending">Sub-admin</span>',
    u.isSeller === true && '<span class="status approved">Seller</span>'
  ].filter(Boolean).join("");

  $("profileHead").innerHTML = `
    <div class="au-head">
      ${avatar(u, "large")}
      <div class="who">
        <h2>${esc(displayNameOf(u))}</h2>
        <div class="meta">${esc(u.email || "No email on file")}${u.phone ? " · " + esc(u.phone) : ""}</div>
        ${roles}
      </div>
    </div>`;

  const invitees = users.filter((row) => row.referredBy === u.uid);
  const inviteeList = invitees.slice(0, 30).map((row) => userLink(row.uid)).join(", ")
    + (invitees.length > 30 ? ` and ${invitees.length - 30} more` : "");

  $("regDetails").innerHTML = [
    field("Full name", esc(u.displayName)),
    field("Username", esc(u.username)),
    field("Email", u.email ? `<a href="mailto:${esc(encodeURIComponent(u.email).replace("%40", "@"))}">${esc(u.email)}</a>` : ""),
    field("Phone", phoneLink(u.phone)),
    field("Date registered", esc(formatDate(u.createdAt))),
    field("Profile last updated", esc(formatDate(u.updatedAt))),
    field("Account status", esc(u.status)),
    field("Wallet balance", esc(formatNaira(u.balance))),
    field("User ID", esc(u.uid)),
    field("Referral code", esc(u.referralCode)),
    field("Invited by", u.referredBy ? userLink(u.referredBy) : "Signed up without an invitation"),
    u.referredBy ? field("Referral check", relatedText("referral", (r) => [
      esc(REFERRAL_STATUS[r.status] || "Unverified"),
      r.verifiedAt ? `email verified ${esc(formatDate(r.verifiedAt))}` : "email not verified",
      r.riskReason ? `risk: ${esc(r.riskReason)}` : "",
      r.reviewReason ? esc(r.reviewReason) : ""
    ].filter(Boolean).join(" · "), "No referral record")) : "",
    field("Affiliate application", relatedText("affiliate", (a) => esc(a.status), "Never applied")),
    field(`People invited (${invitees.length})`, inviteeList || "None yet", invitees.length > 3),
    ...extraFields(u).map(([key, value]) => field(key, esc(extraValue(value))))
  ].join("");
}

function renderKyc() {
  if (!selectedUid) return;
  const k = related.kyc;
  const box = $("kycDetails");
  if (k === undefined) { box.innerHTML = '<p class="hint">Loading…</p>'; return; }
  if (k?.loadError) { box.innerHTML = `<div class="empty">${firestoreErrorHtml(k.loadError, "the seller verification")}</div>`; return; }
  if (!k) { box.innerHTML = '<p class="hint">This user has not applied to become a seller.</p>'; return; }

  const photo = safeImageSrc(k.idImage);
  box.innerHTML = `<dl class="au-grid">${[
    field("Status", `<span class="status ${esc(k.status)}">${esc(k.status)}</span>`),
    field("Name on ID", esc(k.fullName)),
    field("Phone", phoneLink(k.phone)),
    field("State", esc(k.state)),
    field("Local government", esc(k.lga)),
    field("Street address", esc(k.street)),
    field("ID type", esc(k.idType)),
    field("Submitted", esc(formatDate(k.createdAt))),
    k.reviewedBy ? field("Reviewed by", `${esc(k.reviewedBy)} · ${esc(formatDate(k.reviewedAt))}`) : "",
    k.rejectionReason ? field("Rejection reason", esc(k.rejectionReason), true) : "",
    photo ? field("ID photo", `<button type="button" class="au-id-photo" data-kyc-photo><img src="${esc(photo)}" alt="ID photo, open larger"></button>`, true) : ""
  ].join("")}</dl>`;
}

/* ------------------------------------------------------------------ */
/* transactions                                                        */
/* ------------------------------------------------------------------ */
function fillSelect(select, allLabel, values, labelFor) {
  const chosen = select.value;
  select.innerHTML = `<option value="">${allLabel}</option>` + [...new Set(values.filter(Boolean))]
    .map((value) => [value, labelFor(value)])
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join("");
  select.value = chosen;
  if (select.selectedIndex < 0) select.value = "";
}

function summaryTile(label, value, tone = "") {
  return `<div class="stat"><div class="k">${label}</div><div class="v ${tone}">${esc(value)}</div></div>`;
}

function transactionRow(tx) {
  const credit = tx.direction === "credit";
  const { label, detail } = describeTransaction(tx);
  const lines = [
    `${formatDate(tx.createdAt)}${typeof tx.balanceAfter === "number" ? ` · Balance after ${formatNaira(tx.balanceAfter)}` : ""}`,
    tx.accountName ? `Account name: ${tx.accountName}` : "",
    tx.rejectionReason ? `Reason: ${tx.rejectionReason}` : "",
    tx.reviewedBy ? `Reviewed by ${tx.reviewedBy} · ${formatDate(tx.reviewedAt)}` : "",
    `Transaction ID: ${tx.id}`
  ].filter(Boolean);
  const receipt = safeImageSrc(tx.proofImage)
    ? `<button type="button" class="btn small ghost" data-receipt="${esc(tx.id)}">View receipt</button>` : "";
  return `
    <article class="tx">
      <div class="body">
        <b>${esc(label)}</b><span class="status ${esc(tx.status)}">${esc(tx.status)}</span>
        ${detail ? `<div class="d">${esc(detail)}</div>` : ""}
        ${lines.map((line) => `<div class="meta">${esc(line)}</div>`).join("")}
        ${receipt}
      </div>
      <div class="a ${credit ? "credit" : "debit"}">${credit ? "+" : "−"}${esc(formatNaira(tx.amount))}</div>
    </article>`;
}

function filteredLedger() {
  const term = $("txSearch").value.trim().toLowerCase();
  const type = $("txType").value;
  const status = $("txStatus").value;
  return (ledger || []).filter((tx) => {
    if (type && tx.type !== type) return false;
    if (status && tx.status !== status) return false;
    if (!term) return true;
    const { label, detail } = describeTransaction(tx);
    return [tx.id, tx.reference, label, detail, tx.accountName, tx.accountNumber, tx.bankName,
      tx.depositorName, tx.bankUsed, tx.rejectionReason]
      .join(" ").toLowerCase().includes(term);
  });
}

function renderLedger() {
  if (!selectedUid) return;
  if (ledgerError || ledger === null) {
    $("ledgerSummary").innerHTML = "";
    $("txCount").textContent = "";
    $("exportTx").hidden = true;
    $("moreTx").hidden = true;
    $("txList").innerHTML = ledgerError
      ? `<div class="empty">${firestoreErrorHtml(ledgerError, "this user's transactions")}</div>`
      : '<p class="hint">Loading transactions…</p>';
    return;
  }

  const totals = summarizeLedger(ledger);
  const profile = users.find((row) => row.uid === selectedUid);
  $("ledgerSummary").innerHTML = [
    summaryTile("Money in", formatNaira(totals.moneyIn), "green"),
    summaryTile("Money out", formatNaira(totals.moneyOut), "cyan"),
    summaryTile("Pending", String(totals.pending), "amber"),
    summaryTile("Balance now", profile ? formatNaira(profile.balance) : "—")
  ].join("");

  fillSelect($("txType"), "All types", ledger.map((tx) => tx.type), (type) => TX_LABELS[type] || type);
  fillSelect($("txStatus"), "All statuses", ledger.map((tx) => tx.status),
    (status) => status.charAt(0).toUpperCase() + status.slice(1));

  const rows = filteredLedger();
  $("exportTx").hidden = !rows.length;
  $("txCount").textContent = ledger.length
    ? `${rows.length} of ${ledger.length} ${ledger.length === 1 ? "transaction" : "transactions"}, newest first`
    : "";
  $("txList").innerHTML = rows.slice(0, txLimit).map(transactionRow).join("")
    || `<div class="empty"><p>${ledger.length ? "No transaction matches these filters." : "This user has no transactions yet."}</p></div>`;
  $("moreTx").hidden = rows.length <= txLimit;
}

for (const [id, event] of [["txSearch", "input"], ["txType", "change"], ["txStatus", "change"]]) {
  $(id).addEventListener(event, () => { txLimit = TX_PER_PAGE; renderLedger(); });
}
$("moreTx").addEventListener("click", () => { txLimit += TX_PER_PAGE; renderLedger(); });

// Exports exactly what the filters show, including rows behind "Show more".
$("exportTx").addEventListener("click", () => {
  const rows = filteredLedger();
  if (!rows.length) return;
  const headings = ["Date", "Type", "Detail", "Direction", "Amount", "Status", "Balance after",
    "Account name", "Reviewed by", "Reason", "Transaction ID"];
  const lines = [headings, ...rows.map((tx) => {
    const { label, detail } = describeTransaction(tx);
    return [formatDate(tx.createdAt), label, detail, tx.direction, tx.amount, tx.status, tx.balanceAfter,
      tx.accountName, tx.reviewedBy, tx.rejectionReason, tx.id];
  })].map((cells) => cells.map(csvCell).join(","));

  const profile = users.find((row) => row.uid === selectedUid);
  const who = String(profile?.username || selectedUid).replace(/[^a-z0-9_-]+/gi, "-");
  // The byte-order mark makes Excel read the file as UTF-8.
  const url = URL.createObjectURL(new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `mailmart-${who}-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
});

/* ------------------------------------------------------------------ */
/* receipts and ID photos, full size                                   */
/* ------------------------------------------------------------------ */
function showImage(src, description) {
  if (!src) return;
  $("imageModalImg").src = src;
  $("imageModalImg").alt = description;
  $("imageModal").classList.add("open");
  $("imageModal").focus();
}

function closeImage() {
  $("imageModal").classList.remove("open");
}

$("txList").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-receipt]");
  if (!button) return;
  const tx = ledger?.find((row) => row.id === button.dataset.receipt);
  showImage(safeImageSrc(tx?.proofImage), "Proof of payment");
});
$("kycDetails").addEventListener("click", (event) => {
  if (event.target.closest("button[data-kyc-photo]")) showImage(safeImageSrc(related.kyc?.idImage), "ID photo");
});
$("imageModal").addEventListener("click", closeImage);
document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeImage(); });
