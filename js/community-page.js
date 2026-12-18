import { auth, onAuthStateChanged } from "./firebase.js";
import { ensureUserProfile } from "./account.js";
import { fileToBase64 } from "./image.js";
import { COMMUNITY_IMAGE_LIMIT } from "./community-policy.js";
import { timestampMs } from "./notification-policy.js";
import {
  createCommunityPost,
  watchFollowing,
  watchMyReactions,
  watchCommunityFeed,
  setFollowing,
  setPostLike,
  setPostRepost,
  reportCommunityPost,
  removeOwnCommunityPost,
  loadCommunityPost
} from "./community.js";

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (character) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));

const state = {
  user: null,
  profile: null,
  verified: false,
  following: new Set(),
  liked: new Set(),
  reposted: new Set(),
  reported: new Set(),
  mode: "following",
  rows: [],
  image: "",
  feedStop: null,
  renderId: 0,
  originalCache: new Map(),
  busy: new Set(),
  reportPostId: ""
};
let stops = [];

function setNotice(text, kind = "info") {
  const node = $("communityNotice");
  node.textContent = text || "";
  node.className = "community-notice" + (kind === "info" ? "" : " " + kind);
  node.hidden = !text;
}
function setPostMessage(text, kind = "") {
  $("postMessage").textContent = text || "";
  $("postMessage").className = "post-message" + (kind ? " " + kind : "");
}
function setReportMessage(text, kind = "") {
  $("reportMessage").textContent = text || "";
  $("reportMessage").className = "post-message" + (kind ? " " + kind : "");
}
function initials(value) {
  const words = String(value || "M").trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0]?.slice(0, 2) || "M").toUpperCase();
}
function relativeTime(value) {
  const ms = timestampMs(value);
  if (!ms) return "Just now";
  const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}
function verifiedActionLabel() {
  if (state.verified) return "";
  return "Verify your email to use this action.";
}

function startFeed() {
  state.feedStop?.();
  state.rows = [];
  renderFeed();
  state.feedStop = watchCommunityFeed(state.user, state.mode, [...state.following], (rows) => {
    state.rows = rows;
    renderFeed();
  }, (error) => {
    console.warn("Community feed could not be loaded:", error);
    setNotice("The community feed could not be loaded. Check your connection and try again.", "bad");
  });
}

