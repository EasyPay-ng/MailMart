import { auth, onAuthStateChanged } from "./firebase.js";
import { adminStatus, showAccessCheckFailure } from "./admin.js";
import { timestampMs } from "./notification-policy.js";
import { loadCommunityPost, moderateCommunityReport, watchOpenCommunityReports } from "./community.js";

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (character) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
const reasonLabel = {
  spam: "Spam or misleading content",
  harassment: "Harassment or bullying",
  scam: "Scam or unsafe request",
  inappropriate: "Inappropriate content",
  other: "Other"
};
let adminUser = null;
let reports = [];
let reportsStop = null;
let renderId = 0;
const postCache = new Map();
const busy = new Set();

function notice(text, kind = "info") {
  const node = $("moderationNotice");
  node.textContent = text || "";
  node.className = "community-notice" + (kind === "info" ? "" : " " + kind);
  node.hidden = !text;
}
function dateLabel(value) {
  const ms = timestampMs(value);
  return ms ? new Date(ms).toLocaleString() : "Just now";
}
async function fetchPost(postId) {
  if (!postCache.has(postId)) {
    postCache.set(postId, loadCommunityPost(postId).then((snapshot) => snapshot.exists()
      ? { id: snapshot.id, ...snapshot.data() }
      : null).catch(() => null));
  }
  return postCache.get(postId);
}
async function renderReports() {
  const thisRender = ++renderId;
  $("openReportCount").textContent = String(reports.length);
  if (!reports.length) {
    $("reportList").innerHTML = '<div class="community-empty">No open reports. New member reports will appear here.</div>';
    return;
  }
  const rows = await Promise.all(reports.map(async (report) => ({ report, post: await fetchPost(report.postId) })));
  if (thisRender !== renderId) return;
  $("reportList").innerHTML = rows.map(({ report, post }) => {
    const key = `${report.postId}:${report.reporterUid}`;
    const removed = !post || post.status !== "published";
    const body = post ? esc(post.body).replace(/\r?\n/g, "<br>") : "The reported post is no longer available.";
    const image = post?.image?.startsWith("data:image/jpeg;base64,")
      ? `<img class="moderation-image" src="${esc(post.image)}" alt="Image attached to reported post" loading="lazy">`
      : "";
    return `<article class="moderation-card">
      <header><div><p class="community-eyebrow">${esc(reasonLabel[report.reason] || report.reason || "Member report")}</p><h2>Reported post by ${esc(post?.authorName || "an unavailable member")}</h2></div><time>${esc(dateLabel(report.createdAt))}</time></header>
      <p class="moderation-meta">Reporter: ${esc(report.reporterUid)} · Post: ${esc(report.postId)}${removed ? " · <b>Removed</b>" : ""}</p>
      <div class="moderation-post"><p>${body}</p>${image}</div>
      ${report.details ? `<p class="moderation-details"><b>Member context:</b> ${esc(report.details)}</p>` : ""}
      <div class="moderation-actions">
        <button type="button" class="btn ghost small" data-moderate="dismiss" data-postid="${esc(report.postId)}" data-reporter="${esc(report.reporterUid)}" ${busy.has(key) ? "disabled" : ""}>Dismiss report</button>
        ${removed ? "" : `<button type="button" class="btn bad small" data-moderate="remove" data-postid="${esc(report.postId)}" data-reporter="${esc(report.reporterUid)}" ${busy.has(key) ? "disabled" : ""}>Remove post &amp; close report</button>`}
      </div>
    </article>`;
  }).join("");
}

$("reportList").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-moderate]");
  if (!button || !adminUser) return;
  const removePost = button.dataset.moderate === "remove";
  if (removePost && !window.confirm("Remove this post from community feeds and close the report? This action cannot be undone.")) return;
  const postId = button.dataset.postid;
  const reporterUid = button.dataset.reporter;
  const key = `${postId}:${reporterUid}`;
  if (busy.has(key)) return;
  busy.add(key);
  renderReports();
  try {
    await moderateCommunityReport({ adminUser, postId, reporterUid, removePost });
    postCache.delete(postId);
    notice(removePost ? "Post removed and report closed." : "Report dismissed.", "good");
  } catch (error) {
    console.error(error);
    notice(error.message || "Could not moderate this report.", "bad");
  } finally {
    busy.delete(key);
    renderReports();
  }
});

onAuthStateChanged(auth, async (user) => {
  if (reportsStop) reportsStop();
  if (!user) { window.location.href = "login.html"; return; }
  const access = await adminStatus(user);
  if (!access.isAdmin) {
    if (access.error) return showAccessCheckFailure(access.error);
    window.location.href = "dashboard.html";
    return;
  }
  adminUser = user;
  $("moderationLoading").hidden = true;
  $("moderationApp").hidden = false;
  reportsStop = watchOpenCommunityReports((rows) => {
    reports = rows;
    renderReports();
  }, (error) => {
    console.error("Community reports could not be loaded:", error);
    $("reportList").innerHTML = '<div class="community-empty">Could not load reports. Check Firestore rules and indexes, then reload.</div>';
  });
});
