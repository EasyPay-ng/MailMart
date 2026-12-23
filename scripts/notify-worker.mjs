// Scheduled notification sender.
//
// Run by .github/workflows/notify-cron.yml on a schedule. It uses the Firebase
// Admin SDK to read Firestore and send server-side email and Web Push alerts,
// because a static site cannot notice changes while nobody has a tab open.
//
// What it does, in order:
//   1. Publishes the VAPID public key to settings/webPush for browsers.
//   2. Reads settings/notifications — the administrator's policy.
//   3. Finds records changed since the last complete run (at most 24 hours)
//      and recent all-member announcements.
//   4. Folds them through js/notification-policy.js, the same pure module the
//      in-app bell uses, so the channels agree about what happened.
//   5. Groups each person's pending alerts (unless digests are disabled).
//   6. Queues email in `mail` for Firebase Trigger Email, sends Web Push to
//      each registered device, and records each channel in notifyLog.
//
// Environment:
//   FIREBASE_SERVICE_ACCOUNT   service-account JSON (required unless
//                              GOOGLE_APPLICATION_CREDENTIALS is set)
//   VAPID_PUBLIC_KEY           Web Push key pair; push is skipped without both
//   VAPID_PRIVATE_KEY
//   VAPID_SUBJECT              https: or mailto: contact for push services
//   LOOKBACK_MINUTES           minimum scan window (default 20)
//   MAX_PUSHES_PER_RUN         push-message safety cap (default 500)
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
import { pushPayload, sendToDevices, scanStart } from "./web-push-sender.mjs";

function positiveInteger(value, fallback, minimum = 1) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.floor(parsed)) : fallback;
}

