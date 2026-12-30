// Wallet: balances, deposits, withdrawals and the transaction ledger.
//
// Money moves in two steps on purpose:
//   1. the owner raises a *pending* request (deposit or withdrawal);
//   2. an administrator settles it, which is the only thing that moves funds.
// The one other way funds move is an approved email sale: an administrator
// pays it from Sales Review, or the desk account holding that mail pays it
// from the mail desk. Both go through payEmailSale() below, and the rules tie
// the desk's credit to the mail it is holding.
//
// Step 2 runs inside runTransaction() so the ledger entry and the balance
// update either both land or neither does — a half-applied transfer is the
// one outcome a wallet must never produce.

import {
  auth,
  db,
  doc,
  getDoc,
  getDocs,
  setDoc,
  collection,
  addDoc,
  updateDoc,
  query,
  where,
  orderBy,
  onSnapshot,
  increment,
  serverTimestamp,
  runTransaction
} from "./firebase.js";
import { bankCodeFor } from "./data/nigeria.js";
import { SALES } from "./emaildesk.js";
import { prepareEmailReferralReward } from "./referrals.js";
import { prepareLifetimeReferral } from "./referral-rewards.js";

export const SETTINGS_ID = "platform";
export const MARKETPLACE_BANNERS_SETTINGS_ID = "marketplaceBanners";
export const DASHBOARD_BANNERS_SETTINGS_ID = "dashboardBanners";
export const TRANSACTIONS = "transactions";

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

export function formatNaira(amount) {
  const n = Number(amount) || 0;
  return (
    "₦" +
    n.toLocaleString("en-NG", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })
  );
}

export function formatDate(value) {
  if (!value) return "—";
  const date = typeof value.toDate === "function" ? value.toDate() : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-NG", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function requireUser() {
  const user = auth.currentUser;
  if (!user) throw new Error("You are not signed in.");
  return user;
}

