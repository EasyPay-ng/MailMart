// Ordering, "needs attention" and contact helpers behind the admin sales queue.
//
// The Sales Review page listed submissions newest-first with a fixed set of
// status filters, so a mail nobody had touched sank below every mail that had
// already been dealt with, and the card said nothing about who sent it — an
// administrator could only reach the seller by waiting for them to come back
// online. These helpers are pure (no Firebase, no DOM) so Node can test them:
// the page hands in the sales rows and the seller profile it read from
// users/{uid}, and gets back the order to render plus the phone and email to
// ring.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

/* ------------------------------------------------------------------ */
/* what still needs a person                                           */
/* ------------------------------------------------------------------ */
// Ordered by who is blocked. A seller who has answered a verification
// request is waiting on the desk right now; an approved sale still owes the
// seller money; then the mail the desk has to approve; and last a verification
// request that is waiting on the seller — which is exactly when the phone
// number matters, because they are not online to answer it.

// Listed in label precedence order — the first match names the badge — while
// `rank` is the separate urgency used for sorting. A submission keeps its
// pending status while a verification is being chased, so the verification
// states have to be named before the generic "not reviewed yet".
export const ATTENTION = [
  { rank: 0, label: "Seller replied — verify now", test: (sale) => sale.verificationStatus === "submitted" },
  { rank: 1, label: "Approved — payout not sent", test: (sale) => sale.status === "approved" && !(Number(sale.payout) > 0) },
  { rank: 2, label: "Verification failed — try again", test: (sale) => sale.verificationStatus === "failed" },
  { rank: 5, label: "Waiting on the seller", test: (sale) => sale.verificationStatus === "requested" },
  { rank: 3, label: "Verified — approve the sale", test: (sale) => sale.verificationStatus === "verified" },
  { rank: 4, label: "Not reviewed yet", test: (sale) => (sale.status || "pending") === "pending" }
];

const SETTLED = ["paid", "rejected"];

/** The label to show, and the sort rank, for one sale. */
export function attentionFor(sale = {}) {
  if (SETTLED.includes(sale.status)) return { needed: false, rank: ATTENTION.length, label: "" };
  const rule = ATTENTION.find((entry) => {
    try {
      return entry.test(sale);
    } catch {
      return false;
    }
  });
  return rule
    ? { needed: true, rank: rule.rank, label: rule.label }
    : { needed: false, rank: ATTENTION.length, label: "" };
}

export function needsAction(sale) {
  return attentionFor(sale).needed;
}

export function attentionLabel(sale) {
  return attentionFor(sale).label;
}

export function attentionCount(sales = []) {
  return sales.filter(needsAction).length;
}

/* ------------------------------------------------------------------ */
/* ordering                                                            */
/* ------------------------------------------------------------------ */

export const SALE_SORTS = [
  { id: "attention", label: "Needs action first" },
  { id: "oldest", label: "Waiting longest first" },
  { id: "newest", label: "Newest first" }
];

export function sortSales(sales = [], order = "attention") {
  const rows = [...sales];
  if (order === "newest") return rows.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  if (order === "oldest") return rows.sort((a, b) => toMillis(a.createdAt) - toMillis(b.createdAt));
  /* Needs action first; inside one rank the mail that has waited longest
     leads, so a queue is worked from the back instead of in arrival order. */
  return rows.sort((a, b) => {
    const byRank = attentionFor(a).rank - attentionFor(b).rank;
    return byRank !== 0 ? byRank : toMillis(a.createdAt) - toMillis(b.createdAt);
  });
}

/* ------------------------------------------------------------------ */
/* how long it has been sitting there                                  */
/* ------------------------------------------------------------------ */

export function waitingFor(sale, now = Date.now()) {
  const created = toMillis(sale?.createdAt);
  return created ? Math.max(0, now - created) : 0;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function waitingLabel(ms) {
  if (!ms || ms < MINUTE) return "just now";
  if (ms < HOUR) return plural(Math.floor(ms / MINUTE), "minute");
  if (ms < DAY) return plural(Math.floor(ms / HOUR), "hour");
  if (ms < 30 * DAY) return plural(Math.floor(ms / DAY), "day");
  return plural(Math.floor(ms / (30 * DAY)), "month");
}

/** Who is holding the mail, if anyone: the desk's claim, in plain words. */
export function holderLabel(sale = {}, now = Date.now()) {
  if (!sale.claimedBy) return "Nobody has picked this up yet";
  const who = sale.claimedByEmail || sale.claimedBy;
  const at = toMillis(sale.claimedAt);
  if (!at) return `Held by ${who}`;
  const held = Math.max(0, now - at);
  return held < MINUTE ? `Held by ${who}` : `Held by ${who} for ${waitingLabel(held)}`;
}

/* ------------------------------------------------------------------ */
/* reaching the seller                                                 */
/* ------------------------------------------------------------------ */

export function phoneDigits(value) {
  return String(value || "").replace(/\D/g, "");
}

/** 0803…, +234803… and 234803… are the same Nigerian number. */
export function telHref(value) {
  const digits = phoneDigits(value);
  if (digits.length < 7) return "";
  const national = digits.replace(/^234/, "0");
  if (national.length === 11 && national.startsWith("0")) return "+234" + national.slice(1);
  return digits.length >= 10 ? "+" + digits : "";
}

/** WhatsApp is the channel that actually reaches a seller who is offline. */
export function whatsappHref(value) {
  const tel = telHref(value);
  return tel.startsWith("+234") && tel.length === 14 ? "https://wa.me/" + tel.slice(1) : "";
}

/**
 * The seller's registered contact details, from users/{uid}.
 *
 * Note the two addresses on a card are different things: `sale.email` is the
 * mailbox being sold, `contact.email` is where the *member* registered, which
 * is the one worth writing to when they have gone quiet.
 */
export function sellerContact(profile, sale = {}) {
  if (!profile) return null;
  const email = String(profile.email || "").trim();
  const phone = String(profile.phone || "").trim();
  return {
    uid: profile.uid || sale.uid || "",
    name: profile.displayName || profile.username || (email ? email.split("@")[0] : "") || "Unnamed seller",
    email,
    phone,
    tel: telHref(phone),
    whatsapp: whatsappHref(phone),
    balance: Number(profile.balance) || 0
  };
}

/**
 * The seller's contact details as the seller's own page copied them onto the
 * sale (`sellerName`, `sellerPhone`, `sellerEmail`).
 *
 * Why the copy exists: `users/{uid}` is readable only by that member and by
 * administrators, so the mail desk — appointed members who are not
 * administrators — could not look a seller up at all. Rather than open every
 * member's profile to every desk account, the seller attaches their own name,
 * phone and registered address to the submission they own; the desk already
 * reads that document. The sale is theirs to describe, the profile stays
 * private, and old submissions fill the fields in the next time the seller
 * opens their Sell Email page.
 */
export function saleContact(sale = {}) {
  const email = String(sale.sellerEmail || "").trim();
  const phone = String(sale.sellerPhone || "").trim();
  const name = String(sale.sellerName || "").trim()
    || (email ? email.split("@")[0] : "");
  if (!email && !phone && !name) return null;
  return {
    /* No invented name: a mail whose only detail is a number the desk saved
       should say nothing about the seller rather than "Unnamed seller". */
    name,
    email,
    phone,
    tel: telHref(phone),
    whatsapp: whatsappHref(phone)
  };
}
