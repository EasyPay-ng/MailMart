// Web Push (VAPID) — alerts that arrive with MailMart closed.
//
// The browser subscribes with the VAPID *public* key, and the subscription is
// saved at pushSubscriptions/{uid}/devices/{sha256(endpoint)}, one document per
// device. scripts/notify-worker.mjs signs each message with the private key,
// which only exists as a GitHub secret, and sw.js displays it.
//
// The public key is not typed into the source: the sender publishes it to
// settings/webPush from the same secrets it signs with, so the two cannot drift.
//
// A browser has one push subscription, but may be shared by several accounts.
// It is therefore dropped on sign-out (releasePush) and re-created when an
// account that had turned alerts on signs back in (syncPush).

import { db, doc, getDoc, setDoc, deleteDoc, serverTimestamp } from "./firebase.js";
import { resolvePolicy, POLICY_DOC_PATH, isAppleMobile } from "./notification-policy.js";

const OWNER_KEY = "mailmart.push.owner";
const wantsKey = (uid) => `mailmart.push.on.${uid}`;
const savedKey = (uid) => `mailmart.push.saved.${uid}`;
const RESAVE_MS = 24 * 60 * 60 * 1000;

function read(key) {
  try { return window.localStorage.getItem(key) || ""; } catch { return ""; }
}

function write(key, value) {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch { /* private mode */ }
}

