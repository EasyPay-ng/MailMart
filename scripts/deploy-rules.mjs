/**
 * Publish firestore.rules to the live database, then prove that the database
 * is running it.
 *
 * Two calls, both on the Firebase Rules API:
 *
 *   1. create an immutable ruleset from the file in this commit
 *   2. point the `cloud.firestore` release at it
 *
 * and then a third, read-only call that fetches the release back and checks
 * that the ruleset it names contains the version this build expects.
 *
 * Deliberately not `firebase deploy`. That command's first act is to ask the
 * Service Usage API whether the Firestore API is enabled; a service account
 * with rules permission but without serviceusage permission gets 403 there and
 * the deploy dies before sending anything. For five releases this repository
 * reported that death as a green tick — a pipeline judged by `tee` — while the
 * desk reported every new rule as "this account may not do that". Publishing
 * the ruleset directly removes both the CLI and the API check from the path.
 *
 * No dependencies: node:crypto signs the JWT.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  PROJECT, RELEASE, readKey, accessToken, call, explain, fail,
} from "./lib/rules-api.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* The version this build expects, read from the single place that defines it. */
const firebaseSrc = readFileSync(path.join(root, "js/firebase.js"), "utf8");
const versionMatch = /export const RULES_VERSION = "([^"]+)";/.exec(firebaseSrc);
if (!versionMatch) fail("js/firebase.js does not define RULES_VERSION.");
const VERSION = versionMatch[1];

const rulesSrc = readFileSync(path.join(root, "firestore.rules"), "utf8");
if (!rulesSrc.includes(`version == '${VERSION}'`)) {
  fail(
    `firestore.rules does not answer to RULES_VERSION ${VERSION}, so publishing it ` +
    "would leave the site unable to tell which ruleset is live. Fix the pairing first."
  );
}

const key = readKey(process.env.GOOGLE_APPLICATION_CREDENTIALS);
const token = await accessToken(key);
const base = "https://firebaserules.googleapis.com/v1";

/* What is live now? Worth printing even when this run succeeds: a ruleset's
   createTime is how a stale deploy becomes a date rather than an opinion. */
const before = await call(`${base}/${RELEASE}`, token);
if (!before.ok) fail(explain(before.status, `Reading the release ${RELEASE}`, before.body));
console.log(`Live before: ${before.body.rulesetName || "(none)"}`);

/* 1. A new immutable ruleset holding exactly this commit's file. */
const created = await call(`${base}/projects/${PROJECT}/rulesets`, token, {
  method: "POST",
  body: { source: { files: [{ name: "firestore.rules", content: rulesSrc }] } },
});
if (!created.ok) {
  fail(explain(created.status, "Creating a ruleset from firestore.rules", created.body));
}
const rulesetName = created.body.name;
console.log(`Created:     ${rulesetName}`);

/* 2. Point the release at it. This is the step that changes production.
   UpdateRelease takes a wrapper, not the release itself: the fields to change
   go under `release`, and `updateMask` says which of them to touch. Sent flat,
   the API answers 400 "Unknown name rulesetName: Cannot find field" and the
   ruleset is created but never released. */
const updated = await call(`${base}/${RELEASE}`, token, {
  method: "PATCH",
  body: { release: { name: RELEASE, rulesetName }, updateMask: "rulesetName" },
});
if (!updated.ok) {
  fail(
    explain(updated.status, `Pointing ${RELEASE} at the new ruleset`, updated.body) +
    ` The ruleset ${rulesetName} was created but is not live.`
  );
}
console.log(`Released:    ${updated.body.rulesetName || rulesetName}`);

/* 3. Read it back. A deploy that does not check itself is the bug this file
   exists to remove, so the last act is to disbelieve the first two. */
const after = await call(`${base}/${RELEASE}`, token);
if (!after.ok) fail(explain(after.status, "Re-reading the release", after.body));
const live = await call(`${base}/${after.body.rulesetName}`, token);
if (!live.ok) fail(explain(live.status, `Reading ${after.body.rulesetName}`, live.body));

const content = (live.body.source?.files || []).map((file) => file.content || "").join("\n");
console.log(`Published:   ${live.body.createTime || "unknown"}`);
console.log(`Live size:   ${content.length} bytes (repo: ${rulesSrc.length})`);

if (!content.includes(`version == '${VERSION}'`)) {
  fail(
    `The release ${RELEASE} now names ${after.body.rulesetName}, but that ruleset does ` +
    `not contain ${VERSION}. Something else is writing releases for this project ` +
    "(another workflow, or the Firebase console). Nothing about the site is fixed yet."
  );
}

console.log(`\nLive ruleset contains ${VERSION}: the database is running this commit's rules.`);
