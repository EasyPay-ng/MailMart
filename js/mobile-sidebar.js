const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Bind an accessible, mobile-only off-canvas sidebar.
 * The sidebar and its scrim must be siblings inside the same stacking context.
 */
export function mountMobileSidebar({
  toggleId = "menuToggle",
  sidebarId = "sideMenu",
  backdropId = "navBackdrop",
  breakpoint = 860,
} = {}) {
  const toggle = document.getElementById(toggleId);
  const sidebar = document.getElementById(sidebarId);
  const backdrop = document.getElementById(backdropId);

  if (!toggle || !sidebar || !backdrop || !window.matchMedia) {
    return { close() {}, open() {}, isOpen: () => false };
  }

  const mobileQuery = window.matchMedia(`(max-width: ${breakpoint}px)`);
  let isOpen = false;

  const setOpen = (requestedOpen, { restoreFocus = false, focusMenu = true } = {}) => {
    const nextOpen = mobileQuery.matches && Boolean(requestedOpen);
    isOpen = nextOpen;

    document.body.classList.toggle("nav-open", nextOpen);
    toggle.setAttribute("aria-expanded", String(nextOpen));
    toggle.setAttribute("aria-label", nextOpen ? "Close navigation menu" : "Open navigation menu");

    const hiddenOnMobile = mobileQuery.matches && !nextOpen;
    sidebar.setAttribute("aria-hidden", String(hiddenOnMobile));
    sidebar.inert = hiddenOnMobile;

    if (nextOpen && focusMenu) {
      const firstItem = sidebar.querySelector(FOCUSABLE_SELECTOR);
      requestAnimationFrame(() => {
        if (isOpen && firstItem) firstItem.focus({ preventScroll: true });
      });
    } else if (restoreFocus) {
      requestAnimationFrame(() => toggle.focus({ preventScroll: true }));
    }
  };

  toggle.addEventListener("click", () => setOpen(!isOpen));
  backdrop.addEventListener("click", () => setOpen(false, { restoreFocus: true }));

  // Choosing a destination dismisses the drawer; links keep their normal navigation.
  // A close-only Back control returns focus to the menu toggle instead.
  sidebar.addEventListener("click", (event) => {
    const item = event.target.closest(".nav-item");
    if (item) setOpen(false, { restoreFocus: item.classList.contains("back-nav-item") });
  });

  document.addEventListener("keydown", (event) => {
    if (!isOpen) return;

    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false, { restoreFocus: true });
      return;
    }

    if (event.key !== "Tab") return;

    const focusableItems = [...sidebar.querySelectorAll(FOCUSABLE_SELECTOR)]
      .filter((item) => !item.hidden && !item.closest("[hidden]") && !item.disabled);
    if (!focusableItems.length) {
      event.preventDefault();
      return;
    }

    const first = focusableItems[0];
    const last = focusableItems[focusableItems.length - 1];
    const focusIsOutside = !sidebar.contains(document.activeElement);

    if (event.shiftKey && (document.activeElement === first || focusIsOutside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || focusIsOutside)) {
      event.preventDefault();
      first.focus();
    }
  });

  const handleBreakpointChange = () => setOpen(false, { focusMenu: false });
  if (mobileQuery.addEventListener) {
    mobileQuery.addEventListener("change", handleBreakpointChange);
  } else {
    mobileQuery.addListener(handleBreakpointChange);
  }

  setOpen(false, { focusMenu: false });

  return {
    close: () => setOpen(false, { focusMenu: false }),
    open: () => setOpen(true),
    isOpen: () => isOpen,
  };
}
