/**
 * Read-only: which ruleset is the database actually running, and is it the one
 * in this commit?
 *
 * `npm run verify:rules` — no deploy, no writes. The deploy script calls the
 * same API and does this check itself; this exists so that "what is live?" can
 * be answered at any time, including from a laptop, without publishing
 * anything and without trusting a green tick.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  RELEASE, readKey, accessToken, call, explain, fail,
} from "./lib/rules-api.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* The version this build expects, read from the single place that defines it,
   so the check cannot drift from the app the way the deploy did. */
const firebaseSrc = readFileSync(path.join(root, "js/firebase.js"), "utf8");
const versionMatch = /export const RULES_VERSION = "([^"]+)";/.exec(firebaseSrc);
if (!versionMatch) fail("js/firebase.js does not define RULES_VERSION.");
const VERSION = versionMatch[1];

const rulesSrc = readFileSync(path.join(root, "firestore.rules"), "utf8");
if (!rulesSrc.includes(`version == '${VERSION}'`)) {
  fail(`firestore.rules does not answer to RULES_VERSION ${VERSION}.`);
}

const key = readKey(process.env.GOOGLE_APPLICATION_CREDENTIALS);
const token = await accessToken(key);
const base = "https://firebaserules.googleapis.com/v1";

const release = await call(`${base}/${RELEASE}`, token);
if (!release.ok) fail(explain(release.status, `Reading ${RELEASE}`, release.body));

const rulesetName = release.body.rulesetName;
if (!rulesetName) fail(`The release ${RELEASE} has no ruleset attached.`);

const ruleset = await call(`${base}/${rulesetName}`, token);
if (!ruleset.ok) fail(explain(ruleset.status, `Reading ${rulesetName}`, ruleset.body));

const live = (ruleset.body.source?.files || []).map((file) => file.content || "").join("\n");

console.log(`Live ruleset:    ${rulesetName}`);
console.log(`Published at:    ${ruleset.body.createTime || "unknown"}`);
console.log(`Live size:       ${live.length} bytes`);
console.log(`Repo size:       ${rulesSrc.length} bytes`);
console.log(`Expects marker:  ${VERSION}`);

if (live.includes(`version == '${VERSION}'`)) {
  console.log("\nThe rules the database is running are the rules in this commit.");
  process.exit(0);
}

/* The live ruleset is older than this commit. Name the likely causes in the
   order they actually happen. */
fail(
  `The release ${RELEASE} names ${rulesetName} (published ${ruleset.body.createTime || "unknown"}), ` +
  `and that ruleset does not contain ${VERSION}. The live rules are older than this ` +
  "commit. Run `npm run deploy:rules` (or re-run the Deploy workflow), which publishes " +
  "the ruleset and checks the result instead of trusting an exit code."
);
