// Administrator handling for MailMart.
//
// IMPORTANT: this module decides where a user is *sent* after signing in. It
// does not decide what they are *allowed to do*. That is enforced server-side
// by firestore.rules, which only ever permits isAdmin to be true for the
// addresses listed below. Keep the two lists in sync.
//
// One more thing this module is careful about: "not an administrator" and
// "could not ask" are different answers. Firestore refusing the lookup (most
// often because firestore.rules has never been deployed) used to look exactly
// like a plain non-admin, which silently bounced real administrators to the
// dashboard with no explanation. adminStatus() reports which one happened so
// the pages can say so.

import { db, doc, getDocFromServer, firestoreErrorHtml } from "./firebase.js";
import { takeMarketplaceReturn } from "./referrals.js";
import { syncReferralVerification } from "./referral-rewards.js";

export const ADMIN_EMAILS = [
  "baasituoppor01@gmail.com",
  "beniwealth70@gmail.com"
];

export function isAdminEmail(email) {
  if (!email) return false;
  return ADMIN_EMAILS.includes(String(email).trim().toLowerCase());
}

/**
 * Resolve the signed-in user's role flags from their profile document.
 *
 * Returns { isAdmin, isSubAdmin, checked, error }:
 *   isAdmin     – true when the user may use the administrator pages
 *   isSubAdmin  – true when the user may use the sub-administrator mail desk
 *   checked     – true when Firestore actually answered (false = the read failed)
 *   error       – the failure, when there was one
 *
 * The email list is accepted without a lookup so the named administrators
 * still get in if their user document is missing — firestore.rules grants the
 * same privilege, so this is not a bypass. Everything else is decided by
 * users/{uid}.isAdmin / users/{uid}.isSubAdmin.
 *
 * Role reads go to the server (getDocFromServer) rather than the SDK cache:
 * appointment and removal happen while the affected user may already have
 * the app open, and a cached profile would keep saying "not on the desk"
 * after an administrator has added them. Administrators were mostly immune
 * to that because their addresses are allowlisted; sub-admins have no such
 * bypass, so they felt it first.
 */
async function roleStatus(user) {
  if (!user) return { isAdmin: false, isSubAdmin: false, checked: false, error: null };
  const emailAdmin = isAdminEmail(user.email);

  try {
    const snap = await getDocFromServer(doc(db, "users", user.uid));
    const data = snap.exists() ? snap.data() : {};
    return {
      isAdmin: emailAdmin || data.isAdmin === true,
      isSubAdmin: data.isSubAdmin === true,
      checked: true,
      error: null
    };
  } catch (error) {
    console.error("Role lookup failed:", error);
    // An allowlisted administrator address is still an administrator without
    // the profile read (the rules grant the same), but a sub-admin flag can
    // only be known from the document, so report the failure honestly.
    return { isAdmin: emailAdmin, isSubAdmin: false, checked: false, error };
  }
}

/** Resolve the signed-in user's administrator status. */
export async function adminStatus(user) {
  const status = await roleStatus(user);
  return { isAdmin: status.isAdmin, isSubAdmin: status.isSubAdmin, checked: status.checked, error: status.error };
}

/**
 * Resolve whether `user` may sit at the sub-administrator mail desk:
 * administrators may, and so may anyone an administrator has flagged
 * isSubAdmin on their profile. One server read decides both flags, so the
 * desk page never has to ask twice or disagree with itself.
 */
export async function deskStatus(user) {
  const status = await roleStatus(user);
  return {
    isAdmin: status.isAdmin,
    isSubAdmin: status.isSubAdmin,
    canAccessDesk: status.isAdmin || status.isSubAdmin,
    checked: status.checked,
    error: status.error
  };
}

/** Resolve whether `user` is an administrator. */
export async function isAdminUser(user) {
  return (await adminStatus(user)).isAdmin;
}

/**
 * Put the reason an access check could not be completed in front of the user,
 * instead of silently sending them somewhere else. The page stops loading.
 */
export function showAccessCheckFailure(error, what = "administrator access") {
  const html = `<div class="empty">${firestoreErrorHtml(error, what)}</div>`;
  const screen = document.getElementById("loadingScreen");
  if (screen) {
    screen.innerHTML = html;
    screen.style.display = screen.style.display === "none" ? "flex" : screen.style.display;
    return;
  }
  document.body.insertAdjacentHTML("afterbegin", html);
}

/** Send a freshly authenticated user to the admin console or the dashboard. */
export async function redirectAfterAuth(user) {
  await syncReferralVerification(user).catch((error) => console.warn("Referral verification sync failed:", error));
  const returnTo = takeMarketplaceReturn();
  const target = (await isAdminUser(user)) ? "admin.html" : (returnTo || "dashboard.html");
  window.location.href = target;
}
