// Member community: posts, follow relationships, reactions and reports.
import {
  db,
  collection,
  collectionGroup,
  doc,
  getDoc,
  onSnapshot,
  query,
  where,
  orderBy,
  limit,
  serverTimestamp,
  runTransaction
} from "./firebase.js";
import { timestampMs } from "./notification-policy.js";
import { preparePostDraft, chunkValues, mergeCommunityItems } from "./community-policy.js";

function requireMember(user) {
  if (!user) throw new Error("Sign in to use the community.");
  if (user.emailVerified !== true) throw new Error("Verify your email before posting or interacting with community content.");
}

function profileName(profile) {
  const value = String(profile?.displayName || "");
  if (!value.trim()) throw new Error("Add a display name to your account before interacting with the community.");
  if (value.length > 80) throw new Error("Your account display name must be 80 characters or fewer to use the community.");
  return value;
}

function activityRef() {
  return doc(collection(db, "socialActivities"));
}

export async function createCommunityPost({ user, profile, body, image = "" }) {
  requireMember(user);
  const draft = preparePostDraft(body, image);
  const postRef = doc(collection(db, "communityPosts"));
  const profileRef = doc(db, "users", user.uid);

  await runTransaction(db, async (transaction) => {
    const profileSnap = await transaction.get(profileRef);
    if (!profileSnap.exists()) throw new Error("Your MailMart profile is not ready. Reload and try again.");
    const authorName = profileName(profileSnap.data());
    transaction.set(postRef, {
      authorUid: user.uid,
      authorName,
      body: draft.body,
      image: draft.image,
      status: "published",
      likeCount: 0,
      repostCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
  });
  return postRef.id;
}

export function watchFollowing(user, onRows, onError = console.error) {
  if (!user) return () => {};
  return onSnapshot(
    collection(db, "users", user.uid, "following"),
    (snapshot) => {
      const rows = snapshot.docs.map((row) => ({ id: row.id, ...row.data() }))
        .sort((a, b) => timestampMs(b.createdAt) - timestampMs(a.createdAt));
      onRows(rows);
    },
    onError
  );
}

export function watchMyReactions(user, onRows, onError = console.error) {
  if (!user) return () => {};
  let likedPostIds = new Set();
  let repostedPostIds = new Set();
  let likeReady = false;
  let repostReady = false;
  const emit = () => {
    if (likeReady && repostReady) onRows({ likedPostIds, repostedPostIds });
  };
  const stops = [];

  const listen = (kind, build, apply) => {
    try {
      stops.push(onSnapshot(build(), (snapshot) => {
        apply(snapshot.docs.map((row) => row.data()));
        if (kind === "likes") likeReady = true;
        else repostReady = true;
        emit();
      }, (error) => {
        onError(error);
        if (kind === "likes") likeReady = true;
        else repostReady = true;
        emit();
      }));
    } catch (error) {
      onError(error);
      if (kind === "likes") likeReady = true;
      else repostReady = true;
      emit();
    }
  };

  listen("likes", () => query(collectionGroup(db, "likes"), where("actorUid", "==", user.uid)), (rows) => {
    likedPostIds = new Set(rows.map((row) => row.postId).filter(Boolean));
  });
  listen("reposts", () => query(collectionGroup(db, "reposts"), where("actorUid", "==", user.uid)), (rows) => {
    repostedPostIds = new Set(rows.map((row) => row.postId).filter(Boolean));
  });

  return () => stops.forEach((stop) => { try { stop(); } catch { /* already closed */ } });
}

/** Watch a merged, newest-first timeline. Following contains only followed accounts. */
export function watchCommunityFeed(user, mode, followingUids, onRows, onError = console.error) {
  if (!user) return () => {};
  const buckets = new Map();
  const stops = [];
  let stopped = false;

  const emit = () => {
    if (stopped) return;
    onRows(mergeCommunityItems(...buckets.values()));
  };
  const listen = (key, build, normalize) => {
    try {
      const stop = onSnapshot(build(), (snapshot) => {
        buckets.set(key, snapshot.docs.map(normalize).filter(Boolean));
        emit();
      }, (error) => {
        onError(error);
        buckets.set(key, []);
        emit();
      });
      stops.push(stop);
    } catch (error) {
      onError(error);
      buckets.set(key, []);
      emit();
    }
  };

  if (mode === "discover") {
    listen("discover-posts", () => query(
      collection(db, "communityPosts"),
      where("status", "==", "published"),
      orderBy("createdAt", "desc"),
      limit(60)
    ), (snapshot) => ({
      key: `post:${snapshot.id}`,
      kind: "post",
      id: snapshot.id,
      ...snapshot.data(),
      createdAtMs: timestampMs(snapshot.data().createdAt)
    }));
    listen("discover-reposts", () => query(
      collectionGroup(db, "reposts"),
      orderBy("createdAt", "desc"),
      limit(60)
    ), (snapshot) => {
      const data = snapshot.data();
      const postId = snapshot.ref.parent.parent?.id || data.postId;
      if (!postId || data.postId !== postId) return null;
      return {
        key: `repost:${postId}:${data.actorUid}`,
        kind: "repost",
        id: snapshot.id,
        postId,
        ...data,
        createdAtMs: timestampMs(data.createdAt)
      };
    });
  } else {
    const authors = chunkValues(followingUids || []);
    authors.forEach((authorIds, index) => {
      listen(`following-posts-${index}`, () => query(
        collection(db, "communityPosts"),
        where("authorUid", "in", authorIds),
        where("status", "==", "published"),
        orderBy("createdAt", "desc"),
        limit(60)
      ), (snapshot) => ({
        key: `post:${snapshot.id}`,
        kind: "post",
        id: snapshot.id,
        ...snapshot.data(),
        createdAtMs: timestampMs(snapshot.data().createdAt)
      }));
      listen(`following-reposts-${index}`, () => query(
        collectionGroup(db, "reposts"),
        where("actorUid", "in", authorIds),
        orderBy("createdAt", "desc"),
        limit(60)
      ), (snapshot) => {
        const data = snapshot.data();
        const postId = snapshot.ref.parent.parent?.id || data.postId;
        if (!postId || data.postId !== postId) return null;
        return {
          key: `repost:${postId}:${data.actorUid}`,
          kind: "repost",
          id: snapshot.id,
          postId,
          ...data,
          createdAtMs: timestampMs(data.createdAt)
        };
      });
    });
  }

  return () => {
    stopped = true;
    for (const stop of stops) { try { stop(); } catch { /* already closed */ } }
  };
}

export async function setFollowing({ user, targetUid, following }) {
  requireMember(user);
  if (!targetUid || targetUid === user.uid) throw new Error("You cannot follow your own account.");
  const ref = doc(db, "users", user.uid, "following", targetUid);
  if (!following) {
    return runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) return false;
      transaction.delete(ref);
      return true;
    });
  }

  const profileRef = doc(db, "users", user.uid);
  const activity = activityRef();
  return runTransaction(db, async (transaction) => {
    const [current, profile] = await Promise.all([transaction.get(ref), transaction.get(profileRef)]);
    if (current.exists()) return false;
    if (!profile.exists()) throw new Error("Your MailMart profile is not ready. Reload and try again.");
    const actorName = profileName(profile.data());
    transaction.set(ref, {
      actorUid: user.uid,
      targetUid,
      actorName,
      activityId: activity.id,
      createdAt: serverTimestamp()
    });
    transaction.set(activity, {
      activityId: activity.id,
      type: "follow",
      actorUid: user.uid,
      actorName,
      recipientUid: targetUid,
      postId: "",
      createdAt: serverTimestamp()
    });
    return true;
  });
}

