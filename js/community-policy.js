// Pure validation and timeline helpers for the member community.
export const COMMUNITY_BODY_LIMIT = 800;
export const COMMUNITY_IMAGE_LIMIT = 420000;
export const COMMUNITY_FEED_LIMIT = 60;
export const COMMUNITY_BATCH_SIZE = 30;

const JPEG_DATA_URL = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;

export function preparePostDraft(body, image = "") {
  const text = String(body ?? "").trim();
  const dataUrl = String(image ?? "");
  if (!text) throw new Error("Write something before publishing.");
  if (text.length > COMMUNITY_BODY_LIMIT) {
    throw new Error(`Posts can be up to ${COMMUNITY_BODY_LIMIT} characters.`);
  }
  if (dataUrl && (dataUrl.length > COMMUNITY_IMAGE_LIMIT || !JPEG_DATA_URL.test(dataUrl))) {
    throw new Error("Choose a smaller image. Community images must be compressed JPEGs under 420,000 characters.");
  }
  return { body: text, image: dataUrl };
}

export function chunkValues(values, size = COMMUNITY_BATCH_SIZE) {
  const rows = [...new Set((values || []).filter((value) => typeof value === "string" && value))];
  const chunks = [];
  for (let index = 0; index < rows.length; index += size) chunks.push(rows.slice(index, index + size));
  return chunks;
}

export function mergeCommunityItems(...groups) {
  const merged = new Map();
  for (const item of groups.flat()) {
    if (!item || !item.key || !item.createdAt) continue;
    merged.set(item.key, item);
  }
  return [...merged.values()].sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0))
    .slice(0, COMMUNITY_FEED_LIMIT);
}
