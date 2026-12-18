import test from "node:test";
import assert from "node:assert/strict";
import {
  COMMUNITY_BODY_LIMIT,
  COMMUNITY_FEED_LIMIT,
  COMMUNITY_IMAGE_LIMIT,
  chunkValues,
  mergeCommunityItems,
  preparePostDraft
} from "../js/community-policy.js";

test("community post drafts trim text and accept only bounded compressed JPEG data URLs", () => {
  assert.deepEqual(preparePostDraft("  Hello MailMart  "), { body: "Hello MailMart", image: "" });
  const image = "data:image/jpeg;base64," + "A".repeat(64);
  assert.equal(preparePostDraft("Hello", image).image, image);
  assert.throws(() => preparePostDraft("  "), /Write something/);
  assert.throws(() => preparePostDraft("x".repeat(COMMUNITY_BODY_LIMIT + 1)), /characters/);
  assert.throws(() => preparePostDraft("Photo", "data:image/svg+xml;base64,PHN2Zz4="), /compressed JPEG/);
  assert.throws(() => preparePostDraft("Photo", "data:image/jpeg;base64," + "A".repeat(COMMUNITY_IMAGE_LIMIT)), /compressed JPEG/);
});

test("following query values are unique and chunked to Firestore's in-query size", () => {
  const ids = Array.from({ length: 67 }, (_, index) => `uid-${index}`);
  const chunks = chunkValues([...ids, ids[0], "", null]);
  assert.deepEqual(chunks.map((rows) => rows.length), [30, 30, 7]);
  assert.equal(new Set(chunks.flat()).size, 67);
  assert.deepEqual(chunkValues([]), []);
});

test("following and discovery timeline rows merge newest-first, deduplicate and cap results", () => {
  const rows = Array.from({ length: COMMUNITY_FEED_LIMIT + 4 }, (_, index) => ({
    key: `post-${index}`,
    createdAt: { toMillis: () => index + 1 },
    createdAtMs: index + 1
  }));
  const result = mergeCommunityItems(rows.slice(0, 35), rows.slice(34).reverse());
  assert.equal(result.length, COMMUNITY_FEED_LIMIT);
  assert.equal(result[0].key, `post-${rows.length - 1}`);
  assert.equal(result.at(-1).key, `post-${rows.length - COMMUNITY_FEED_LIMIT}`);
});
