// Site-wide shopper theme preference. This module is loaded by every page so a
// light/dark choice follows the shopper as they move around MailMart.
const THEME_KEY = "mailmart:site-theme:v1";
const LEGACY_MARKET_THEME_PREFIX = "mailmart:market-theme:v1:";

function validTheme(value) {
  return value === "light" || value === "dark";
}

function loadTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (validTheme(saved)) return saved;

    // Migrate an existing marketplace-only choice the first time this version
    // runs, so shoppers do not lose the preference they already picked.
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(LEGACY_MARKET_THEME_PREFIX)) continue;
      const legacyTheme = localStorage.getItem(key);
      if (validTheme(legacyTheme)) {
        localStorage.setItem(THEME_KEY, legacyTheme);
        return legacyTheme;
      }
    }
  } catch { /* private browsing still allows the current-page toggle */ }
  return "light";
}

function ensureThemeToggle() {
  const existing = document.getElementById("themeToggle");
  if (existing) return existing;

  const button = document.createElement("button");
  button.id = "themeToggle";
  button.className = "mm-global-theme-toggle";
  button.type = "button";
  button.setAttribute("aria-label", "Switch to dark theme");
  button.title = "Switch to dark theme";
  button.innerHTML = '<span class="mm-theme-toggle-icon" data-theme-icon aria-hidden="true">☾</span><span class="mm-theme-toggle-label" data-theme-label>Dark</span>';
  document.body.append(button);
  return button;
}

function updateThemeControl(theme) {
  const button = document.getElementById("themeToggle") || document.querySelector(".mm-global-theme-toggle");
  if (!button) return;
  const target = theme === "dark" ? "light" : "dark";
  const label = `Switch to ${target} theme`;
  button.setAttribute("aria-label", label);
  button.title = label;
  button.dataset.theme = theme;
  const icon = button.querySelector("[data-theme-icon], #themeToggleIcon");
  const text = button.querySelector("[data-theme-label], #themeToggleText");
  if (icon) icon.textContent = theme === "dark" ? "☀" : "☾";
  if (text) text.textContent = target === "dark" ? "Dark" : "Light";
}

function applyTheme(theme, persist = false) {
  const active = theme === "dark" ? "dark" : "light";
  const { body, documentElement } = document;
  body.dataset.theme = active;
  documentElement.dataset.theme = active;
  documentElement.style.colorScheme = active;

  // The shared light-theme stylesheet is opt-in by class. Removing that class
  // restores each page's original dark palette; adding it restores light mode.
  if (!body.classList.contains("market-body")) {
    body.classList.toggle("mm-light-theme", active === "light");
  }

  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.content = active === "dark" ? "#0b1728" : "#edf5ff";
  updateThemeControl(active);
  if (persist) {
    try { localStorage.setItem(THEME_KEY, active); } catch { /* keep this page usable without storage */ }
  }
}

const themeToggle = ensureThemeToggle();
applyTheme(loadTheme());
themeToggle.addEventListener("click", () => {
  applyTheme(document.body.dataset.theme === "dark" ? "light" : "dark", true);
});
