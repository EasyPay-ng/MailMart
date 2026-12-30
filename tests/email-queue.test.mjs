import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  ATTENTION,
  SALE_SORTS,
  attentionCount,
  attentionLabel,
  holderLabel,
  needsAction,
  phoneDigits,
  saleContact,
  sellerContact,
  sortSales,
  telHref,
  waitingFor,
  waitingLabel,
  whatsappHref
} from "../js/email-queue.js";
import { createApp, profile } from "./helpers/firebase-mock.mjs";

const root = path.resolve(import.meta.dirname, "..");
const DAY = 24 * 60 * 60 * 1000;
const sale = (id, createdAt, extra = {}) => ({ id, uid: "seller-" + id, createdAt, status: "pending", ...extra });

test("a mail nobody has touched needs action, and a settled one does not", () => {
  assert.equal(needsAction(sale("a", 1)), true);
  assert.equal(attentionLabel(sale("a", 1)), "Not reviewed yet");

  /* A seller who has answered a verification request is blocked on the desk
     right now, so that outranks a fresh submission. */
  assert.equal(attentionLabel(sale("b", 1, { verificationStatus: "submitted" })), "Seller replied — verify now");
  assert.ok(ATTENTION[0].test({ verificationStatus: "submitted" }));

  assert.equal(attentionLabel(sale("c", 1, { status: "approved" })), "Approved — payout not sent");
  assert.equal(needsAction(sale("c", 1, { status: "approved" })), true);
  assert.equal(needsAction(sale("d", 1, { status: "approved", payout: 5000 })), false, "a paid payout is not outstanding");
  assert.equal(attentionLabel(sale("e", 1, { verificationStatus: "requested" })), "Waiting on the seller");
  assert.equal(attentionLabel(sale("f", 1, { verificationStatus: "failed" })), "Verification failed — try again");
  assert.equal(attentionLabel(sale("g", 1, { verificationStatus: "verified" })), "Verified — approve the sale");
  // A verification request does not hide the sale from the queue: it is still
  // unattended, it is just the seller who has to answer first.
  assert.equal(needsAction(sale("e", 1, { status: "pending", verificationStatus: "requested" })), true);

  for (const settled of ["paid", "rejected"]) {
    assert.equal(needsAction(sale(settled, 1, { status: settled })), false, settled);
    assert.equal(attentionLabel(sale(settled, 1, { status: settled })), "");
  }

  // A row that arrives without a status is still a pending submission.
  assert.equal(needsAction({ id: "raw", uid: "u", createdAt: 1 }), true);
  assert.equal(attentionCount([sale("a", 1), sale("b", 1, { status: "paid" }), sale("c", 1, { status: "rejected" })]), 1);
  assert.equal(attentionCount([]), 0);
});

test("needs action first orders by who is blocked, then by the longest wait", () => {
  const rows = [
    sale("paid", 100, { status: "paid" }),
    sale("new-old", 200),
    sale("verify", 300, { verificationStatus: "submitted" }),
    sale("payout", 400, { status: "approved" }),
    sale("new-new", 500),
    sale("waiting", 600, { status: "pending", verificationStatus: "requested" })
  ];

  assert.deepEqual(sortSales(rows, "attention").map((r) => r.id),
    ["verify", "payout", "new-old", "new-new", "waiting", "paid"]);
  assert.deepEqual(sortSales(rows, "oldest").map((r) => r.id),
    ["paid", "new-old", "verify", "payout", "new-new", "waiting"]);
  assert.deepEqual(sortSales(rows, "newest").map((r) => r.id),
    ["waiting", "new-new", "payout", "verify", "new-old", "paid"]);
  // An unknown order falls back to the attention order rather than throwing.
  assert.deepEqual(sortSales(rows, "nonsense").map((r) => r.id),
    sortSales(rows, "attention").map((r) => r.id));

  /* Money already owed outranks a fresh submission, even while the desk is
     still chasing that seller for a verification code. */
  assert.equal(attentionLabel({ status: "approved", verificationStatus: "requested" }), "Approved — payout not sent");

  // The input array is not mutated.
  assert.equal(rows[0].id, "paid");
  assert.deepEqual(SALE_SORTS.map((s) => s.id), ["attention", "oldest", "newest"]);
});

