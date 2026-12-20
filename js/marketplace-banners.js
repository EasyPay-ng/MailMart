import { loadDashboardBanners, loadMarketplaceBanners, trackMarketplaceBannerEvent } from "./wallet.js";
import { normalizeMarketplaceBanners } from "./marketplace-banner-policy.js";

const BANNER_ROTATION_MS = 6000;

/** Mount the independent admin-managed marketplace or dashboard carousel. */
export async function mountMarketplaceBannerCarousel(prefix = "market") {
  const element = (name) => document.getElementById(`${prefix}Banner${name}`);
  const carousel = element("Carousel");
  const empty = element("Empty");
  const stage = element("Stage");
  const image = element("Image");
  const link = element("Link");
  const previous = element("Previous");
  const next = element("Next");
  const dots = element("Dots");
  const position = element("Position");
  const pause = element("Pause");
  if (![carousel, empty, stage, image, link, previous, next, dots, position, pause].every(Boolean)) return;

  const isDashboard = prefix === "dashboard";
  const surfaceLabel = isDashboard ? "Dashboard" : "Marketplace";
  const loadBanners = isDashboard ? loadDashboardBanners : loadMarketplaceBanners;
  const banners = normalizeMarketplaceBanners(await loadBanners(), location.href);
  let activeIndex = 0;
  let rotationTimer = null;
  let rotationPaused = false;
  let pointerInside = false;
  let focusInside = false;
  let touchStartX = null;
  let suppressClick = false;
  const countedImpressions = new Set();

  const recordEvent = (banner, eventName) => {
    void trackMarketplaceBannerEvent(banner.id, eventName)
      .catch((error) => console.warn(`Could not record ${surfaceLabel.toLowerCase()} banner ${eventName}:`, error));
  };

  const updateActiveBanner = () => {
    if (!banners.length) return;
    const banner = banners[activeIndex];
    const total = banners.length;
    image.src = banner.image;
    image.alt = banner.alt || `${surfaceLabel} promotion ${activeIndex + 1} of ${total}`;
    stage.setAttribute("aria-label", `Promotion ${activeIndex + 1} of ${total}`);
    position.textContent = `${activeIndex + 1} / ${total}`;

    if (banner.link) {
      const url = new URL(banner.link, location.href);
      link.href = banner.link;
      link.tabIndex = 0;
      link.target = url.origin === location.origin ? "_self" : "_blank";
      link.rel = url.origin === location.origin ? "" : "noopener noreferrer";
      link.setAttribute("aria-label", `Open promotion: ${banner.alt || `Banner ${activeIndex + 1}`}`);
    } else {
      link.removeAttribute("href");
      link.removeAttribute("target");
      link.removeAttribute("rel");
      link.tabIndex = -1;
      link.removeAttribute("aria-label");
    }

    dots.querySelectorAll("[data-banner-index]").forEach((dot, index) => {
      const active = index === activeIndex;
      dot.classList.toggle("active", active);
      dot.setAttribute("aria-current", String(active));
    });
    pause.textContent = rotationPaused ? "▶" : "Ⅱ";
    pause.setAttribute("aria-label", rotationPaused ? "Resume banner rotation" : "Pause banner rotation");

    if (!countedImpressions.has(banner.id)) {
      countedImpressions.add(banner.id);
      recordEvent(banner, "impressions");
    }
  };

  const updateRotation = () => {
    if (rotationTimer !== null) window.clearInterval(rotationTimer);
    rotationTimer = null;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (banners.length < 2 || rotationPaused || pointerInside || focusInside
      || document.visibilityState === "hidden" || reducedMotion) return;
    rotationTimer = window.setInterval(() => showBanner(activeIndex + 1), BANNER_ROTATION_MS);
  };

  const showBanner = (index) => {
    if (banners.length < 2) return;
    activeIndex = (index + banners.length) % banners.length;
    updateActiveBanner();
    updateRotation();
  };

  if (!banners.length) {
    empty.hidden = false;
    stage.hidden = true;
    image.removeAttribute("src");
    link.removeAttribute("href");
    dots.replaceChildren();
    return;
  }

  empty.hidden = true;
  stage.hidden = false;
  const hasMultiple = banners.length > 1;
  previous.hidden = !hasMultiple;
  next.hidden = !hasMultiple;
  pause.hidden = !hasMultiple;
  dots.replaceChildren(...banners.map((_, index) => {
    const dot = document.createElement("button");
    dot.className = `${prefix}-banner-dot${index === 0 ? " active" : ""}`;
    dot.type = "button";
    dot.dataset.bannerIndex = String(index);
    dot.setAttribute("aria-label", `Show banner ${index + 1}`);
    dot.setAttribute("aria-current", String(index === 0));
    return dot;
  }));

  previous.addEventListener("click", () => showBanner(activeIndex - 1));
  next.addEventListener("click", () => showBanner(activeIndex + 1));
  pause.addEventListener("click", () => {
    rotationPaused = !rotationPaused;
    updateActiveBanner();
    updateRotation();
  });
  dots.addEventListener("click", (event) => {
    const dot = event.target.closest("[data-banner-index]");
    if (dot) showBanner(Number(dot.dataset.bannerIndex));
  });
  carousel.addEventListener("pointerenter", () => { pointerInside = true; updateRotation(); });
  carousel.addEventListener("pointerleave", () => { pointerInside = false; updateRotation(); });
  carousel.addEventListener("focusin", () => { focusInside = true; updateRotation(); });
  carousel.addEventListener("focusout", (event) => {
    if (carousel.contains(event.relatedTarget)) return;
    focusInside = false;
    updateRotation();
  });
  carousel.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") { event.preventDefault(); showBanner(activeIndex - 1); }
    else if (event.key === "ArrowRight") { event.preventDefault(); showBanner(activeIndex + 1); }
  });
  carousel.addEventListener("touchstart", (event) => {
    touchStartX = event.changedTouches[0]?.clientX ?? null;
  }, { passive: true });
  carousel.addEventListener("touchend", (event) => {
    const startX = touchStartX;
    touchStartX = null;
    const endX = event.changedTouches[0]?.clientX;
    if (startX === null || !Number.isFinite(endX)) return;
    const distance = endX - startX;
    if (Math.abs(distance) >= 48) {
      suppressClick = true;
      window.setTimeout(() => { suppressClick = false; }, 350);
      showBanner(activeIndex + (distance < 0 ? 1 : -1));
    }
  }, { passive: true });
  carousel.addEventListener("touchcancel", () => { touchStartX = null; }, { passive: true });
  document.addEventListener("visibilitychange", updateRotation);

  link.addEventListener("click", (event) => {
    const banner = banners[activeIndex];
    if (suppressClick || !banner?.link) {
      if (suppressClick) event.preventDefault();
      return;
    }
    const url = new URL(banner.link, location.href);
    const tracking = trackMarketplaceBannerEvent(banner.id, "clicks").catch((error) => {
      console.warn(`Could not record ${surfaceLabel.toLowerCase()} banner click:`, error);
      return false;
    });
    if (url.origin !== location.origin || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    event.preventDefault();
    let navigated = false;
    const navigate = () => {
      if (navigated) return;
      navigated = true;
      window.location.assign(url.href);
    };
    const timeout = window.setTimeout(navigate, 450);
    void tracking.finally(() => {
      window.clearTimeout(timeout);
      navigate();
    });
  });

  updateActiveBanner();
  updateRotation();
}
