// Scheduled notification sender.
//
// Run by .github/workflows/notify-cron.yml every five minutes. It uses the
// Firebase Admin SDK to read Firestore and queue server-side email/phone
// alerts, because a static site cannot notice changes while nobody has a tab open.
//
// What it does, in order:
//   1. Reads settings/notifications — the administrator's channel, audience
//      and event policy.
//   2. Finds recently changed records and recent all-member announcements.
//   3. Folds them through js/notification-policy.js, the same pure module the
//      in-app bell uses, so the channels agree about what happened.
//   4. Resolves registered account emails and opted-in ntfy subscriptions.
//   5. Groups each person's pending alerts into one email and/or phone alert
//      (unless the administrator disabled digests).
//   6. Queues email in `mail` for Firebase Trigger Email, publishes optional
//      ntfy alerts, and records each channel separately in notifyLog.
//
// Firebase credentials stay in GitHub Secrets. This worker never sends them
// to the browser. Email delivery also requires the Firebase Trigger Email
// extension and its SMTP configuration; see README.md → Notifications.
//
// Environment:
//   FIREBASE_SERVICE_ACCOUNT   service-account JSON (required unless
//                              GOOGLE_APPLICATION_CREDENTIALS is set)
//   LOOKBACK_MINUTES           how far back to scan changed records (default 20)
//   NTFY_BASE                  server to publish to (default https://ntfy.sh)
//   MAX_SENDS_PER_RUN          phone-message safety cap (default 25)
//   MAX_EMAILS_PER_RUN         queued-email safety cap (default 250)
//   MAILMART_DASHBOARD_URL     HTTPS dashboard link in emails (optional)
//   DRY_RUN=1                  log notifications instead of sending/queueing

import { readFileSync } from "node:fs";
import { initializeApp, cert as certCredential } from "firebase-admin/app";
import { FieldPath, getFirestore, Timestamp } from "firebase-admin/firestore";
import {
  resolvePolicy,
  collectAlerts,
  buildDigest,
  notificationKey,
  timestampMs
} from "../js/notification-policy.js";
import {
  DEFAULT_MAILMART_DASHBOARD_URL,
  buildNotificationEmail,
  normalizeEmailAddress,
  notificationMailDocumentId
} from "./notification-email.mjs";

function positiveInteger(value, fallback, minimum = 1) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.floor(parsed)) : fallback;
}

const LOOKBACK_MINUTES = positiveInteger(process.env.LOOKBACK_MINUTES || 20, 20, 5);
const BROADCAST_LOOKBACK_HOURS = 24;
const NTFY_BASE = String(process.env.NTFY_BASE || "https://ntfy.sh").replace(/\/+$/, "");
const MAX_PHONE_SENDS = positiveInteger(process.env.MAX_SENDS_PER_RUN || 25, 25);
const MAX_EMAILS = positiveInteger(process.env.MAX_EMAILS_PER_RUN || 250, 250);
const MAX_KEYS_PER_MESSAGE = 400; // 400 log writes + the mail document stays below Firestore's 500-write limit.
const DASHBOARD_URL = String(process.env.MAILMART_DASHBOARD_URL || DEFAULT_MAILMART_DASHBOARD_URL);
const DRY_RUN = /^(1|true|yes)$/i.test(String(process.env.DRY_RUN || ""));
/** ntfy.sh accepts a burst of 60 requests then one every 5 seconds. */
const PHONE_PAUSE_MS = 250;
const USER_PAGE_SIZE = 500;
const READ_CHUNK_SIZE = 250;