test("waiting time is shown in words and tolerates a missing timestamp", () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  assert.equal(waitingLabel(waitingFor({ createdAt: now - 20 * 1000 }, now)), "just now");
  assert.equal(waitingLabel(waitingFor({ createdAt: now - 5 * 60 * 1000 }, now)), "5 minutes");
  assert.equal(waitingLabel(waitingFor({ createdAt: now - 2 * 60 * 60 * 1000 }, now)), "2 hours");
  assert.equal(waitingLabel(waitingFor({ createdAt: now - DAY }, now)), "1 day");
  assert.equal(waitingLabel(waitingFor({ createdAt: now - 4 * DAY }, now)), "4 days");
  assert.equal(waitingLabel(waitingFor({ createdAt: now - 95 * DAY }, now)), "3 months");
  assert.equal(waitingFor({}, now), 0);
  assert.equal(waitingLabel(0), "just now");
  // Firestore Timestamps are read through toMillis().
  assert.equal(waitingLabel(waitingFor({ createdAt: { toMillis: () => now - 3 * DAY } }, now)), "3 days");
});

test("the card says whether anybody has picked the mail up", () => {
  assert.equal(holderLabel(sale("a", 1)), "Nobody has picked this up yet");
  assert.match(holderLabel(sale("a", 1, { claimedBy: "sub-1", claimedByEmail: "desk@example.com" })), /^Held by desk@example\.com/);
  assert.match(holderLabel(sale("a", 1, { claimedBy: "sub-1" })), /^Held by sub-1$/);
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  assert.equal(
    holderLabel(sale("a", 1, { claimedBy: "sub-1", claimedByEmail: "desk@example.com", claimedAt: { toMillis: () => now - 3 * DAY } }), now),
    "Held by desk@example.com for 3 days"
  );
  assert.equal(
    holderLabel(sale("a", 1, { claimedBy: "sub-1", claimedAt: { toMillis: () => now - 500 } }), now),
    "Held by sub-1",
    "a claim made moments ago does not read as \"for just now\""
  );
});

test("a seller's phone number becomes a dial and a WhatsApp link", () => {
  assert.equal(phoneDigits("0803 000 0000"), "08030000000");
  assert.equal(telHref("08030000000"), "+2348030000000");
  assert.equal(telHref("+234 803 000 0000"), "+2348030000000");
  assert.equal(telHref("2348030000000"), "+2348030000000");
  assert.equal(telHref("0803-000-0000"), "+2348030000000");
  assert.equal(telHref(""), "");
  assert.equal(telHref("12345"), "", "too short to dial");
  assert.equal(telHref("+1 415 555 2671"), "+14155552671", "a non-Nigerian number is still dialable");

  assert.equal(whatsappHref("08030000000"), "https://wa.me/2348030000000");
  assert.equal(whatsappHref("+1 415 555 2671"), "", "WhatsApp link only for the local numbering plan");
});

test("the contact block is built from the registered profile, not from the sale", () => {
  const profile = {
    uid: "seller-1", displayName: "Ada Obi", username: "ada",
    email: "ada@example.com", phone: "0803 000 0000", balance: 1250.5
  };
  const contact = sellerContact(profile, { uid: "seller-1", email: "sold.mailbox@gmail.com" });

  assert.equal(contact.name, "Ada Obi");
  assert.equal(contact.email, "ada@example.com", "the registered address, not the mailbox being sold");
  assert.equal(contact.phone, "0803 000 0000");
  assert.equal(contact.tel, "+2348030000000");
  assert.equal(contact.whatsapp, "https://wa.me/2348030000000");
  assert.equal(contact.balance, 1250.5);
  assert.equal(contact.uid, "seller-1");

  // Legacy profiles without a display name or username fall back to the email.
  assert.equal(sellerContact({ email: "quiet@example.com" }).name, "quiet");
  assert.equal(sellerContact({ username: "chidi" }).name, "chidi");
  assert.equal(sellerContact({}).name, "Unnamed seller");
  assert.equal(sellerContact({}).balance, 0);
  assert.equal(sellerContact(null), null);
});