const LOOKBACK_MINUTES = positiveInteger(process.env.LOOKBACK_MINUTES || 20, 20, 5);
const BROADCAST_LOOKBACK_HOURS = 24;
const VAPID_PUBLIC_KEY = String(process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE_KEY = String(process.env.VAPID_PRIVATE_KEY || "").trim();
const VAPID_SUBJECT = String(process.env.VAPID_SUBJECT || "https://easypay-ng.github.io/MailMart/");
const MAX_PUSHES = positiveInteger(process.env.MAX_PUSHES_PER_RUN || 500, 500);
const SCAN_LIMIT = 300;
const MAX_DEVICES_PER_USER = 10;
const MAX_EMAILS = positiveInteger(process.env.MAX_EMAILS_PER_RUN || 250, 250);
const MAX_KEYS_PER_MESSAGE = 400; // 400 log writes + the mail document stays below Firestore's 500-write limit.
const DASHBOARD_URL = String(process.env.MAILMART_DASHBOARD_URL || DEFAULT_MAILMART_DASHBOARD_URL);
const DRY_RUN = /^(1|true|yes)$/i.test(String(process.env.DRY_RUN || ""));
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

// `scan` collects what stops the cursor advancing past unprocessed records.
async function changedSince(db, collectionName, since, scan) {
  try {
    const snap = await db.collection(collectionName)
      .where("updatedAt", ">", since)
      .limit(SCAN_LIMIT)
      .get();
    const rows = snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    // Results are oldest first, so a full page means newer ones remain.
    if (rows.length === SCAN_LIMIT) scan.resumeAt.push(timestampMs(rows.at(-1).updatedAt));
    return rows;
  } catch (error) {
    console.warn(`Could not scan ${collectionName}:`, error.message);
    scan.failed = true;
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

async function userDevices(db, uid) {
  const snap = await db.collection(`pushSubscriptions/${uid}/devices`).limit(MAX_DEVICES_PER_USER).get();
  return snap.docs.map((doc) => ({ ref: doc.ref, ...doc.data() }));
}

/** Every account with a registered device, for announcements. */
async function pushUids(db) {
  const snap = await db.collectionGroup("devices").get();
  return new Set(snap.docs
    .filter((doc) => doc.ref.parent.parent?.parent.id === "pushSubscriptions")
    .map((doc) => doc.ref.parent.parent.id));
}

function notificationLogPath(key, uid, channel) {
  return `notifyLog/${key}::${uid}::${channel}`;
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

async function main() {
  const config = credential();
  if (!config) {
    console.log("::warning::No Firebase credential is configured; scheduled notifications were not sent.");
    console.log("Add FIREBASE_SERVICE_ACCOUNT as a repository secret to enable them.");
    return;
  }
  initializeApp({ credential: config });
  const db = getFirestore();

  let send = null;
  if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    // A bad key must not take email down with it.
    try {
      const { default: webpush } = await import("web-push");
      webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
      send = webpush.sendNotification.bind(webpush);
      if (!DRY_RUN) await db.doc("settings/webPush").set({ publicKey: VAPID_PUBLIC_KEY });
    } catch (error) {
      console.log(`::error::Web Push is misconfigured: ${error.message}`);
      process.exitCode = 1;
    }
  } else {
    console.log("::warning::VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY secrets are not set; push alerts were not sent.");
  }

  const policyDoc = await db.doc("settings/notifications").get();
  const policy = resolvePolicy(policyDoc.exists ? policyDoc.data() : null);
  const emailEnabled = policy.channels.email !== false;
  const pushEnabled = Boolean(send) && policy.channels.push !== false;
  if (!emailEnabled && !pushEnabled) {
    console.log("Email and push delivery are both off or unconfigured. Nothing to do.");
    return;
  }

  const startedAt = Date.now();
  const cursorRef = db.doc("notifyState/cursor");
  const cursor = await cursorRef.get();
  const lookbackMs = LOOKBACK_MINUTES * 60 * 1000;
  const sinceMs = scanStart({
    now: startedAt,
    lookbackMs,
    lastRunMs: cursor.exists ? timestampMs(cursor.data().lastRunAt) : 0
  });
  const scan = { failed: false, resumeAt: [] };
  const since = Timestamp.fromMillis(sinceMs);
  const broadcastLookbackMs = emailEnabled
    ? BROADCAST_LOOKBACK_HOURS * 60 * 60 * 1000
    : startedAt - sinceMs;
  const broadcastSinceMs = Date.now() - broadcastLookbackMs;

  const [orders, transactions, socialRequests, rentals, kyc, admins, announcementsDoc] = await Promise.all([
    changedSince(db, "orders", since, scan),
    changedSince(db, "transactions", since, scan),
    changedSince(db, "socialRequests", since, scan),
    changedSince(db, "rentals", since, scan),
    changedSince(db, "kyc", since, scan),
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
  const pushBroadcasts = pushEnabled
    ? broadcasts.filter((item) => timestampMs(item?.createdAt) >= sinceMs)
    : [];
  const activeBroadcastsById = new Map(
    [...emailBroadcasts, ...pushBroadcasts].map((item) => [item.id, item])
  );
  const activeBroadcasts = [...activeBroadcastsById.values()];

  // For all-member announcements, build the recipient set from every account
  // email and every registered device. Completion markers keep a delivered
  // announcement from rescanning the whole user collection for the rest of the
  // 24-hour retry window.
  const profiles = new Map();
  if (emailBroadcasts.length) {
    for (const [uid, profile] of await allUserProfiles(db)) profiles.set(uid, profile);
  }
  const subscribers = pushBroadcasts.length ? await pushUids(db) : new Set();

  const broadcastUids = [...new Set([...profiles.keys(), ...subscribers])];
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
  // a push alert that has not yet been sent (or vice versa).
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
  // Push keeps the scan window even when email retries an announcement for up
  // to 24 hours.
  const pushPairs = pushEnabled ? pairs.filter(({ alert, uid }) =>
    alert.kind !== "broadcast" || (alert.at >= sinceMs && subscribers.has(uid))) : [];

  const emailLogDocuments = emailPairs.length
    ? await readDocuments(db, emailPairs.map(({ alert, uid }) => notificationLogPath(alert.key, uid, "email")))
    : new Map();
  const pushLogDocuments = pushPairs.length
    ? await readDocuments(db, pushPairs.map(({ alert, uid }) => notificationLogPath(alert.key, uid, "push")))
    : new Map();

  if (emailEnabled) {
    await fillProfiles(db, profiles, emailPairs.filter(({ alert, uid }) =>
      !emailLogDocuments.get(notificationLogPath(alert.key, uid, "email"))?.exists).map(({ uid }) => uid));
  }

  const pendingEmail = new Map();
  const processedEmailPairs = new Set();
  const missingEmailPairs = [];
  const pendingPush = new Map();
  let emailSkipped = 0;
  let pushSkipped = 0;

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

  for (const { alert, uid } of pushPairs) {
    if (pushLogDocuments.get(notificationLogPath(alert.key, uid, "push"))?.exists) { pushSkipped += 1; continue; }
    if (!pendingPush.has(uid)) pendingPush.set(uid, []);
    pendingPush.get(uid).push(alert);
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

  let pushAttempted = 0;
  let pushSent = 0;
  let pushFailed = 0;
  let pushDeferred = false;

  for (const [uid, list] of pendingPush) {
    let devices;
    try {
      devices = await userDevices(db, uid);
    } catch (error) {
      pushFailed += 1;
      console.warn(`could not read devices → ${uid}: ${error.message}`);
      continue;
    }
    for (const message of makeMessages(list, combine)) {
      if (!devices.length) { pushSkipped += 1; continue; }
      if (pushAttempted >= MAX_PUSHES) {
        pushDeferred = true;
        break;
      }
      pushAttempted += 1;

      if (DRY_RUN) {
        console.log(`[dry run] push → ${uid} ← ${message.title}\n${message.message}`);
        pushSent += 1;
        continue;
      }

      try {
        const result = await sendToDevices(send, devices, pushPayload(message));
        await Promise.all(result.gone.map((device) => device.ref.delete()));
        devices = devices.filter((device) => !result.gone.includes(device));
        for (const detail of result.errors) console.warn(`push failed → ${uid}: ${detail}`);
        if (result.delivered) {
          // Logged once any device has it, so the others are not alerted twice.
          await writeNotificationLogs(db, uid, message.keys, message, "push");
          pushSent += 1;
        } else if (result.errors.length) {
          pushFailed += 1;
        } else {
          pushSkipped += 1;
        }
      } catch (error) {
        pushFailed += 1;
        console.warn(`push failed → ${uid}: ${error.message}`);
      }
    }
    if (pushDeferred) break;
  }

  // Move the cursor only past work that is finished; anything else is scanned
  // again next run, and notifyLog stops repeats.
  if (!DRY_RUN && !scan.failed && !emailFailed && !emailDeferred && !pushFailed && !pushDeferred) {
    await cursorRef.set({ lastRunAt: Timestamp.fromMillis(Math.min(startedAt, ...scan.resumeAt)) });
  }

  console.log(`Email notifications: ${DRY_RUN ? "would queue" : "queued"} ${emailQueued} message(s), ` +
    `${emailSkipped} skipped, ${emailFailed} failed${emailDeferred ? `, ${emailDeferred} deferred by the per-run cap` : ""}.`);
  console.log(`Push alerts: ${DRY_RUN ? "would send" : "sent"} ${pushSent} message(s), ` +
    `${pushSkipped} skipped, ${pushFailed} failed${pushDeferred ? ", rest deferred by the per-run cap" : ""}.`);
  if (emailFailed || pushFailed) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Scheduled notification sender failed:", error);
  process.exitCode = 1;
});