async function setPostAction({ user, postId, active, kind }) {
  requireMember(user);
  if (!postId) throw new Error("This post is no longer available.");
  const actionName = kind === "like" ? "likes" : "reposts";
  const counterName = kind === "like" ? "likeCount" : "repostCount";
  const postRef = doc(db, "communityPosts", postId);
  const actionRef = doc(db, "communityPosts", postId, actionName, user.uid);
  const profileRef = doc(db, "users", user.uid);
  const activity = active ? activityRef() : null;

  return runTransaction(db, async (transaction) => {
    const [postSnap, actionSnap] = await Promise.all([transaction.get(postRef), transaction.get(actionRef)]);
    if (!postSnap.exists() || postSnap.data().status !== "published") throw new Error("This post is no longer available.");
    const post = postSnap.data();
    if (post.authorUid === user.uid) throw new Error(`You cannot ${kind} your own post.`);
    const count = Math.max(0, Number(post[counterName] || 0));

    if (active) {
      if (actionSnap.exists()) return false;
      const profileSnap = await transaction.get(profileRef);
      if (!profileSnap.exists()) throw new Error("Your MailMart profile is not ready. Reload and try again.");
      const actorName = profileName(profileSnap.data());
      transaction.update(postRef, { [counterName]: count + 1, updatedAt: serverTimestamp() });
      transaction.set(actionRef, {
        actorUid: user.uid,
        actorName,
        recipientUid: post.authorUid,
        postId,
        activityId: activity.id,
        createdAt: serverTimestamp()
      });
      transaction.set(activity, {
        activityId: activity.id,
        type: kind,
        actorUid: user.uid,
        actorName,
        recipientUid: post.authorUid,
        postId,
        createdAt: serverTimestamp()
      });
      return true;
    }

    if (!actionSnap.exists()) return false;
    transaction.update(postRef, { [counterName]: Math.max(0, count - 1), updatedAt: serverTimestamp() });
    transaction.delete(actionRef);
    return true;
  });
}

