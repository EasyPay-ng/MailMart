import test from "node:test";
import assert from "node:assert/strict";
import { pushPayload, sendToDevices, scanStart, MAX_CATCH_UP_MS } from "../scripts/web-push-sender.mjs";

const device = (name, endpoint = `https://fcm.googleapis.com/fcm/send/${name}`) =>
  ({ name, endpoint, p256dh: "p", auth: "a" });

test("push payload stays within the size limit and keeps the alert key as tag", () => {
  const payload = pushPayload({ title: "Order Update", message: "₦".repeat(5000), keys: ["k1"] });
  assert.ok(Buffer.byteLength(payload) < 3000);
  assert.equal(JSON.parse(payload).tag, "k1");
});

test("delivery separates success, expired devices and temporary failures", async () => {
  const called = [];
  const send = async ({ endpoint }) => {
    called.push(endpoint);
    if (endpoint.endsWith("gone")) throw Object.assign(new Error("gone"), { statusCode: 410 });
    if (endpoint.endsWith("busy")) throw Object.assign(new Error("busy"), { statusCode: 503 });
  };
  const result = await sendToDevices(send,
    [device("ok"), device("gone"), device("busy"), device("evil", "https://internal.example/hook")], "{}");
  assert.equal(result.delivered, 1);
  assert.deepEqual(result.gone.map((d) => d.name).sort(), ["evil", "gone"]);
  assert.deepEqual(result.errors, ["push service answered 503"]);
  assert.ok(!called.includes("https://internal.example/hook"), "unknown hosts are never contacted");
});

test("the scan reaches back to the last run, but never more than a day", () => {
  const now = 1_000 * MAX_CATCH_UP_MS;
  const lookbackMs = 20 * 60_000;
  const hour = 3_600_000;
  assert.equal(scanStart({ now, lookbackMs }), now - lookbackMs);
  assert.equal(scanStart({ now, lookbackMs, lastRunMs: now - 6 * hour }), now - 6 * hour - 5 * 60_000);
  assert.equal(scanStart({ now, lookbackMs, lastRunMs: now - 60_000 }), now - lookbackMs);
  assert.equal(scanStart({ now, lookbackMs, lastRunMs: now - 90 * hour }), now - MAX_CATCH_UP_MS);
});