export function pushSupported() {
  return typeof window !== "undefined" && typeof navigator !== "undefined"
    && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function keyBytes(base64Url) {
  const base64 = (base64Url + "=".repeat((4 - (base64Url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function sameBytes(buffer, bytes) {
  const current = new Uint8Array(buffer || []);
  return current.length === bytes.length && current.every((value, index) => value === bytes[index]);
}

async function deviceId(endpoint) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function publicKey() {
  const snap = await getDoc(doc(db, "settings", "webPush"));
  return snap.exists() ? String(snap.data().publicKey || "") : "";
}

async function registration() {
  await navigator.serviceWorker.register("sw.js");
  return navigator.serviceWorker.ready;
}

async function currentSubscription() {
  const worker = await navigator.serviceWorker.getRegistration();
  return worker?.pushManager ? worker.pushManager.getSubscription() : null;
}

/** Subscribe this browser (or reuse its subscription) and save it for `user`. */
async function subscribeAndSave(user, { force = false } = {}) {
  const key = await publicKey();
  if (!key) throw new Error("Push alerts are not set up on MailMart yet. Please try again later.");
  const bytes = keyBytes(key);
  const worker = await registration();
  let subscription = await worker.pushManager.getSubscription();
  // A subscription made for another account, or an old key, cannot be reused.
  const owner = read(OWNER_KEY);
  if (subscription && ((owner && owner !== user.uid)
      || !sameBytes(subscription.options?.applicationServerKey, bytes))) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ||= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });

  const { endpoint, keys } = subscription.toJSON();
  const id = await deviceId(endpoint);
  const [savedId, savedAt] = read(savedKey(user.uid)).split("@");
  if (force || savedId !== id || Date.now() - Number(savedAt) > RESAVE_MS) {
    await setDoc(doc(db, "pushSubscriptions", user.uid, "devices", id), {
      endpoint, p256dh: keys.p256dh, auth: keys.auth, updatedAt: serverTimestamp()
    });
    write(savedKey(user.uid), `${id}@${Date.now()}`);
  }
  write(OWNER_KEY, user.uid);
  write(wantsKey(user.uid), "1");
}

export async function enablePush(user) {
  if (!user) throw new Error("Sign in first.");
  if (!pushSupported()) throw new Error("This browser does not support push alerts.");
  if ((await Notification.requestPermission()) !== "granted") {
    throw new Error("Notifications are blocked. Allow them for this site in your browser settings.");
  }
  await subscribeAndSave(user, { force: true });
}

export async function disablePush(user) {
  if (!user) throw new Error("Sign in first.");
  write(wantsKey(user.uid), "");
  write(savedKey(user.uid), "");
  write(OWNER_KEY, "");
  const subscription = await currentSubscription();
  if (!subscription) return;
  const id = await deviceId(subscription.endpoint);
  await subscription.unsubscribe();
  await deleteDoc(doc(db, "pushSubscriptions", user.uid, "devices", id));
}

/** Is this device currently receiving this account's alerts? */
export async function isPushOn(user) {
  if (!user || !pushSupported() || Notification.permission !== "granted") return false;
  return read(OWNER_KEY) === user.uid && Boolean(await currentSubscription());
}

/** Quietly keep an opted-in device registered. Never prompts. */
export async function syncPush(user) {
  if (!user || !pushSupported()) return;
  try {
    if (read(wantsKey(user.uid)) === "1" && Notification.permission === "granted") {
      await subscribeAndSave(user);
    } else if (read(OWNER_KEY) && read(OWNER_KEY) !== user.uid) {
      await releasePush();
    }
  } catch (error) {
    console.warn("Push alerts could not be refreshed:", error);
  }
}

/**
 * Stop this browser receiving the previous account's alerts. By now that
 * account is signed out, so its document is left behind; the push service
 * reports the endpoint as gone and the sender deletes it.
 */
export async function releasePush() {
  const owner = read(OWNER_KEY);
  if (!owner || !pushSupported()) return;
  try {
    await (await currentSubscription())?.unsubscribe();
    write(savedKey(owner), "");
    write(OWNER_KEY, "");
  } catch (error) {
    console.warn("Push alerts could not be released:", error);
  }
}

/** The Dashboard card: one button to turn push alerts on or off. */
export function mountPushAlerts(user, container) {
  if (!container || !user) return;

  const render = async ({ note = "", tone = "info" } = {}) => {
    let on = false;
    let adminEnabled = true;
    try {
      on = await isPushOn(user);
      const policy = await getDoc(doc(db, ...POLICY_DOC_PATH));
      adminEnabled = resolvePolicy(policy.exists() ? policy.data() : null).channels.push;
    } catch (error) {
      console.warn("Push alert status could not be read:", error);
    }

    let status = on ? "On for this device" : "Off";
    let help = "Turn this on for each phone or computer that should get alerts, even with MailMart closed. They can take a while to arrive.";
    let button = true;
    if (!adminEnabled) {
      status = "Unavailable";
      help = "MailMart has switched push alerts off for everyone right now. The in-app bell still works.";
      button = false;
    } else if (!pushSupported()) {
      status = "Not supported here";
      help = isAppleMobile()
        ? "On iPhone or iPad, first add MailMart to your Home Screen (Share → Add to Home Screen), then open it from there. Needs iOS 16.4 or later."
        : "This browser cannot receive push alerts. Try Chrome, Edge or Firefox.";
      button = false;
    } else if (Notification.permission === "denied") {
      status = "Blocked";
      help = "Notifications are blocked for this site. Allow them in your browser settings, then reload.";
      button = false;
    }

    container.innerHTML = `
      <div class="kv"><span>Status</span><b>${status}</b></div>
      <div class="msg" id="pushAlertMsg"></div>
      ${button ? `<div class="wallet-actions"><button class="btn-fill" type="button" id="pushAlertsToggle">${on ? "Turn push alerts off" : "Turn on push alerts"}</button></div>` : ""}
      <p class="msg">${help}</p>`;
    const message = container.querySelector("#pushAlertMsg");
    if (note) {
      message.className = `msg ${tone}`;
      message.textContent = note;
    }

    const toggle = container.querySelector("#pushAlertsToggle");
    toggle?.addEventListener("click", async () => {
      toggle.disabled = true;
      try {
        await (on ? disablePush(user) : enablePush(user));
        await render({ note: on ? "Push alerts are off on this device." : "Push alerts are on.", tone: on ? "info" : "good" });
      } catch (error) {
        await render({ note: error.message, tone: "bad" });
      }
    });
  };

  render();
}