export function setPostLike(options) { return setPostAction({ ...options, kind: "like" }); }
export function setPostRepost(options) { return setPostAction({ ...options, kind: "repost" }); }

export async function reportCommunityPost({ user, postId, reason, details = "" }) {
  requireMember(user);
  const allowedReasons = new Set(["spam", "harassment", "scam", "inappropriate", "other"]);
  const safeDetails = String(details || "").trim().slice(0, 400);
  if (!allowedReasons.has(reason)) throw new Error("Choose a reason for this report.");
  const postRef = doc(db, "communityPosts", postId);
  const reportRef = doc(db, "communityPosts", postId, "reports", user.uid);

  return runTransaction(db, async (transaction) => {
    const [postSnap, existing] = await Promise.all([transaction.get(postRef), transaction.get(reportRef)]);
    if (!postSnap.exists() || postSnap.data().status !== "published") throw new Error("This post is no longer available.");
    if (postSnap.data().authorUid === user.uid) throw new Error("You cannot report your own post.");
    if (existing.exists()) throw new Error("You have already reported this post.");
    transaction.set(reportRef, {
      reporterUid: user.uid,
      reason,
      details: safeDetails,
      status: "open",
      createdAt: serverTimestamp()
    });
    return true;
  });
}

export async function removeOwnCommunityPost({ user, postId }) {
  if (!user) throw new Error("Sign in first.");
  const ref = doc(db, "communityPosts", postId);
  return runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists() || snapshot.data().status !== "published") return false;
    if (snapshot.data().authorUid !== user.uid) throw new Error("Only the author can remove this post.");
    transaction.update(ref, {
      status: "removed",
      removedBy: user.uid,
      removedAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    return true;
  });
}

export function watchOpenCommunityReports(onRows, onError = console.error) {
  return onSnapshot(
    query(collectionGroup(db, "reports"), where("status", "==", "open"), orderBy("createdAt", "desc"), limit(100)),
    (snapshot) => onRows(snapshot.docs.map((row) => ({
      id: row.id,
      postId: row.ref.parent.parent?.id || "",
      ...row.data()
    }))),
    onError
  );
}

export async function moderateCommunityReport({ adminUser, postId, reporterUid, removePost }) {
  if (!adminUser) throw new Error("Sign in as an administrator first.");
  const reportRef = doc(db, "communityPosts", postId, "reports", reporterUid);
  const postRef = doc(db, "communityPosts", postId);
  return runTransaction(db, async (transaction) => {
    const [reportSnap, postSnap] = await Promise.all([transaction.get(reportRef), transaction.get(postRef)]);
    if (!reportSnap.exists() || reportSnap.data().status !== "open") return false;
    if (removePost && postSnap.exists() && postSnap.data().status === "published") {
      transaction.update(postRef, {
        status: "removed",
        removedBy: adminUser.uid,
        removedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }
    transaction.update(reportRef, {
      status: removePost ? "reviewed" : "dismissed",
      reviewedBy: adminUser.email || adminUser.uid,
      reviewedAt: serverTimestamp()
    });
    return true;
  });
}

export function loadCommunityPost(postId) {
  return getDoc(doc(db, "communityPosts", postId));
}