function credential() {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (inline && inline.trim()) {
    try {
      return certCredential(JSON.parse(inline));
    } catch (error) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON: " + error.message);
    }
  }
  const file = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (file) {
    try {
      return certCredential(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      throw new Error(`Could not read ${file}: ${error.message}`);
    }
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function changedSince(db, collectionName, since) {
  try {
    const snap = await db.collection(collectionName)
      .where("updatedAt", ">", since)
      .limit(300)
      .get();
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  } catch (error) {
    console.warn(`Could not scan ${collectionName}:`, error.message);
    return [];
  }
}

async function adminUids(db) {
  try {
    const snap = await db.collection("users").where("isAdmin", "==", true).limit(20).get();
    return snap.docs.map((doc) => doc.id);
  } catch (error) {
    console.warn("Could not resolve administrators:", error.message);
    return [];
  }
}

/** Read a set of Firestore paths in bounded multi-get calls. */
async function readDocuments(db, paths) {
  const uniquePaths = [...new Set(paths)];
  const documents = new Map();
  for (let offset = 0; offset < uniquePaths.length; offset += READ_CHUNK_SIZE) {
    const chunk = uniquePaths.slice(offset, offset + READ_CHUNK_SIZE);
    const snapshots = await db.getAll(...chunk.map((path) => db.doc(path)));
    snapshots.forEach((snapshot, index) => documents.set(chunk[index], snapshot));
  }
  return documents;
}

/** Cache member profiles in pages; announcements can address every account. */
async function allUserProfiles(db) {
  const profiles = new Map();
  let cursor = null;

  while (true) {
    let query = db.collection("users").orderBy(FieldPath.documentId()).limit(USER_PAGE_SIZE);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    for (const doc of snapshot.docs) profiles.set(doc.id, doc.data());
    if (snapshot.size < USER_PAGE_SIZE) break;
    cursor = snapshot.docs[snapshot.docs.length - 1];
  }

  return profiles;
}

async function fillProfiles(db, cache, uids) {
  const missing = [...new Set(uids)].filter((uid) => !cache.has(uid));
  const docs = await readDocuments(db, missing.map((uid) => `users/${uid}`));
  for (const uid of missing) {
    const snapshot = docs.get(`users/${uid}`);
    cache.set(uid, snapshot?.exists ? snapshot.data() : null);
  }
}

async function fillSubscriptions(db, cache, uids) {
  const missing = [...new Set(uids)].filter((uid) => !cache.has(uid));
  const docs = await readDocuments(db, missing.map((uid) => `pushSubscriptions/${uid}`));
  for (const uid of missing) {
    const snapshot = docs.get(`pushSubscriptions/${uid}`);
    cache.set(uid, snapshot?.exists ? { id: snapshot.id, ...snapshot.data() } : null);
  }
}

function notificationLogPath(key, uid, channel) {
  // Keep the original phone-log path so existing ntfy deliveries remain
  // de-duplicated after this worker grows a second channel.
  const suffix = channel === "email" ? "::email" : "";
  return `notifyLog/${key}::${uid}${suffix}`;
}

function broadcastEmailCompletionPath(broadcastId) {
  const key = notificationKey("admin_broadcast", "broadcast", broadcastId);
  return `notifyLog/${key}::__mailmart_email_complete__`;
}

function recipientPairKey(alertKey, uid) {
  return JSON.stringify([alertKey, uid]);
}

function logData(uid, key, message, channel, now, status) {
  const [eventId = "", kind = "", ...recordIdParts] = String(key).split(":");
  return {
    uid,
    eventId,
    kind,
    recordId: recordIdParts.join(":"),
    title: message.title,
    channel,
    status: status || (channel === "email" ? "queued" : "sent"),
    digest: message.count > 1,
    covered: message.count,
    ...(channel === "email"
      ? (status === "skipped_no_email" ? { skippedAt: now } : { queuedAt: now })
      : { sentAt: now })
  };
}

function makeMessages(alerts, combine) {
  if (!combine) {
    return alerts.map((alert) => ({
      title: alert.title,
      message: alert.body,
      keys: [alert.key],
      count: 1,
      digest: false
    }));
  }

  const messages = [];
  for (let offset = 0; offset < alerts.length; offset += MAX_KEYS_PER_MESSAGE) {
    const message = buildDigest(alerts.slice(offset, offset + MAX_KEYS_PER_MESSAGE));
    if (message) messages.push(message);
  }
  return messages;
}

function isAlreadyExists(error) {
  return error?.code === 6 || error?.code === "already-exists" || /already exists/i.test(String(error?.message || ""));
}

async function writeNotificationLogs(db, uid, keys, message, channel) {
  for (let offset = 0; offset < keys.length; offset += MAX_KEYS_PER_MESSAGE) {
    const batch = db.batch();
    const now = Timestamp.now();
    for (const key of keys.slice(offset, offset + MAX_KEYS_PER_MESSAGE)) {
      batch.set(db.doc(notificationLogPath(key, uid, channel)), logData(uid, key, message, channel, now));
    }
    await batch.commit();
  }
}

async function writeSkippedEmailLogs(db, pairs) {
  for (let offset = 0; offset < pairs.length; offset += MAX_KEYS_PER_MESSAGE) {
    const batch = db.batch();
    const now = Timestamp.now();
    for (const { alert, uid } of pairs.slice(offset, offset + MAX_KEYS_PER_MESSAGE)) {
      const data = logData(uid, alert.key, { title: alert.title, count: 1 }, "email", now, "skipped_no_email");
      data.reason = "no_valid_registered_email";
      batch.set(db.doc(notificationLogPath(alert.key, uid, "email")), data);
    }
    await batch.commit();
  }
}

/**
 * Queue one email in the Firebase Trigger Email extension's `mail` collection.
 * The mail document and email notifyLog rows commit atomically. Its id is
 * based on the recipient plus the oldest alert in the batch, so a retry with
 * a newly arrived alert cannot accidentally resend an already queued digest.
 */
async function queueEmail(db, uid, email, message) {
  if (!message.keys?.length || message.keys.length > MAX_KEYS_PER_MESSAGE) {
    throw new Error("Email alert batch has an invalid number of notification keys.");
  }
  const anchorKey = message.keys[message.keys.length - 1];
  const mailRef = db.doc(`mail/${notificationMailDocumentId(uid, anchorKey)}`);
  const emailContent = buildNotificationEmail(message, { dashboardUrl: DASHBOARD_URL });
  const now = Timestamp.now();
  const mailData = {
    to: email,
    notificationType: "mailmart_notification",
    notificationUid: uid,
    notificationKeys: message.keys,
    message: emailContent
  };

  const batch = db.batch();
  batch.create(mailRef, mailData);
  for (const key of message.keys) {
    batch.set(db.doc(notificationLogPath(key, uid, "email")), logData(uid, key, message, "email", now));
  }

  try {
    await batch.commit();
    return { queued: true, duplicate: false, keys: message.keys };
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;

    // A previous run may have committed the queue row before it stopped
    // reporting success. Recover from the immutable keys stored on that row,
    // rather than overwriting it and causing Trigger Email to send it twice.
    const existing = await mailRef.get();
    const data = existing.exists ? existing.data() : null;
    const existingKeys = Array.isArray(data?.notificationKeys)
      ? [...new Set(data.notificationKeys.filter((key) => typeof key === "string" && key))]
      : [];
    if (data?.notificationUid !== uid || !existingKeys.includes(anchorKey)) {
      throw new Error("A notification email queue id already exists without matching MailMart metadata.");
    }

    const recoveredMessage = {
      title: data.message?.subject || message.title,
      count: existingKeys.length,
      keys: existingKeys
    };
    await writeNotificationLogs(db, uid, existingKeys, recoveredMessage, "email");
    return { queued: true, duplicate: true, keys: existingKeys };
  }
}

/** One ntfy publish. Returns true when the server accepted it. */
async function publish(subscription, message) {
  const base = String(subscription.ntfyBase || NTFY_BASE).replace(/\/+$/, "");
  const response = await fetch(base, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      topic: subscription.topic,
      title: message.title,
      message: message.message,
      tags: ["bell"],
      priority: 3
    })
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`ntfy answered ${response.status}${detail ? ": " + detail.slice(0, 200) : ""}`);
  }
  return true;
}