function toRows(snapshot) {
  return snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/* ------------------------------------------------------------------ */
/* the ledger, named                                                   */
/* ------------------------------------------------------------------ */
// Every way money can enter or leave a wallet, in one place. The wallet is
// naira-only: every amount and every label below is ₦.

export const TX_LABELS = {
  deposit: "Deposit",
  withdrawal: "Withdrawal",
  order_payment: "Marketplace purchase",
  order_payout: "Marketplace sale",
  email_payout: "Email sale payout",
  order_refund: "Order refund",
  listing_fee: "Marketplace listing fee",
  listing_promotion: "Paid product placement",
  admin_credit: "Admin credit",
  email_referral: "Email referral reward",
  purchase_referral: "Purchase referral reward",
  purchase_welcome: "Referred buyer reward",
  affiliate_commission: "Affiliate commission",
  lifetime_commission: "Lifetime referral commission",
  social_sale: "Social asset sale",
  social_purchase: "Social asset purchase",
  rental_payment: "Inbox code rental",
  rental_refund: "Inbox rental refund"
};

/**
 * What a ledger row is called, plus the one-line detail a history list should
 * show under it. Kept here so the user's wallet page and the administrator's
 * wallet page can never disagree about what a row means.
 */
export function describeTransaction(tx) {
  const type = tx?.type || "";
  const label = TX_LABELS[type] || type || "Transaction";
  const amount = formatNaira(tx?.amount);
  const reference = tx?.reference || "";

  let detail = "";
  switch (type) {
    case "deposit":
      detail = [tx.depositorName, tx.bankUsed].filter(Boolean).join(" · ") || "Bank transfer";
      break;
    case "withdrawal":
      detail = [tx.bankName, tx.accountNumber].filter(Boolean).join(" · ") || "Bank transfer";
      break;
    case "order_payment":
      detail = reference || "Marketplace order";
      break;
    case "order_payout":
      detail = reference || "Marketplace order";
      break;
    case "email_payout":
      detail = reference ? `Sold ${reference}` : "Email sold to MailMart";
      break;
    case "order_refund":
      detail = reference || "Cancelled order";
      break;
    case "listing_fee":
    case "listing_promotion":
      detail = reference || "Marketplace seller fee";
      break;
    case "admin_credit":
      detail = reference || "Manual wallet credit";
      break;
    case "email_referral":
    case "purchase_referral":
    case "purchase_welcome":
    case "affiliate_commission":
    case "lifetime_commission":
    case "social_sale":
    case "social_purchase":
    case "rental_payment":
    case "rental_refund":
      detail = reference || "Referral program credit";
      break;
    default:
      detail = reference || "";
  }

  return { label, detail, amount };
}

/* ------------------------------------------------------------------ */
/* platform settings (admin writes, everyone reads)                    */
/* ------------------------------------------------------------------ */

export async function loadSettings() {
  const snap = await getDoc(doc(db, "settings", SETTINGS_ID));
  return snap.exists() ? snap.data() : null;
}

export async function saveSettings(values) {
  await setDoc(
    doc(db, "settings", SETTINGS_ID),
    { ...values, updatedAt: serverTimestamp() },
    { merge: true }
  );
}

/** Store image-heavy carousel payloads in dedicated settings documents, separate from platform config. */
export async function loadMarketplaceBanners() {
  const snap = await getDoc(doc(db, "settings", MARKETPLACE_BANNERS_SETTINGS_ID));
  return snap.exists() && Array.isArray(snap.data().banners) ? snap.data().banners : [];
}

export async function saveMarketplaceBanners(banners) {
  if (!Array.isArray(banners) || banners.length > 5) throw new Error("Marketplace banners must be an array of up to five slides.");
  await setDoc(
    doc(db, "settings", MARKETPLACE_BANNERS_SETTINGS_ID),
    { banners, updatedAt: serverTimestamp() },
    { merge: true }
  );
}

/** The dashboard has its own banner set; existing installations fall back to the
 * marketplace set until the first dashboard-specific save, preserving the
 * current appearance during the separation. An explicitly saved empty array
 * remains empty and does not fall back. */
export async function loadDashboardBanners() {
  const snap = await getDoc(doc(db, "settings", DASHBOARD_BANNERS_SETTINGS_ID));
  if (snap.exists()) return Array.isArray(snap.data().banners) ? snap.data().banners : [];
  return loadMarketplaceBanners();
}

export async function saveDashboardBanners(banners) {
  if (!Array.isArray(banners) || banners.length > 5) throw new Error("Dashboard banners must be an array of up to five slides.");
  await setDoc(
    doc(db, "settings", DASHBOARD_BANNERS_SETTINGS_ID),
    { banners, updatedAt: serverTimestamp() },
    { merge: true }
  );
}

const MARKETPLACE_BANNER_ANALYTICS = "marketplaceBannerAnalytics";
const MARKETPLACE_BANNER_ID = /^banner-[a-z0-9]{1,32}$/;
const MARKETPLACE_BANNER_EVENTS = new Set(["impressions", "clicks"]);

/** Public pages may record only a single monotonic view/click increment. */
export async function trackMarketplaceBannerEvent(bannerId, event) {
  if (!MARKETPLACE_BANNER_ID.test(String(bannerId || "")) || !MARKETPLACE_BANNER_EVENTS.has(event)) return false;
  if (!auth.currentUser) return false;
  await setDoc(doc(db, MARKETPLACE_BANNER_ANALYTICS, bannerId), {
    [event]: increment(1),
    updatedAt: serverTimestamp()
  }, { merge: true });
  return true;
}

/** Analytics are readable by administrators only; public pages never query them. */
export async function loadMarketplaceBannerAnalytics(bannerIds) {
  if (!auth.currentUser) throw new Error("You must be signed in to view banner analytics.");
  const ids = [...new Set((Array.isArray(bannerIds) ? bannerIds : [])
    .map((id) => String(id || ""))
    .filter((id) => MARKETPLACE_BANNER_ID.test(id)))];
  const snapshots = await Promise.all(ids.map((id) => getDoc(doc(db, MARKETPLACE_BANNER_ANALYTICS, id))));
  return Object.fromEntries(ids.map((id, index) => {
    const data = snapshots[index].exists() ? snapshots[index].data() : {};
    return [id, {
      impressions: Math.max(0, Math.floor(Number(data.impressions) || 0)),
      clicks: Math.max(0, Math.floor(Number(data.clicks) || 0))
    }];
  }));
}

/** Publish configurable support/social URLs; the official Telegram URL is fixed in public UI. */
export async function savePublicSocialLinks(values) {
  const fields = { telegramUrl: "https://t.me/MailmartNigeria" };
  for (const key of ["whatsAppUrl", "youTubeUrl", "xUrl"]) {
    const value = String(values?.[key] || "").trim();
    if (value) {
      const url = new URL(value);
      if (url.protocol !== "https:" || value.length > 1000) throw new Error(`Invalid HTTPS URL for ${key}.`);
    }
    fields[key] = value;
  }
  await setDoc(doc(db, "publicSettings", "social"), { ...fields, updatedAt: serverTimestamp() });
}

/* ------------------------------------------------------------------ */
/* requests raised by the account owner                               */
/* ------------------------------------------------------------------ */

export async function requestDeposit({ amount, depositorName, bankUsed, proofImage }) {
  const user = requireUser();
  const value = round2(amount);
  const sender = String(depositorName || "").trim();
  const bank = String(bankUsed || "").trim();
  const proof = String(proofImage || "");

  if (!(value > 0)) throw new Error("Enter the amount you transferred.");
  if (!sender) throw new Error("Enter the name on the sending account.");
  if (!bank) throw new Error("Select the bank you sent from.");
  if (!proof) throw new Error("Attach a screenshot of your receipt.");

  return addDoc(collection(db, TRANSACTIONS), {
    type: "deposit",
    direction: "credit",
    status: "pending",
    uid: user.uid,
    email: user.email || "",
    amount: value,
    depositorName: sender,
    bankUsed: bank,
    proofImage: proof,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
}

export async function requestWithdrawal({ amount, bankName, accountNumber, accountName }) {
  const user = requireUser();
  const value = round2(amount);
  const bank = String(bankName || "").trim();
  const account = String(accountNumber || "").trim();
  const owner = String(accountName || "").trim();

  if (!(value > 0)) throw new Error("Enter an amount to withdraw.");
  if (!bank) throw new Error("Select the receiving bank.");
  if (!/^\d{10}$/.test(account)) throw new Error("Account number must be 10 digits.");
  if (!owner) throw new Error("Enter the account name.");

  return addDoc(collection(db, TRANSACTIONS), {
    type: "withdrawal",
    direction: "debit",
    status: "pending",
    uid: user.uid,
    email: user.email || "",
    amount: value,
    bankName: bank,
    bankCode: bankCodeFor(bank),
    accountNumber: account,
    accountName: owner,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
}

/* ------------------------------------------------------------------ */
/* live views                                                          */
/* ------------------------------------------------------------------ */

/** This user's own requests, newest first. */
export function watchMyTransactions(onRows, onError = console.error) {
  const user = requireUser();
  const q = query(
    collection(db, TRANSACTIONS),
    where("uid", "==", user.uid),
    orderBy("createdAt", "desc")
  );
  return onSnapshot(q, (snap) => onRows(toRows(snap)), onError);
}

/** Every request on the platform, newest first. Administrator only. */
export function watchAllTransactions(onRows, onError = console.error) {
  const q = query(collection(db, TRANSACTIONS), orderBy("createdAt", "desc"));
  return onSnapshot(q, (snap) => onRows(toRows(snap)), onError);
}

/* ------------------------------------------------------------------ */
/* settlement (administrator only, enforced by firestore.rules)        */
/* ------------------------------------------------------------------ */

/**
 * Settle a pending request and move the money.
 *
 * First call moves pending -> approved and applies the balance change.
 * A second call marks an approved withdrawal completed, for the point where
 * the administrator has actually sent the bank transfer.
 *
 * Deposits and withdrawals only. Order payments are settled from
 * admin-marketplace.html (which pays the seller at the same time) and email
 * payouts are sent from the sales screen — settling either of those from
 * here would move money twice, so this refuses them by name.
 */
export async function approveTransaction(tx, adminUser) {
  if (tx.type === "order_payment") {
    throw new Error(
      "Order payments are settled from the Marketplace Admin screen, which also pays the seller — settling one here would charge the buyer twice."
    );
  }
  if (tx.type !== "deposit" && tx.type !== "withdrawal") {
    throw new Error("Only deposits and withdrawals are settled from this screen.");
  }

  const txRef = doc(db, TRANSACTIONS, tx.id);
  const userRef = doc(db, "users", tx.uid);

  await runTransaction(db, async (t) => {
    const txSnap = await t.get(txRef);
    if (!txSnap.exists()) throw new Error("That request no longer exists.");

    const data = txSnap.data();
    if (data.status !== "pending" && data.status !== "approved") {
      throw new Error(`This request is already ${data.status}.`);
    }

    const moves = data.status === "pending";
    let next = null;

    if (moves) {
      const userSnap = await t.get(userRef);
      if (!userSnap.exists()) throw new Error("That user account is missing.");
      const current = Number(userSnap.data().balance || 0);
      next = round2(current + (data.type === "deposit" ? data.amount : -data.amount));
      if (next < 0) throw new Error("This user does not have enough balance.");
    }

    const patch = {
      status: moves ? "approved" : "completed",
      reviewedBy: adminUser.email || adminUser.uid,
      reviewedAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    };
    if (moves) patch.balanceAfter = next;

    t.update(txRef, patch);
    if (moves) t.update(userRef, { balance: next, updatedAt: serverTimestamp() });
  });
}

export async function rejectTransaction(tx, adminUser, reason = "") {
  await updateDoc(doc(db, TRANSACTIONS, tx.id), {
    status: "rejected",
    rejectionReason: reason,
    reviewedBy: adminUser.email || adminUser.uid,
    reviewedAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
}

/* ------------------------------------------------------------------ */
/* manual wallet credit (administrator only)                           */
/* ------------------------------------------------------------------ */

/**
 * Credit a user's wallet directly and append the matching audit row.
 * The profile update and ledger write are one transaction, so an interrupted
 * request can never change a balance without recording who did it and why.
 */
export async function creditWallet({ identifier, amount, reason, adminUser }) {
  const lookup = String(identifier || "").trim();
  const value = round2(amount);
  const note = String(reason || "").trim();

  if (!lookup) throw new Error("Enter the user's email address or user ID.");
  if (!(value > 0)) throw new Error("Enter a credit amount greater than zero.");
  if (value > 100000000) throw new Error("A single credit cannot exceed ₦100,000,000.");
  if (!note) throw new Error("Enter a reason for this credit.");
  if (note.length > 200) throw new Error("Keep the credit reason under 200 characters.");

  let userRef = doc(db, "users", lookup);
  let userSnap = await getDoc(userRef);

  if (!userSnap.exists()) {
    const matches = await getDocs(
      query(collection(db, "users"), where("email", "==", lookup.toLowerCase()))
    );
    if (matches.empty) throw new Error("No MailMart user matches that email address or user ID.");
    if (matches.size > 1) throw new Error("More than one profile uses that email. Use the user ID instead.");
    userSnap = matches.docs[0];
    userRef = userSnap.ref;
  }

  const reviewer = adminUser?.email || adminUser?.uid || "";
  if (!reviewer) throw new Error("Administrator identity is missing. Sign in again.");

  let result = null;
  await runTransaction(db, async (t) => {
    const fresh = await t.get(userRef);
    if (!fresh.exists()) throw new Error("That user account no longer exists.");

    const current = round2(fresh.data().balance || 0);
    const next = round2(current + value);
    if (!Number.isFinite(next)) throw new Error("The resulting wallet balance is invalid.");

    t.update(userRef, { balance: next, updatedAt: serverTimestamp() });
    t.set(doc(collection(db, TRANSACTIONS)), {
      type: "admin_credit",
      direction: "credit",
      status: "completed",
      uid: fresh.id,
      email: fresh.data().email || "",
      amount: value,
      reference: note,
      balanceAfter: next,
      reviewedBy: reviewer,
      reviewedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    result = {
      uid: fresh.id,
      email: fresh.data().email || "",
      previousBalance: current,
      balanceAfter: next,
      amount: value
    };
  });

  return result;
}

/* ------------------------------------------------------------------ */
/* email sale payouts (Sales Review and the mail desk)                 */
/* ------------------------------------------------------------------ */

/**
 * Pay a seller for an approved email sale, straight into their wallet.
 *
 * This used to be a bare status update: an administrator typed a dollar
 * amount, the sale document said "paid", and no money moved anywhere — the
 * seller's wallet never heard about it. The payout now lands in one
 * transaction: the sale is marked paid, the seller's balance is credited,
 * and a completed `email_payout` row is appended to the ledger, so the
 * balance change and its audit trail either both land or neither does.
 *
 * Who pays:
 *   `adminUser` — Sales Review, and administrators at the mail desk. Any
 *   approved sale; referral rewards are settled with the payout.
 *   `deskUser`  — the appointed desk account HOLDING that mail. The wallet
 *   write carries `lastPayoutSaleId`, which is what the rules check the
 *   credit against, so the desk can credit a seller only through a mail it
 *   has just paid — never a wallet of its choosing. A seller who was invited
 *   by another member is left to an administrator: their invite reward, and
 *   the referred balance it touches, are administrator-only writes.
 *
 * `amount` is naira, typed by whoever approved the mail; it must be positive.
 */
export async function payEmailSale({ sale, amount, adminUser, deskUser = null }) {
  const value = round2(amount);
  const fromDesk = Boolean(deskUser);
  if (!Number.isFinite(value) || !(value > 0)) throw new Error("Enter the payout amount in naira.");
  if (!sale?.uid) throw new Error("That sale has no seller attached.");
  if (sale.status === "paid") throw new Error("This sale has already been paid.");
  if (sale.status === "rejected") throw new Error("This sale was rejected — it cannot be paid.");
  if (fromDesk && sale.claimedBy && sale.claimedBy !== deskUser.uid) {
    throw new Error("Another desk account is holding this mail — only they can pay it.");
  }

  const actor = fromDesk ? deskUser : adminUser;
  const saleRef = doc(db, SALES, sale.id);
  const reviewer = actor?.email || actor?.uid || "";

  await runTransaction(db, async (t) => {
    const saleSnap = await t.get(saleRef);
    if (!saleSnap.exists()) throw new Error("That sale no longer exists.");
    const saleData = saleSnap.data();
    if (saleData.status !== "approved") throw new Error("Approve this email sale before paying it. It may already be paid or rejected.");

    const sellerRef = doc(db, "users", saleData.uid);
    const sellerSnap = await t.get(sellerRef);
    if (!sellerSnap.exists()) {
      throw new Error("The seller has no MailMart profile, so there is no wallet to pay into.");
    }

    // A desk payout is a payout of a mail it is holding, and nothing else:
    // the rules check the credit against `lastPayoutSaleId`, so the wallet it
    // may touch is the seller of that sale.
    if (fromDesk && saleData.claimedBy !== deskUser.uid) {
      throw new Error("Another desk account is holding this mail — only they can pay it.");
    }
    if (fromDesk && sellerSnap.data().referredBy) {
      throw new Error(
        "This seller was invited by another member. An administrator credits this payout — " +
        "the invite reward is paid out of the same transaction."
      );
    }

    const next = round2(Number(sellerSnap.data().balance || 0) + value);
    if (!Number.isFinite(next)) throw new Error("The seller's wallet balance is invalid.");

    // Referral settlement is administrator-only: it credits a third wallet.
    // A desk payout therefore never carries a reward, and refuses a seller
    // who has one coming (checked above).
    const applyReferralReward = fromDesk ? () => {} : await prepareEmailReferralReward(t, {
      saleId: sale.id, sellerUid: saleData.uid, sellerData: sellerSnap.data(), adminUser
    });

    const payoutId = "email_payout_" + sale.id;
    const applyLifetime = fromDesk ? () => {} : await prepareLifetimeReferral(t,
      { uid: saleData.uid, profile: sellerSnap.data(),
        sourceId: payoutId, type: "email_payout", amount: value, adminUser });

    // Marking the sale paid…
    t.update(saleRef, {
      status: "paid",
      payout: value,
      paidAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    // …is the same act as crediting the wallet…
    const credit = {
      balance: next,
      updatedAt: serverTimestamp()
    };
    // A desk payout names the sale it settles on the wallet itself. That is
    // what lets the rules tie this credit to a mail the desk account holds:
    // the balance must equal the ledger row's `balanceAfter` for this sale,
    // and the same sale cannot be named twice.
    if (fromDesk) credit.lastPayoutSaleId = sale.id;
    t.update(sellerRef, credit);

    // …and the ledger says so, with the balance it produced. The owner of the
    // wallet is the seller (users/{uid}.email); the mail they sold is the
    // reference, so the history reads "Email sale payout — Sold that address".
    t.set(doc(db, TRANSACTIONS, payoutId), {
      type: "email_payout",
      saleId: sale.id,
      direction: "credit",
      status: "completed",
      uid: saleData.uid,
      email: sellerSnap.data().email || "",
      amount: value,
      reference: saleData.email || "",
      balanceAfter: next,
      reviewedBy: reviewer,
      reviewedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    applyReferralReward();
    applyLifetime();
  });
}
