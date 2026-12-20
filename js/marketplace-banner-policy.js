export const MAX_MARKETPLACE_BANNERS = 5;
export const MAX_MARKETPLACE_BANNER_IMAGE_CHARS = 180000;
export const MAX_MARKETPLACE_BANNER_TOTAL_CHARS = 700000;
export const MARKETPLACE_BANNER_ID_PATTERN = /^banner-[a-z0-9]{1,32}$/;

export function isMarketplaceBannerImage(value) {
  return typeof value === "string"
    && value.length <= MAX_MARKETPLACE_BANNER_IMAGE_CHARS
    && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/**
 * Accept only safe web URLs: same-origin destinations are stored as relative
 * paths so they work on production, staging, and preview hosts; external links
 * must use HTTPS. Empty input is valid and means the banner is not clickable.
 */
export function normalizeMarketplaceBannerLink(value, baseUrl = "https://mailmart.ng") {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (raw.length > 1000) return null;

  let base;
  let target;
  try {
    base = new URL(baseUrl);
    target = new URL(raw, base);
  } catch {
    return null;
  }

  if (target.username || target.password) return null;
  if (target.origin === base.origin && ["https:", "http:"].includes(target.protocol)) {
    return `${target.pathname}${target.search}${target.hash}`;
  }
  return target.protocol === "https:" ? target.href : null;
}

function hashBannerImage(image) {
  let hash = 2166136261;
  for (let index = 0; index < image.length; index += 1) {
    hash ^= image.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Stable IDs for legacy slides whose stored records predate analytics IDs. */
export function stableMarketplaceBannerId(image, suffix = "") {
  const safeSuffix = String(suffix).replace(/[^a-z0-9]/gi, "").slice(0, 8);
  return `banner-${hashBannerImage(image)}${safeSuffix}`.slice(0, 39);
}

export function createMarketplaceBannerId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `banner-${uuid.replace(/-/g, "").slice(0, 32)}`;
  return `banner-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`.slice(0, 39);
}

export function normalizeMarketplaceBanners(value, baseUrl = "https://mailmart.ng") {
  if (!Array.isArray(value)) return [];
  const slides = [];
  const usedIds = new Set();
  let totalChars = 0;

  for (const entry of value) {
    const image = typeof entry === "string" ? entry : entry?.image;
    if (!isMarketplaceBannerImage(image)
      || totalChars + image.length > MAX_MARKETPLACE_BANNER_TOTAL_CHARS) continue;

    const rawId = typeof entry === "object" && entry !== null ? String(entry.id || "") : "";
    let id = MARKETPLACE_BANNER_ID_PATTERN.test(rawId) && !usedIds.has(rawId)
      ? rawId
      : stableMarketplaceBannerId(image, slides.length ? String(slides.length) : "");
    let suffix = slides.length.toString(36);
    while (usedIds.has(id)) {
      id = stableMarketplaceBannerId(image, suffix);
      suffix = (parseInt(suffix, 36) + 1).toString(36);
    }
    usedIds.add(id);

    const alt = typeof entry === "object" && entry !== null ? entry.alt : "";
    const link = typeof entry === "object" && entry !== null
      ? normalizeMarketplaceBannerLink(entry.link, baseUrl)
      : "";
    slides.push({
      id,
      image,
      alt: String(alt || `Marketplace banner ${slides.length + 1}`).trim().slice(0, 160),
      link: link || ""
    });
    totalChars += image.length;
    if (slides.length >= MAX_MARKETPLACE_BANNERS) break;
  }
  return slides;
}
