// Pure helpers behind admin-users.html: searching and sorting member profiles
// and totalling one member's ledger. No Firebase imports, so Node can test them.

export function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

export function sortNewestFirst(rows) {
  return [...rows].sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
}

export function displayNameOf(user) {
  return user?.displayName || user?.username || String(user?.email || "").split("@")[0] || "Unnamed user";
}

/** 0803…, +234 803… and 234803… are the same Nigerian number. */
function localPhone(value) {
  return String(value || "").replace(/[^\d+]/g, "").replace(/^\+?234(?=\d)/, "0").replace(/\+/g, "");
}

export function matchesUser(user, term) {
  const needle = String(term || "").trim().toLowerCase();
  if (!needle) return true;
  const fields = [user.displayName, user.username, user.email, user.phone, user.uid, user.referralCode];
  if (fields.some((value) => String(value || "").toLowerCase().includes(needle))) return true;
  if (!/^\+?[\d\s()-]+$/.test(needle)) return false;
  const digits = localPhone(needle);
  return digits.length >= 4 && localPhone(user.phone).includes(digits);
}

const ROLE_TESTS = {
  seller: (user) => user.isSeller === true,
  subadmin: (user) => user.isSubAdmin === true,
  admin: (user) => user.isAdmin === true,
  funded: (user) => Number(user.balance) > 0
};

export function filterUsers(users, { term = "", role = "all" } = {}) {
  const hasRole = ROLE_TESTS[role] || (() => true);
  return users.filter((user) => hasRole(user) && matchesUser(user, term));
}

const USER_ORDERS = {
  newest: (a, b) => toMillis(b.createdAt) - toMillis(a.createdAt),
  oldest: (a, b) => toMillis(a.createdAt) - toMillis(b.createdAt),
  name: (a, b) => displayNameOf(a).localeCompare(displayNameOf(b), "en", { sensitivity: "base" }),
  balance: (a, b) => (Number(b.balance) || 0) - (Number(a.balance) || 0)
};

export function sortUsers(users, order = "newest") {
  return [...users].sort(USER_ORDERS[order] || USER_ORDERS.newest);
}

// A debit has left the wallet once approved or completed, and it still counts
// after being refunded: the refund is its own credit row, so both sides have to
// be counted for the totals to reconcile.
const REACHED_WALLET = ["approved", "completed"];
const LEFT_WALLET = ["approved", "completed", "refunded"];

export function summarizeLedger(rows) {
  let moneyIn = 0;
  let moneyOut = 0;
  let pending = 0;
  for (const row of rows) {
    const amount = Number(row.amount) || 0;
    if (row.status === "pending") pending += 1;
    else if (row.direction === "credit" && REACHED_WALLET.includes(row.status)) moneyIn += amount;
    else if (row.direction === "debit" && LEFT_WALLET.includes(row.status)) moneyOut += amount;
  }
  const kobo = (value) => Math.round(value * 100) / 100;
  return { moneyIn: kobo(moneyIn), moneyOut: kobo(moneyOut), pending, count: rows.length };
}

/** One CSV cell. Member-typed text must never run as a spreadsheet formula. */
export function csvCell(value) {
  let text = String(value ?? "");
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

/** Profile images are member-supplied strings: only render web or inline images. */
export function safeImageSrc(value) {
  const url = String(value || "");
  return /^(https:\/\/|data:image\/)/i.test(url) ? url : "";
}

const SHOWN_FIELDS = new Set([
  "id", "uid", "username", "phone", "email", "displayName", "photoURL", "balance", "status",
  "isAdmin", "isSeller", "isSubAdmin", "referralCode", "referredBy", "createdAt", "updatedAt",
  "lastListingFeeId"
]);

/** Anything else stored on a profile (e.g. copied over by hand), minus secrets. */
export function extraFields(user) {
  return Object.entries(user || {})
    .filter(([key]) => !SHOWN_FIELDS.has(key) && !/password|passwd|secret|token|hash/i.test(key))
    .sort(([a], [b]) => a.localeCompare(b));
}