function setMode(mode) {
  if (!["following", "discover"].includes(mode) || state.mode === mode) return;
  state.mode = mode;
  for (const button of document.querySelectorAll("[data-feed-mode]")) {
    const active = button.dataset.feedMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  $("feedDescription").textContent = mode === "following"
    ? "Posts from members you follow."
    : "Recent posts and reposts from MailMart members. Follow people here to add their updates to your Following feed.";
  startFeed();
}

function followButton(uid, name) {
  if (!uid || uid === state.user?.uid) return "";
  const following = state.following.has(uid);
  const disabled = !state.verified || state.busy.has(`follow:${uid}`);
  const label = !state.verified ? "Verify email to follow" : following ? "Following" : "Follow";
  return `<button type="button" class="follow-button${following ? " following" : ""}" data-action="toggle-follow" data-uid="${esc(uid)}" aria-label="${following ? "Unfollow" : "Follow"} ${esc(name || "member")}" ${disabled ? "disabled" : ""}>${label}</button>`;
}

function renderPost(post, { repost = null } = {}) {
  const own = post.authorUid === state.user.uid;
  const liked = state.liked.has(post.id);
  const reposted = state.reposted.has(post.id);
  const busy = state.busy.has(`post:${post.id}`);
  const canAct = state.verified && !own && !busy;
  const body = esc(post.body || "").replace(/\r?\n/g, "<br>");
  const image = typeof post.image === "string" && post.image.startsWith("data:image/jpeg;base64,")
    ? `<img class="post-image" src="${esc(post.image)}" alt="Image shared by ${esc(post.authorName || "a member")}" loading="lazy">`
    : "";
  const followOriginal = followButton(post.authorUid, post.authorName);
  const followReposter = repost && repost.actorUid !== post.authorUid
    ? followButton(repost.actorUid, repost.actorName)
    : "";
  const repostLabel = repost ? `<div class="feed-repost-label"><span aria-hidden="true">↻</span><strong>${esc(repost.actorName || "A member")}</strong> reposted${followReposter ? " " + followReposter : ""}</div>` : "";
  const reportButton = own ? "" : `<button type="button" class="feed-action report" data-action="report" data-postid="${esc(post.id)}" ${state.reported.has(post.id) || !state.verified ? "disabled" : ""}>${state.reported.has(post.id) ? "Reported" : "Report"}</button>`;
  const removeButton = own ? `<button type="button" class="feed-action remove" data-action="remove-post" data-postid="${esc(post.id)}">Remove</button>` : "";
  const actions = `<div class="post-actions">
      <button type="button" class="feed-action${liked ? " active" : ""}" data-action="toggle-like" data-postid="${esc(post.id)}" ${canAct ? "" : "disabled"} aria-pressed="${liked}">${liked ? "♥ Liked" : "♡ Like"}</button>
      <button type="button" class="feed-action${reposted ? " active" : ""}" data-action="toggle-repost" data-postid="${esc(post.id)}" ${canAct ? "" : "disabled"} aria-pressed="${reposted}">↻ ${reposted ? "Reposted" : "Repost"}</button>
      ${reportButton}${removeButton}
    </div>`;
  const countLine = `<div class="post-counters"><span>${Number(post.likeCount || 0)} ${Number(post.likeCount || 0) === 1 ? "like" : "likes"}</span><span>${Number(post.repostCount || 0)} ${Number(post.repostCount || 0) === 1 ? "repost" : "reposts"}</span></div>`;
  return `<article class="feed-card" id="post-${esc(post.id)}">
    ${repostLabel}
    <div class="feed-card-inner">
      <div class="feed-author-row">
        <div class="community-avatar" aria-hidden="true">${esc(initials(post.authorName))}</div>
        <div class="feed-author"><strong>${esc(post.authorName || "MailMart member")}</strong><time datetime="${new Date(timestampMs(post.createdAt) || Date.now()).toISOString()}">${esc(relativeTime(post.createdAt))}</time></div>
        ${followOriginal}
      </div>
      <p class="post-copy">${body}</p>
      ${image}
    </div>
    ${countLine}${actions}
  </article>`;
}

function loadOriginal(postId) {
  const cached = state.originalCache.get(postId);
  if (cached && Date.now() - cached.time < 20000) return cached.promise;
  const promise = loadCommunityPost(postId).then((snapshot) => {
    if (!snapshot.exists()) return null;
    const post = { id: snapshot.id, ...snapshot.data() };
    return post.status === "published" ? post : null;
  }).catch(() => null);
  state.originalCache.set(postId, { time: Date.now(), promise });
  return promise;
}

async function renderFeed() {
  const renderId = ++state.renderId;
  const rows = state.rows.slice(0, 60);
  if (!rows.length) {
    $("feedList").innerHTML = state.mode === "following" && state.following.size === 0
      ? '<div class="community-empty">Your Following feed is quiet. Visit <button type="button" class="inline-link" data-open-discover>Discover</button> to find members and follow their posts.</div>'
      : '<div class="community-empty">No posts here yet. Be the first to share an update.</div>';
    return;
  }

  const cards = await Promise.all(rows.map(async (row) => {
    if (row.kind === "post") return renderPost(row);
    const original = await loadOriginal(row.postId);
    if (!original) return "";
    return renderPost(original, { repost: row });
  }));
  if (renderId !== state.renderId) return;
  const html = cards.filter(Boolean).join("");
  $("feedList").innerHTML = html || '<div class="community-empty">No posts here yet. Reposts of removed posts are hidden.</div>';
}

function openReport(postId) {
  if (!state.verified) {
    setNotice(verifiedActionLabel(), "bad");
    return;
  }
  state.reportPostId = postId;
  $("reportForm").reset();
  setReportMessage("");
  const dialog = $("reportDialog");
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}
function closeReport() {
  const dialog = $("reportDialog");
  if (typeof dialog.close === "function") dialog.close();
  else dialog.removeAttribute("open");
  state.reportPostId = "";
}

async function performAction(button) {
  const action = button.dataset.action;
  const postId = button.dataset.postid;
  const targetUid = button.dataset.uid;
  if (!state.verified && action !== "remove-post") {
    setNotice(verifiedActionLabel(), "bad");
    return;
  }
  if (action === "report") return openReport(postId);
  if (action === "toggle-follow") {
    const key = `follow:${targetUid}`;
    if (state.busy.has(key)) return;
    state.busy.add(key);
    renderFeed();
    const wasFollowing = state.following.has(targetUid);
    try {
      await setFollowing({ user: state.user, targetUid, following: !wasFollowing });
      setNotice(wasFollowing ? "You unfollowed this member." : "You are following this member.", "good");
    } catch (error) { setNotice(error.message || "Could not update following.", "bad"); }
    finally { state.busy.delete(key); renderFeed(); }
    return;
  }
  if (action === "remove-post") {
    if (!window.confirm("Remove this post from the community? This cannot be undone.")) return;
    button.disabled = true;
    try {
      await removeOwnCommunityPost({ user: state.user, postId });
      setNotice("Your post was removed.", "good");
    } catch (error) { setNotice(error.message || "Could not remove this post.", "bad"); button.disabled = false; }
    return;
  }
  if (!["toggle-like", "toggle-repost"].includes(action)) return;
  const key = `post:${postId}`;
  if (state.busy.has(key)) return;
  state.busy.add(key);
  renderFeed();
  try {
    if (action === "toggle-like") {
      const wasLiked = state.liked.has(postId);
      await setPostLike({ user: state.user, postId, active: !wasLiked });
      setNotice(wasLiked ? "Like removed." : "You liked this post.", "good");
    } else {
      const wasReposted = state.reposted.has(postId);
      await setPostRepost({ user: state.user, postId, active: !wasReposted });
      setNotice(wasReposted ? "Repost removed." : "You reposted this post.", "good");
    }
  } catch (error) { setNotice(error.message || "That action could not be saved.", "bad"); }
  finally { state.busy.delete(key); renderFeed(); }
}

document.querySelectorAll("[data-feed-mode]").forEach((button) => button.addEventListener("click", () => setMode(button.dataset.feedMode)));
$("feedList").addEventListener("click", (event) => {
  if (event.target.closest("[data-open-discover]")) return setMode("discover");
  const button = event.target.closest("[data-action]");
  if (button) performAction(button);
});

$("postImage").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  $("imageStatus").textContent = "Compressing image…";
  $("postImage").disabled = true;
  try {
    state.image = await fileToBase64(file, { maxEdge: 1080, quality: 0.72, maxBase64Chars: COMMUNITY_IMAGE_LIMIT });
    $("imagePreviewImg").src = state.image;
    $("imagePreview").hidden = false;
    $("imageStatus").textContent = "Image compressed and ready to publish.";
  } catch (error) {
    state.image = "";
    $("imagePreview").hidden = true;
    $("imageStatus").textContent = error.message || "Could not process that image.";
  } finally { $("postImage").disabled = false; }
});
$("removeImage").addEventListener("click", () => {
  state.image = "";
  $("imagePreviewImg").removeAttribute("src");
  $("imagePreview").hidden = true;
  $("imageStatus").textContent = "One compressed JPEG · up to 420 KB";
});

