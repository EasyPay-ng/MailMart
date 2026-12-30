// MailMart service worker: installable app shell, offline navigation fallback,
// and the click target for notification-shade alerts. Firebase requests to
// Google remain outside this worker's same-origin cache by design.
const CACHE_NAME = "mailmart-app-shell-v13";
const APP_BASE = new URL("./", self.registration.scope);

const APP_FILES = [
  "index.html", "marketplace.html", "dashboard.html", "orders.html", "wallet.html", "sell.html",
  "services.html", "email-sale.html", "referrals.html", "terms.html", "login.html", "register.html",
  "admin.html", "admin-email.html", "admin-marketplace.html", "admin-notifications.html",
  "admin-referrals.html", "admin-services.html", "admin-team.html", "admin-users.html", "admin-wallet.html",
  "subadmin-desk.html", "setup-check.html", "offline.html", "manifest.webmanifest",
  "css/app.css", "css/dashboard.css", "css/light-theme.css", "css/marketplace.css", "css/mobile-sidebar.css",
  "css/pwa.css", "css/referrals.css", "css/services.css",
  "js/account.js", "js/admin-notifications-page.js", "js/admin-referrals-page.js", "js/admin-services-page.js",
  "js/admin-users-page.js", "js/user-directory.js",
  "js/admin.js", "js/data/nigeria.js", "js/emaildesk.js", "js/email-queue.js", "js/firebase.js", "js/image.js",
  "js/installments.js", "js/marketplace-banner-policy.js", "js/marketplace-banners.js",
  "js/marketplace-page.js", "js/marketplace.js", "js/mobile-sidebar.js",
  "js/notification-policy.js", "js/notifications.js", "js/notifications-shell.js", "js/push.js",
  "js/pwa.js", "js/referral-policy.js", "js/referral-rewards.js", "js/referrals-page.js",
  "js/referrals.js", "js/services-page.js", "js/services.js", "js/theme.js", "js/wallet.js",
  "assets/icons/mailmart.svg", "assets/icons/mailmart-180.png", "assets/icons/mailmart-192.png",
  "assets/icons/mailmart-512.png", "assets/icons/mailmart-maskable-512.png"
];

function appUrl(path) {
  return new URL(path, APP_BASE).href;
}

function cacheKey(requestUrl) {
  const key = new URL(requestUrl.href);
  key.search = "";
  key.hash = "";
  return new Request(key.href, { method: "GET" });
}

function inAppScope(url) {
  return url.origin === self.location.origin && url.pathname.startsWith(APP_BASE.pathname);
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_FILES.map(appUrl));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith("mailmart-app-shell-") && name !== CACHE_NAME)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!inAppScope(url)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(request);
      if (response && response.ok && response.type !== "opaque") {
        try { await cache.put(cacheKey(url), response.clone()); } catch { /* quota or cache policy; use the network response */ }
      }
      return response;
    } catch {
      const cached = await cache.match(cacheKey(url));
      if (cached) return cached;
      if (request.mode === "navigate") {
        return (await cache.match(appUrl("offline.html"))) || Response.error();
      }
      return Response.error();
    }
  })());
});

// Web Push from scripts/notify-worker.mjs. Every push must show something,
// or the browser shows its own warning and may revoke the subscription.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* show the generic alert */ }
  const icon = appUrl("assets/icons/mailmart-192.png");
  event.waitUntil(self.registration.showNotification(data.title || "MailMart", {
    body: data.body || "You have a new update.",
    tag: data.tag || "mailmart",
    icon,
    badge: icon,
    data: { url: data.url || "dashboard.html" }
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let target = new URL("dashboard.html", APP_BASE);
  try {
    const requested = new URL((event.notification.data && event.notification.data.url) || "dashboard.html", APP_BASE);
    if (inAppScope(requested)) target = requested;
  } catch { /* keep the safe in-app dashboard target */ }

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (!inAppScope(new URL(client.url))) continue;
      await client.focus();
      if ("navigate" in client && client.url !== target.href) {
        try { await client.navigate(target.href); } catch { /* client may have closed */ }
      }
      return;
    }
    await self.clients.openWindow(target.href);
  })());
});
