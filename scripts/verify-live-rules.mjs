/**
 * Ask Firebase which ruleset the database is actually running, and compare it
 * with the one in this repository.
 *
 * Why this exists
 * ---------------
 * A rules deploy can report success and change nothing. `firebase deploy ...
 * | tee log` reports tee's status, not the deploy's, so a failed deploy is a
 * green step; a service account without the Rules Admin role gets a 403 that
 * the step swallows; and a ruleset pasted into the console silently overrides
 * both. The site then runs an older file and every new rule is reported to the
 * user as "this account may not do that" — which is true, and useless.
 *
 * The answer is not another error message on the page. It is to read the live
 * side after the deploy and fail the workflow when the two disagree. A deploy
 * job that cannot lie is worth more than five that claim success.
 *
 * Credentials: GOOGLE_APPLICATION_CREDENTIALS, the same service-account file
 * the deploy step writes. No dependencies — the JWT below is signed with
 * node:crypto so this works on a bare runner.
 */

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PROJECT = process.env.FIREBASE_PROJECT || "mailmartz";
const RELEASE = `projects/${PROJECT}/releases/cloud.firestore`;

function fail(message) {
  console.error(`\n::error title=Live ruleset does not match this commit::${message}`);
  process.exit(1);
}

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

const keyPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
if (!keyPath) fail("GOOGLE_APPLICATION_CREDENTIALS is not set.");

let key;
try {
  key = JSON.parse(readFileSync(keyPath, "utf8"));
} catch (err) {
  fail(`Cannot read the service-account file: ${err.message}`);
}
if (!key.client_email || !key.private_key) {
  fail("The service-account file has no client_email/private_key.");
}

function b64url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/* A signed JWT assertion for the token endpoint. RS256, one hour, the scope
   the Rules API needs. */
function assertion() {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(key.private_key))}`;
}

async function request(url, options) {
  try {
    return await fetch(url, options);
  } catch (err) {
    /* A runner with no route to googleapis is a deploy that cannot be
       confirmed, which is not the same as a deploy that worked. */
    fail(`Could not reach ${new URL(url).host} (${err.message}). The live ruleset could not be checked.`);
  }
}

async function accessToken() {
  const response = await request("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: assertion(),
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    fail(
      `Could not authenticate as ${key.client_email} (${response.status} ` +
      `${body.error || ""} ${body.error_description || ""}). If this is a 403, the ` +
      "service account is not an editor of the Firebase project or the key was revoked."
    );
  }
  return body.access_token;
}

async function api(url, token) {
  const response = await request(url, { headers: { authorization: `Bearer ${token}` } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    fail(
      `${url} answered ${response.status} ${body.error?.message || ""} ` +
      "— the service account cannot read the ruleset it just deployed."
    );
  }
  return body;
}

const token = await accessToken();

/* Which ruleset is attached to the Firestore release right now? */
const release = await api(`https://firebaserules.googleapis.com/v1/${RELEASE}`, token);
const rulesetName = release.rulesetName;
if (!rulesetName) fail(`The release ${RELEASE} has no ruleset attached.`);

const ruleset = await api(`https://firebaserules.googleapis.com/v1/${rulesetName}`, token);
const live = (ruleset.source?.files || []).map((file) => file.content || "").join("\n");

console.log(`Project:        ${PROJECT}`);
console.log(`Service account: ${key.client_email}`);
console.log(`Live ruleset:   ${rulesetName}`);
console.log(`Published at:   ${ruleset.createTime || "unknown"}`);
console.log(`Live size:      ${live.length} bytes`);
console.log(`Repo size:      ${rulesSrc.length} bytes`);
console.log(`Expects marker: ${VERSION}`);

if (live.includes(`version == '${VERSION}'`)) {
  console.log(`\nThe rules the database is running are the rules in this commit.`);
  process.exit(0);
}

/* The deploy "succeeded" and the database is still on an older file. Name the
   likely causes in the order they actually happen. */
fail(
  `The deploy reported success but ${rulesetName} (published ${ruleset.createTime || "unknown"}) ` +
  `does not contain ${VERSION}. The live ruleset is older than this commit. ` +
  "Check, in order: (1) the FIREBASE_SERVICE_ACCOUNT belongs to project mailmartz and has a role " +
  "that can write rules (Firebase Rules Admin / Editor) — a key from another project authenticates " +
  "fine and writes to the wrong project; (2) nobody replaced the ruleset from the Firebase console " +
  `after the deploy — the console write wins until the next deploy; (3) the deploy command itself ` +
  "printed an error that was masked by a pipeline. Re-run this workflow and read the step summary."
);