$("postForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.user || !state.verified) {
    setPostMessage(verifiedActionLabel(), "bad");
    return;
  }
  const button = $("publishPost");
  if (button.disabled) return;
  button.disabled = true;
  setPostMessage("Publishing…");
  try {
    await createCommunityPost({ user: state.user, profile: state.profile, body: $("postBody").value, image: state.image });
    $("postForm").reset();
    state.image = "";
    $("imagePreviewImg").removeAttribute("src");
    $("imagePreview").hidden = true;
    $("imageStatus").textContent = "One compressed JPEG · up to 420 KB";
    setPostMessage("Your update is live in the community.", "good");
    if (state.mode === "following") startFeed();
  } catch (error) { setPostMessage(error.message || "Could not publish this post.", "bad"); }
  finally { button.disabled = false; }
});

$("reportForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.reportPostId) return;
  const button = $("submitReport");
  button.disabled = true;
  setReportMessage("Sending report…");
  try {
    await reportCommunityPost({
      user: state.user,
      postId: state.reportPostId,
      reason: $("reportReason").value,
      details: $("reportDetails").value
    });
    state.reported.add(state.reportPostId);
    setReportMessage("Report sent to MailMart moderation.", "good");
    window.setTimeout(() => { closeReport(); renderFeed(); }, 650);
    setNotice("Thank you. The moderation team will review your report.", "good");
  } catch (error) { setReportMessage(error.message || "Could not send the report.", "bad"); }
  finally { button.disabled = false; }
});
$("closeReport").addEventListener("click", closeReport);
$("cancelReport").addEventListener("click", closeReport);
$("reportDialog").addEventListener("click", (event) => { if (event.target === $("reportDialog")) closeReport(); });

onAuthStateChanged(auth, async (user) => {
  for (const stop of stops) { try { stop(); } catch { /* old session */ } }
  stops = [];
  state.feedStop?.();
  state.feedStop = null;
  if (!user) { window.location.href = "login.html"; return; }
  state.user = user;
  state.verified = user.emailVerified === true;
  try {
    const result = await ensureUserProfile(user);
    state.profile = result.data || {};
    $("composerIdentity").textContent = state.profile.displayName || "Your MailMart account";
    $("myAvatar").textContent = initials(state.profile.displayName || "M");
    $("communityLoading").hidden = true;
    $("communityApp").hidden = false;
    $("publishPost").disabled = !state.verified;
    if (!state.verified) {
      setNotice("Read the community now; verify your email to post, follow, like, repost, or report.", "bad");
    }

    stops.push(watchFollowing(user, (rows) => {
      state.following = new Set(rows.map((row) => row.targetUid || row.id));
      $("followingCount").textContent = String(state.following.size);
      startFeed();
      renderFeed();
    }, (error) => setNotice("Your following list could not be loaded. " + (error.message || ""), "bad")));
    stops.push(watchMyReactions(user, ({ likedPostIds, repostedPostIds }) => {
      state.liked = likedPostIds;
      state.reposted = repostedPostIds;
      renderFeed();
    }, (error) => console.warn("Community reactions could not be loaded:", error)));
    if (!state.feedStop) startFeed();
  } catch (error) {
    console.error(error);
    $("communityLoading").innerHTML = `<p>${esc(error.message || "Could not open the community.")}</p><a href="dashboard.html">Return to dashboard</a>`;
  }
});
