/**
 * The two things needed to talk to the Firebase Rules API without a CLI: a
 * service-account access token, and a fetch that reports instead of throwing a
 * stack trace at a CI log.
 *
 * Why not `firebase deploy`: its first act is to ask the Service Usage API
 * whether the Firestore API is enabled. A service account that can write rules
 * but cannot read service enablement — which is what
 * firebase-adminsdk-fbsvc@mailmartz.iam.gserviceaccount.com is — gets 403 there
 * and the deploy dies before a single rule is sent. That is the failure this
 * repository spent five releases reporting as a green tick.
 */

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

export const PROJECT = process.env.FIREBASE_PROJECT || "mailmartz";
export const RELEASE = `projects/${PROJECT}/releases/cloud.firestore`;

export function fail(message) {
  console.error(`\n::error title=Firestore rules::${message}`);
  process.exit(1);
}

/** The public half of the key names its project; a key from another project
 *  authenticates perfectly well and writes to the wrong place. */
export function readKey(keyPath) {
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
  if (key.project_id && key.project_id !== PROJECT) {
    fail(
      `The service-account key belongs to project ${key.project_id}, not ${PROJECT}. ` +
      "It will authenticate fine and deploy into the wrong project, leaving " +
      `${PROJECT} on its old ruleset. Replace the FIREBASE_SERVICE_ACCOUNT secret ` +
      `with a key from ${PROJECT}.`
    );
  }
  console.log(`Service account: ${key.client_email}`);
  console.log(`Project:         ${PROJECT}`);
  return key;
}

function b64url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function assertionFor(key) {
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
    fail(`Could not reach ${new URL(url).host} (${err.message}).`);
  }
}

export async function accessToken(key) {
  const response = await request("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: assertionFor(key),
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    fail(
      `Could not authenticate as ${key.client_email} (${response.status} ` +
      `${body.error || ""} ${body.error_description || ""}). A 403 here means the ` +
      "key was revoked or the service account was deleted."
    );
  }
  return body.access_token;
}

/** Returns { ok, status, body }; callers decide what a failure means, because
 *  the right advice depends on which call was refused. */
export async function call(url, token, { method = "GET", body } = {}) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body: payload };
}

/** The advice that actually gets an administrator unstuck, keyed on the status
 *  code that the API returned. */
export function explain(status, what, body) {
  const detail = body?.error?.message ? ` (${body.error.message})` : "";
  if (status === 403) {
    return (
      `${what} was refused with 403 PERMISSION_DENIED${detail}. The service account ` +
      "cannot write rules in this project. In Firebase Console -> Project settings -> " +
      "Service accounts (or Google Cloud Console -> IAM), give it the " +
      '"Firebase Rules Admin" role (roles/firebaserules.admin), then re-run.'
    );
  }
  if (status === 404) {
    return (
      `${what}: 404${detail}. Either the project id is wrong or Firestore has never ` +
      "been created in this project."
    );
  }
  return `${what} failed (${status})${detail}.`;
}