async function main() {
  const config = credential();
  if (!config) {
    console.log("::warning::No Firebase credential is configured; scheduled notifications were not sent.");
    console.log("Add FIREBASE_SERVICE_ACCOUNT as a repository secret to enable them.");
    return;
  }
  initializeApp({ credential: config });
  const db = getFirestore();

  const policyDoc = await db.doc("settings/notifications").get();
  const policy = resolvePolicy(policyDoc.exists ? policyDoc.data() : null);
  const emailEnabled = policy.channels.email !== false;
  const phoneEnabled = policy.channels.phone !== false;
  if (!emailEnabled && !phoneEnabled) {
    console.log("Email and phone delivery are switched off in settings/notifications. Nothing to do.");
    return;
  }

  const sinceMs = Date.now() - LOOKBACK_MINUTES * 60 * 1000;
  const since = Timestamp.fromMillis(sinceMs);
  const broadcastLookbackMs = emailEnabled
    ? BROADCAST_LOOKBACK_HOURS * 60 * 60 * 1000
    : LOOKBACK_MINUTES * 60 * 1000;
  const broadcastSinceMs = Date.now() - broadcastLookbackMs;

  const [orders, transactions, socialRequests, rentals, kyc, admins, announcementsDoc] = await Promise.all([
    changedSince(db, "orders", since),
    changedSince(db, "transactions", since),
    changedSince(db, "socialRequests", since),
    changedSince(db, "rentals", since),
    changedSince(db, "kyc", since),
    adminUids(db),
    db.doc("settings/announcements").get()
  ]);
  const savedAnnouncements = announcementsDoc.exists && Array.isArray(announcementsDoc.data().items)
    ? announcementsDoc.data().items
    : [];
  const broadcasts = savedAnnouncements.filter((item) =>
    item && typeof item.id === "string" && item.id && timestampMs(item.createdAt) >= broadcastSinceMs);
  const completedEmailBroadcastIds = new Set();
  let emailBroadcasts = [];
  if (emailEnabled && broadcasts.length) {
    const completionDocs = await readDocuments(db, broadcasts.map((item) => broadcastEmailCompletionPath(item.id)));
    for (const item of broadcasts) {
      if (completionDocs.get(broadcastEmailCompletionPath(item.id))?.exists) {
        completedEmailBroadcastIds.add(item.id);
      } else {
        emailBroadcasts.push(item);
      }
    }
  }
  const phoneBroadcasts = phoneEnabled
    ? broadcasts.filter((item) => timestampMs(item?.createdAt) >= sinceMs)
    : [];
  const activeBroadcastsById = new Map(
    [...emailBroadcasts, ...phoneBroadcasts].map((item) => [item.id, item])
  );
  const activeBroadcasts = [...activeBroadcastsById.values()];

  // For all-member announcements, build the recipient set from every account
  // email and every enabled phone subscription. Completion markers keep a
  // delivered announcement from rescanning the whole user collection for the
  // rest of the 24-hour retry window.
  const profiles = new Map();
  const subscriptions = new Map();
  if (emailBroadcasts.length) {
    for (const [uid, profile] of await allUserProfiles(db)) profiles.set(uid, profile);
  }
  if (phoneBroadcasts.length) {
    try {
      const snapshot = await db.collection("pushSubscriptions").where("enabled", "==", true).get();
      for (const doc of snapshot.docs) {
        const subscription = { id: doc.id, ...doc.data() };
        if (subscription.topic) subscriptions.set(doc.id, subscription);
      }
    } catch (error) {
      console.warn("Could not read phone-alert subscribers for announcements:", error.message);
    }
  }

  const broadcastUids = [...new Set([...profiles.keys(), ...subscriptions.keys()])];
  const alerts = collectAlerts({
    orders,
    transactions,
    services: [
      ...socialRequests.map((row) => ({ ...row, _kind: "socialRequests" })),
      ...rentals.map((row) => ({ ...row, _kind: "rentals" }))
    ],
    verifications: kyc,
    broadcasts: activeBroadcasts,
    broadcastUids,
    adminUids: admins,
    policy
  }).filter((alert) => alert.kind === "broadcast" || alert.at >= sinceMs);

  console.log(`Scanned ${orders.length} orders, ${transactions.length} ledger rows, ` +
    `${socialRequests.length + rentals.length} service requests, ${kyc.length} verifications, ` +
    `${broadcasts.length} recent broadcasts. Matched ${alerts.length} alerts.`);

  // One pair per alert/person, even if an upstream recipient list contains a
  // duplicate UID. Channel logs are separate so enabling email never suppresses
  // a phone alert that has not yet been sent (or vice versa).
  const pairsByKey = new Map();
  for (const alert of alerts) {
    for (const uid of alert.recipientUids) {
      if (typeof uid !== "string" || !uid) continue;
      pairsByKey.set(recipientPairKey(alert.key, uid), { alert, uid });
    }
  }
  const pairs = [...pairsByKey.values()];
  const emailPairs = emailEnabled ? pairs.filter(({ alert }) =>
    alert.kind !== "broadcast" || !completedEmailBroadcastIds.has(alert.recordId)) : [];
  // Preserve the original phone look-back and opt-in behavior even when email
  // retries an announcement for up to 24 hours.
  const phonePairs = phoneEnabled ? pairs.filter(({ alert, uid }) =>
    alert.kind !== "broadcast" || (alert.at >= sinceMs && subscriptions.has(uid))) : [];

  const emailLogDocuments = emailPairs.length
    ? await readDocuments(db, emailPairs.map(({ alert, uid }) => notificationLogPath(alert.key, uid, "email")))
    : new Map();
  const phoneLogDocuments = phonePairs.length
    ? await readDocuments(db, phonePairs.map(({ alert, uid }) => notificationLogPath(alert.key, uid, "phone")))
    : new Map();

  const emailNeedsProfile = emailPairs.filter(({ alert, uid }) =>
    !emailLogDocuments.get(notificationLogPath(alert.key, uid, "email"))?.exists);
  const phoneNeedsSubscription = phonePairs.filter(({ alert, uid }) =>
    !phoneLogDocuments.get(notificationLogPath(alert.key, uid, "phone"))?.exists);

  await Promise.all([
    emailEnabled ? fillProfiles(db, profiles, emailNeedsProfile.map(({ uid }) => uid)) : Promise.resolve(),
    phoneEnabled ? fillSubscriptions(db, subscriptions, phoneNeedsSubscription.map(({ uid }) => uid)) : Promise.resolve()
  ]);

  const pendingEmail = new Map();
  const processedEmailPairs = new Set();
  const missingEmailPairs = [];
  const pendingPhone = new Map();
  let emailSkipped = 0;
  let phoneSkipped = 0;

  for (const { alert, uid } of emailPairs) {
    const pairKey = recipientPairKey(alert.key, uid);
    const logPath = notificationLogPath(alert.key, uid, "email");
    if (emailLogDocuments.get(logPath)?.exists) {
      emailSkipped += 1;
      processedEmailPairs.add(pairKey);
      continue;
    }
    const profile = profiles.get(uid);
    const email = normalizeEmailAddress(profile?.email);
    if (!email) {
      emailSkipped += 1;
      // Persist an unaddressable broadcast recipient so completion can be
      // recorded without re-reading every profile for the full retry window.
      if (alert.kind === "broadcast") missingEmailPairs.push({ alert, uid });
      continue;
    }
    if (!pendingEmail.has(uid)) pendingEmail.set(uid, { email, alerts: [] });
    pendingEmail.get(uid).alerts.push(alert);
  }

  if (!DRY_RUN && missingEmailPairs.length) {
    await writeSkippedEmailLogs(db, missingEmailPairs);
    for (const { alert, uid } of missingEmailPairs) processedEmailPairs.add(recipientPairKey(alert.key, uid));
  }

  for (const { alert, uid } of phonePairs) {
    const logPath = notificationLogPath(alert.key, uid, "phone");
    if (phoneLogDocuments.get(logPath)?.exists) { phoneSkipped += 1; continue; }
    const subscription = subscriptions.get(uid);
    if (!subscription || subscription.enabled !== true || !subscription.topic) { phoneSkipped += 1; continue; }
    if (!pendingPhone.has(uid)) pendingPhone.set(uid, { subscription, alerts: [] });
    pendingPhone.get(uid).alerts.push(alert);
  }

  const combine = policy.channels.digest !== false;
  const emailQueue = [];
  for (const [uid, { email, alerts: list }] of pendingEmail) {
    for (const message of makeMessages(list, combine)) emailQueue.push({ uid, email, message });
  }

  let emailAttempted = 0;
  let emailQueued = 0;
  let emailFailed = 0;
  let emailDeferred = 0;
  for (const { uid, email, message } of emailQueue) {
    if (emailAttempted >= MAX_EMAILS) {
      emailDeferred = emailQueue.length - emailAttempted;
      console.log(`Reached MAX_EMAILS_PER_RUN (${MAX_EMAILS}); remaining email batches stay unlogged for a later run.`);
      break;
    }
    emailAttempted += 1;
    if (DRY_RUN) {
      console.log(`[dry run] email → ${uid}: ${message.title}\n${message.message}`);
      emailQueued += 1;
      continue;
    }
    try {
      const result = await queueEmail(db, uid, email, message);
      emailQueued += 1;
      for (const key of result.keys) processedEmailPairs.add(recipientPairKey(key, uid));
      console.log(`${result.duplicate ? "already queued" : "queued"} email covering ${result.keys.length} alert(s) → ${uid}`);
    } catch (error) {
      emailFailed += 1;
      console.warn(`email queue failed → ${uid}: ${error.message}`);
    }
  }

  if (!DRY_RUN && emailBroadcasts.length) {
    const completedBroadcasts = emailBroadcasts.filter((broadcast) => emailPairs
      .filter(({ alert }) => alert.kind === "broadcast" && alert.recordId === broadcast.id)
      .every(({ alert, uid }) => processedEmailPairs.has(recipientPairKey(alert.key, uid))));
    if (completedBroadcasts.length) {
      const batch = db.batch();
      const completedAt = Timestamp.now();
      for (const broadcast of completedBroadcasts) {
        batch.set(db.doc(broadcastEmailCompletionPath(broadcast.id)), {
          eventId: "admin_broadcast",
          kind: "broadcast",
          recordId: broadcast.id,
          channel: "email",
          status: "complete",
          completedAt
        });
      }
      await batch.commit();
    }
  }

  let phoneAttempted = 0;
  let phoneSent = 0;
  let phoneFailed = 0;

  for (const [uid, { subscription, alerts: list }] of pendingPhone) {
    const messages = makeMessages(list, combine);
    for (const message of messages) {
      if (phoneAttempted >= MAX_PHONE_SENDS) {
        console.log(`Reached MAX_SENDS_PER_RUN (${MAX_PHONE_SENDS}); remaining phone alerts stay unlogged for a later run.`);
        break;
      }
      phoneAttempted += 1;

      if (DRY_RUN) {
        console.log(`[dry run] phone → ${uid} ← ${message.title}\n${message.message}`);
        phoneSent += 1;
        continue;
      }

      try {
        await publish(subscription, message);
        await writeNotificationLogs(db, uid, message.keys, message, "phone");
        phoneSent += 1;
        console.log(`sent ${message.count > 1 ? message.count + " alerts as one digest" : "1 alert"} → ${uid}`);
      } catch (error) {
        phoneFailed += 1;
        console.warn(`phone alert failed → ${uid}: ${error.message}`);
      }

      await sleep(PHONE_PAUSE_MS);
    }
    if (phoneAttempted >= MAX_PHONE_SENDS) break;
  }

  console.log(`Email notifications: ${DRY_RUN ? "would queue" : "queued"} ${emailQueued} message(s), ` +
    `${emailSkipped} skipped, ${emailFailed} failed${emailDeferred ? `, ${emailDeferred} deferred by the per-run cap` : ""}.`);
  console.log(`Phone alerts: ${DRY_RUN ? "would send" : "sent"} ${phoneSent} message(s), ` +
    `${phoneSkipped} skipped, ${phoneFailed} failed.`);
  if (emailFailed || phoneFailed) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Scheduled notification sender failed:", error);
  process.exitCode = 1;
});