test("the admin sales page shows the seller's contact details and puts unattended mail first", async () => {
  const admin = await fs.readFile(path.join(root, "admin.html"), "utf8");
  const script = admin.match(/<script type="module">([\s\S]*?)<\/script>/)[1];

  // Sender contact is read from users/{uid} — the sale document has no phone.
  assert.match(script, /getDoc\(doc\(db,"users",uid\)\)/);
  assert.match(script, /sellerProfiles=new Map\(\)/);
  assert.match(script, /sellerProfiles\.set\(uid,false\)/, "a refused profile read is cached, not retried on every render");
  assert.match(admin, /Loading the seller’s registered phone number and email/);
  assert.match(admin, /'<a href="'\+escapeHtml\("tel:"\+c\.tel\)\+'">'\+escapeHtml\(c\.phone\)\+'<\/a>'/, "the phone number is a tel: link");
  assert.match(admin, /const callable=c\.tel/, "a number too short to dial is printed, not linked");
  assert.match(admin, /mailto:/, "the registered email is a mailto: link");
  assert.match(admin, /sc-chat/, "WhatsApp shortcut for a seller who is offline");
  assert.match(admin, /aria-label="Seller contact details"/);

  // Sorting and the "needs action" filter.
  assert.match(admin, /data-filter="attention"/, "needs-action filter chip");
  assert.match(admin, /id="cAttn"/, "count of unattended mail");
  assert.match(admin, /id="sortSales"/, "sort control");
  assert.match(script, /let currentSort="attention"/, "unattended mail leads the list by default");
  assert.match(script, /sortSales\(filtered,currentSort\)/);
  assert.match(script, /currentFilter==="attention" \? needsAction\(s\)/, "the chip filters on the shared attention rule");
  assert.match(script, /SALE_SORTS\.map\(o=>'<option value="'\+escapeHtml\(o\.id\)/);
  assert.match(script, /sortSelect\.addEventListener\("change"/);

  // The desk reaches the seller through the copy the seller attaches to their
  // own submission — never through users/{uid}, which the rules keep to its
  // owner and administrators.
  const desk = await fs.readFile(path.join(root, "subadmin-desk.html"), "utf8");
  assert.match(desk, /saleContact\(m\)/, "the desk builds the contact panel from the sale document");
  assert.match(desk, /href="tel:\$\{esc\(contact\.tel\)\}"/, "the desk's phone number is a tel: link");
  assert.match(desk, /href="\$\{esc\(contact\.whatsapp\)\}"/, "WhatsApp shortcut for a seller who is offline");
  assert.match(desk, /href="mailto:\$\{esc\(contact\.email\)\}"/, "the registered email is a mailto: link");
  assert.doesNotMatch(desk, /sc-row/, "the admin contact block is not copied wholesale");

  // A mail whose seller never attached the details falls back to the details
  // that member gave at registration — one profile by uid, never a directory
  // listing — and, failing that, to the number the seller gives on the phone.
  assert.match(desk, /getDoc\(doc\(db, "users", uid\)\)/, "the registration details come from users/{uid}");
  assert.match(desk, /if \(!uid\) return;/, "any desk account may look the seller up by the uid on the mail");
  assert.doesNotMatch(desk, /getDocs\(collection\(db, "users"\)\)/, "the desk never lists the member directory");
  assert.match(desk, /From the details this seller gave at registration/, "the panel says where the details came from");
  assert.match(desk, /function backfillContact\(/, "an administrator also repairs the sale so the number survives offline");
  assert.match(desk, /data-act="save-phone"/, "the holder can save a number the seller gives them");
  assert.match(desk, /saveSellerPhone\(mail, phone, me\)/);
  assert.match(desk, /This submission carries no contact details yet/, "an empty panel says so");
});

test("a returning seller attaches their contact details even when the sale snapshot beats the profile read", async () => {
  const seller = await fs.readFile(path.join(root, "email-sale.html"), "utf8");

  assert.match(seller, /getDoc\(doc\(db, "users", user\.uid\)\)/, "the seller reads their own profile");
  assert.match(seller, /sellerName:sellerContact\.sellerName/, "a new submission carries the contact copy");
  assert.match(seller, /function refreshSaleContact\(/, "an older submission gets the details too");
  assert.match(seller, /refreshSaleContact\(\);\s*return contact;/,
    "the refresh runs once the profile read lands, not before it");
  assert.match(seller, /sellerContactRefresh|updateDoc\(doc\(db, "sales", saleId\), \{\s*\.\.\.sellerContact/);
});

test("the desk's contact panel comes from the sale copy and normalises the phone", async () => {
  const sale = saleContact({
    sellerName: "Ada Obi", sellerPhone: "0803 000 0000", sellerEmail: "ada@example.com"
  });
  assert.equal(sale.name, "Ada Obi");
  assert.equal(sale.phone, "0803 000 0000");
  assert.equal(sale.tel, "+2348030000000", "a Nigerian number is dialable");
  assert.equal(sale.whatsapp, "https://wa.me/2348030000000");
  assert.equal(sale.email, "ada@example.com");

  // A submission created before the contact fields existed, or by a seller
  // with no phone, shows nothing rather than a broken link.
  assert.equal(saleContact({ email: "sold@example.com" }), null);
  const emailOnly = saleContact({ sellerEmail: "ada@example.com" });
  assert.equal(emailOnly.tel, "", "no guess at a number that was never given");
  assert.equal(emailOnly.name, "ada", "falls back to the address, not a blank panel");
});

test("deskStatus admits an appointed sub-admin and an administrator, but not a plain member", async () => {
  const app = await createApp({
    "users/desk": { ...profile("desk"), isSubAdmin: true },
    "users/member": profile("member")
  }, { user: { uid: "desk", email: "desk@example.com" } });
  const roles = await app.load("js/admin.js");

  const subAdmin = await roles.deskStatus({ uid: "desk", email: "desk@example.com" });
  assert.equal(subAdmin.isAdmin, false);
  assert.equal(subAdmin.isSubAdmin, true);
  assert.equal(subAdmin.canAccessDesk, true);

  const member = await roles.deskStatus({ uid: "member", email: "member@example.com" });
  assert.equal(member.isSubAdmin, false);
  assert.equal(member.canAccessDesk, false);

  const namedAdmin = await roles.deskStatus({ uid: "boss", email: "baasituoppor01@gmail.com" });
  assert.equal(namedAdmin.isAdmin, true);
  assert.equal(namedAdmin.canAccessDesk, true);
});

test("findUsersByEmail finds a legacy mixed-case profile and promotes by document id", async () => {
  const app = await createApp({
    // Legacy/imported shape: mixed-case stored email and no uid field at all.
    "users/legacy": { email: "Legacy@Example.com", balance: 0, status: "active" }
  }, { user: { uid: "boss", email: "boss@example.com" } });
  const desk = await app.load("js/emaildesk.js");

  const found = await desk.findUsersByEmail("legacy@example.com");
  assert.equal(found.length, 1);
  assert.equal(found[0].uid, "legacy", "the document id is the uid to update");
  assert.equal(found[0].id, "legacy");

  await desk.setSubAdmin(found[0].uid, true);
  assert.equal(app.data("users/legacy").isSubAdmin, true);
});

test("the desk page and dashboard route sub-admins to the desk, and the rules tolerate a missing flag", async () => {
  const deskPage = await fs.readFile(path.join(root, "subadmin-desk.html"), "utf8");
  assert.match(deskPage, /deskStatus\(user\)/, "the desk decides access from the role flags, not isAdmin alone");
  assert.match(deskPage, /access\.canAccessDesk/, "admins and appointed sub-admins both enter");
  assert.match(deskPage, /id="deskTeamLink" hidden/, "Desk Team starts hidden");
  assert.match(deskPage, /teamLink\.hidden = !access\.isAdmin/, "only administrators see the Desk Team link");

  const dashboard = await fs.readFile(path.join(root, "dashboard.html"), "utf8");
  assert.match(dashboard, /id="setDeskRow"[^>]*hidden/, "the dashboard desk row starts hidden");
  assert.match(dashboard, /href="subadmin-desk\.html"/, "the dashboard links appointed sub-admins to their desk");
  assert.match(dashboard, /status\.isAdmin \|\| status\.isSubAdmin/, "the desk row shows for admins and sub-admins");

  /* The dashboard menu carries the desk as a proper menu button, not only the
     quiet settings row: an appointed member should not have to know the page
     address. It starts hidden and is revealed from the same role flags. */
  assert.match(dashboard, /<a class="nav-item" href="subadmin-desk\.html" id="navDeskLink"[^>]*hidden/,
    "the mail desk menu button starts hidden");
  assert.match(dashboard, /\$\("navDeskLink"\)\.hidden = !canUseDesk/,
    "the menu button appears for admins and appointed sub-admins");
  assert.match(dashboard, /const canUseDesk = Boolean\(status\.isAdmin \|\| status\.isSubAdmin\)/,
    "one role check decides both desk entry points");

  /* Appointed desk accounts ask the seller for things the way the Sales
     Review screen does — the code, the prompt, or a question of their own. */
  const deskJs = await fs.readFile(path.join(root, "js/emaildesk.js"), "utf8");
  assert.match(deskJs, /export async function messageSeller\(job, text, user\)/,
    "the desk can send the seller a message");
  assert.match(deskPage, /data-act="message"/, "the desk card offers the message box");
  assert.match(deskPage, /messageSeller\(mail, text, me\)/, "the desk card sends through the shared module");

  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");
  assert.match(rules, /\.data\.get\('isSubAdmin', false\) == true/, "a profile without the flag reads as not a sub-admin, not an error");
  assert.match(rules, /'adminReply', 'adminReplyAt', 'adminReplyBy'/,
    "a sub-admin holding a mail may write the seller-facing message");

  const adminJs = await fs.readFile(path.join(root, "js/admin.js"), "utf8");
  assert.match(adminJs, /getDocFromServer/, "role checks read the server copy, not a pre-promotion cache");
});
