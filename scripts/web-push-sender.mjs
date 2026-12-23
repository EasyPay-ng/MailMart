// Delivery and scan-window helpers for scripts/notify-worker.mjs. Kept free of
// Firebase so they can be tested offline.

import { isAllowedPushEndpoint } from "../js/notification-policy.js";

/** Push messages are capped near 4 KB once encrypted; stay well inside it. */
export function pushPayload(message, { url = "dashboard.html" } = {}) {
  const clip = (value, max) => {
    const text = String(value ?? "");
    return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
  };
  return JSON.stringify({
    title: clip(message.title, 100) || "MailMart",
    body: clip(message.message, 700),
    tag: message.keys?.[0] || "mailmart",
    url
  });
}

/**
 * Send one payload to each of a person's devices. `send` is web-push's
 * sendNotification. Devices the push service no longer knows are returned in
 * `gone` so the caller can delete them.
 */
export async function sendToDevices(send, devices, payload) {
  const result = { delivered: 0, gone: [], errors: [] };
  await Promise.all(devices.map(async (device) => {
    // The endpoint is browser-supplied: never POST to an arbitrary host.
    if (!isAllowedPushEndpoint(device.endpoint)) {
      result.gone.push(device);
      return;
    }
    try {
      await send(
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        payload,
        { TTL: 24 * 60 * 60, timeout: 10000 }
      );
      result.delivered += 1;
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 410) result.gone.push(device);
      else result.errors.push(error?.statusCode ? `push service answered ${error.statusCode}` : String(error?.message));
    }
  }));
  return result;
}

const OVERLAP_MS = 5 * 60 * 1000;
export const MAX_CATCH_UP_MS = 24 * 60 * 60 * 1000;

/**
 * Where to start scanning. GitHub often runs a "every 5 minutes" schedule hours
 * apart, so a fixed window loses events: reach back to the last complete run,
 * at most 24 hours.
 */
export function scanStart({ now, lookbackMs, lastRunMs = 0 }) {
  const fixed = now - lookbackMs;
  if (!lastRunMs) return fixed;
  return Math.min(fixed, Math.max(now - MAX_CATCH_UP_MS, lastRunMs - OVERLAP_MS));
}
