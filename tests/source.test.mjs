import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const root = path.resolve(import.meta.dirname, "..");
async function files(directory) {
  const result = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(filename));
    else result.push(filename);
  }
  return result;
}

test("all browser modules and inline module scripts parse, and relative imports exist", async () => {
  for (const filename of await files(root)) {
    if (!/\.(js|html)$/.test(filename)) continue;
    const text = await fs.readFile(filename, "utf8");
    const scripts = filename.endsWith(".js") ? [text] :
      [...text.matchAll(/<script\b[^>]*type=["']module["'][^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    for (const script of scripts) {
      assert.doesNotThrow(() => new vm.SourceTextModule(script), filename);
      for (const match of script.matchAll(/(?:from\s*|import\s*\(\s*)["'](\.[^"']+)["']/g)) {
        await fs.access(path.resolve(path.dirname(filename), match[1]));
      }
    }
  }
});

test("new page scripts have real DOM targets and local entry points", async () => {
  for (const basename of ["referrals", "admin-referrals", "services", "admin-services", "admin-users"]) {
    const html = await fs.readFile(path.join(root, basename + ".html"), "utf8");
    const js = await fs.readFile(path.join(root, "js", basename + "-page.js"), "utf8");
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const match of js.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(ids.has(match[1]), basename + ": " + match[1]);
    for (const match of html.matchAll(/(?:href|src)="([^"#]+)"/g)) {
      if (/^(?:https?:|data:)/.test(match[1])) continue;
      await fs.access(path.join(root, match[1].split(/[?#]/)[0]));
    }
  }
});

test("official MailMart Telegram destination replaces the in-app community feature", async () => {
  const homepage = await fs.readFile(path.join(root, "index.html"), "utf8");
  const dashboard = await fs.readFile(path.join(root, "dashboard.html"), "utf8");
  const marketplace = await fs.readFile(path.join(root, "marketplace.html"), "utf8");
  const marketplacePage = await fs.readFile(path.join(root, "js/marketplace-page.js"), "utf8");
  const adminMarketplace = await fs.readFile(path.join(root, "admin-marketplace.html"), "utf8");
  const admin = await fs.readFile(path.join(root, "admin.html"), "utf8");
  const notificationsAdmin = await fs.readFile(path.join(root, "admin-notifications.html"), "utf8");

  assert.ok((homepage.match(/https:\/\/t\.me\/MailmartNigeria/g) || []).length >= 4);
  assert.match(dashboard, /href="https:\/\/t\.me\/MailmartNigeria"[^>]*target="_blank"/);
  assert.match(dashboard, /Follow us on Telegram/);
  assert.match(marketplace, /href="https:\/\/t\.me\/MailmartNigeria"[^>]*target="_blank"/);
  assert.match(marketplacePage, /officialTelegram = '<a href="https:\/\/t\.me\/MailmartNigeria"/);
  assert.match(adminMarketplace, /Official Telegram group:[\s\S]*t\.me\/MailmartNigeria/);
  assert.doesNotMatch(adminMarketplace, /sTelegram|telegramUrl/);
  assert.doesNotMatch(admin, /admin-community|Community Reports/);
  assert.doesNotMatch(notificationsAdmin, /admin-community|Community Reports|community activity/);

  for (const obsolete of ["community.html", "admin-community.html", "css/community.css", "js/community.js",
    "js/community-page.js", "js/community-policy.js", "js/admin-community-page.js", "tests/community.test.mjs"]) {
    await assert.rejects(fs.access(path.join(root, obsolete)), { code: "ENOENT" }, obsolete);
  }
});

test("mobile workspace drawers stay above their scrim and expose accessible controls", async () => {
  const sidebarCss = await fs.readFile(path.join(root, "css/mobile-sidebar.css"), "utf8");
  const sidebarBehavior = await fs.readFile(path.join(root, "js/mobile-sidebar.js"), "utf8");
  assert.match(sidebarCss, /\.nav-backdrop\s*\{[\s\S]*?z-index:\s*2/);
  assert.match(sidebarCss, /\.sidebar\s*\{[\s\S]*?z-index:\s*3\s*!important/);
  assert.match(sidebarCss, /body\.nav-open::after\s*\{[\s\S]*?content:\s*none/);
  assert.match(sidebarBehavior, /sidebar\.addEventListener\("click", \(event\) => \{[\s\S]*?setOpen\(false, \{ restoreFocus: item\.classList\.contains\("back-nav-item"\) \}\);/,
    "choosing a mobile navigation item closes the drawer and its close control restores focus");

  for (const page of ["dashboard", "admin", "admin-email", "email-sale"]) {
    const html = await fs.readFile(path.join(root, page + ".html"), "utf8");
    assert.match(html, /id="navBackdrop"[^>]*tabindex="-1"/, page + " backdrop");
    assert.match(html, /id="sideMenu"/, page + " drawer");
    assert.match(html, /aria-controls="sideMenu"/, page + " toggle");
    assert.match(html, /css\/mobile-sidebar\.css/, page + " styles");
    assert.match(html, /mountMobileSidebar\(\)/, page + " behavior");
    assert.doesNotMatch(html, /body\.nav-open::after/, page + " legacy scrim");
  }
});

test("member service request feeds avoid missing composite indexes and sort newest-first locally", async () => {
  const services = await fs.readFile(path.join(root, "js/services.js"), "utf8");
  const start = services.indexOf("export function watchServiceRequests");
  const end = services.indexOf("\n}", start) + 2;
  const watcher = services.slice(start, end);
  assert.match(watcher, /where\("uid", "==", auth\.currentUser\.uid\)\);/);
  assert.doesNotMatch(watcher, /where\("uid", "==", auth\.currentUser\.uid\), orderBy\("createdAt"/);
  assert.match(watcher, /if \(!all\) result\.sort\(\(a, b\) => timestampMillis\(b\.createdAt\) - timestampMillis\(a\.createdAt\)\)/);
});

test("site-wide light/dark preference is loaded on every page and shared across navigation", async () => {
  const theme = await fs.readFile(path.join(root, "js/theme.js"), "utf8");
  const lightCss = await fs.readFile(path.join(root, "css/light-theme.css"), "utf8");
  const pages = (await fs.readdir(root)).filter((filename) => filename.endsWith(".html"));
  for (const page of pages) {
    const html = await fs.readFile(path.join(root, page), "utf8");
    assert.match(html, /<script type="module" blocking="render" src="js\/theme\.js"><\/script>/, page);
    assert.match(html, /css\/light-theme\.css/, page + " shared toggle styles");
  }
  assert.match(theme, /const THEME_KEY = "mailmart:site-theme:v1"/);
  assert.match(theme, /button\.id = "themeToggle"/);
  assert.match(theme, /body\.classList\.toggle\("mm-light-theme", active === "light"\)/);
  assert.match(theme, /localStorage\.setItem\(THEME_KEY, active\)/);
  assert.match(theme, /body\.dataset\.theme = active/);
  assert.match(lightCss, /\.mm-global-theme-toggle/);
});

test("dashboard separates admin campaigns from internal promos and preserves live account hooks", async () => {
  const dashboard = await fs.readFile(path.join(root, "dashboard.html"), "utf8");
  const styles = await fs.readFile(path.join(root, "css/dashboard.css"), "utf8");
  const banners = await fs.readFile(path.join(root, "js/marketplace-banners.js"), "utf8");
  assert.match(dashboard, /<body class="mm-light-theme dashboard-body">/);
  assert.match(dashboard, /href="css\/dashboard\.css"/);
  assert.match(dashboard, /id="dashboardBannerCarousel"[\s\S]*id="dashboardBannerLink"/);
  assert.match(dashboard, /mountMarketplaceBannerCarousel\("dashboard"\)/);
  assert.match(dashboard, /id="dashboardBackBtn"[^>]*aria-label="Close navigation menu"[\s\S]*?Back/);
  assert.doesNotMatch(dashboard, /dashboardBackBtn\.addEventListener|window\.history\.back\(\)/,
    "the Back control only dismisses the mobile drawer, never navigates browser history");
  assert.match(styles, /body\.dashboard-body \.sidebar \.back-nav-item \{\s*display: none;/,
    "the Back control is hidden outside the mobile drawer");
  assert.match(styles, /@media \(max-width: 860px\)[\s\S]*?body\.dashboard-body \.sidebar \.back-nav-item \{ display: flex; \}/,
    "the Back control is restored inside the mobile drawer");
  const dashboardIds = [...dashboard.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(dashboardIds).size, dashboardIds.length, "dashboard IDs must remain unique");
  for (const match of dashboard.matchAll(/\$\("([^"]+)"\)/g)) {
    assert.ok(dashboardIds.includes(match[1]), "dashboard script target exists: " + match[1]);
  }
  assert.match(dashboard, /id="dashboardPromoCarousel"[\s\S]*data-promo-slide/);
  assert.match(dashboard, /id="dashboardPromoPrevious"[\s\S]*id="dashboardPromoNext"[\s\S]*id="dashboardPromoPause"/);
  const dashboardRoutes = [...dashboard.matchAll(/class="dashboard-promo-slide [^"]+" href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(dashboardRoutes, ["marketplace.html", "email-sale.html", "services.html#panel-rental", "referrals.html"]);
  assert.match(dashboard, /class="dashboard-bottom-nav"[\s\S]*Home[\s\S]*Market[\s\S]*Wallet[\s\S]*Notifications[\s\S]*Settings/);
  for (const id of ["greeting", "statBalance", "statRequests", "statOrders", "statSales", "walletAv",
    "walletReceived", "walletSpent", "walletLast", "walletActivity", "orderSnapshot"]) {
    assert.match(dashboard, new RegExp(`id="${id}"`), "preserve live dashboard target: " + id);
  }
  assert.match(banners, /element\("Carousel"\)/);
  assert.match(banners, /recordEvent\(banner, "impressions"\)/);
  assert.match(banners, /trackMarketplaceBannerEvent\(banner\.id, "clicks"\)/);
  assert.match(styles, /body\.dashboard-body \[hidden\]\s*\{\s*display:\s*none !important/);
  assert.match(styles, /@media \(max-width: 560px\)/);
  assert.match(styles, /body\.dashboard-body\.mm-light-theme \.main > \.panel\.dashboard-wallet-card \{[\s\S]*?background: linear-gradient\(105deg, #102fae 0%, #145fe0 58%, #13a9ea 100%\) !important;/,
    "light-mode panel reset cannot turn the wallet balance hero white");
  assert.match(styles, /@media \(max-width: 860px\)[\s\S]*?body\.dashboard-body \.shell \{\s*grid-template-columns: minmax\(0, 1fr\);/,
    "mobile dashboard replaces the desktop sidebar grid track");
  assert.match(styles, /body\.dashboard-body \.wallet-card-bottom \{ flex-direction: column;/,
    "wallet metrics and funding action stay readable at phone widths");
  assert.match(styles, /mm-light-theme \.dashboard-bottom-nav \.bottom-link\.active \{ color: #145dc8 !important;/,
    "the shared light-theme reset does not flatten the mobile active state");
  assert.match(styles, /body\.dashboard-body \.dashboard-quick-icon svg \{[^}]*color: inherit !important;/,
    "light-mode icons inherit their action accent instead of the shared text color");
  assert.match(styles, /mm-light-theme \.dashboard-banner-pause[\s\S]*?color: #fff !important/,
    "light-mode campaign controls retain contrast over banner imagery");
  assert.match(styles, /mm-light-theme \.wallet-card-art span \{ color: #b9ebff !important;/,
    "wallet artwork keeps high contrast in light mode");
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(styles, /dashboard-bottom-nav/);
});

test("email sale verification requests sync between seller and admin without masking a saved sale as a Firestore error", async () => {
  const seller = await fs.readFile(path.join(root, "email-sale.html"), "utf8");
  const admin = await fs.readFile(path.join(root, "admin.html"), "utf8");
  const desk = await fs.readFile(path.join(root, "js/emaildesk.js"), "utf8");

  assert.match(seller, /function setVerification\(data\)/);
  assert.match(seller, /function renderAdminReply\(data\)/);
  assert.match(seller, /adminReplyText"\)\.textContent=message/);
  assert.match(seller, /verifyForm\.addEventListener\("submit"/);
  assert.match(seller, /submitVerification\(currentSale,value\)/);
  assert.match(seller, /Could not sync your sale status/);
  assert.match(admin, /<a class="nav-item active" href="admin\.html">/,
    "Sales Review opens the page that includes the seller reply controls");
  assert.match(admin, /import \{ requestVerification \} from "\.\/js\/emaildesk\.js"/);
  assert.match(admin, /data-action="request-code"/);
  assert.match(admin, /data-action="request-prompt"/);
  assert.match(admin, /data-action="send-reply"/);
  assert.match(admin, /adminReply:reply\.slice\(0,200\)/);
  assert.match(admin, /await requestVerification\(sale,requestedType,adminUser\)/);
  assert.match(admin, /import \{ payEmailSale, formatNaira \} from "\.\/js\/wallet\.js"/);
  assert.match(admin, /await payEmailSale\(\{ sale, amount, adminUser \}\)/);
  assert.match(admin, /Credit seller wallet/);
  assert.match(desk, /export async function requestVerification\(job, type, user\)/);

  const writeAt = seller.indexOf("ref=await addDoc(collection(db,\"sales\")");
  const writeCatchAt = seller.indexOf("}catch(err){", writeAt);
  const renderAt = seller.indexOf("loadSale(ref.id", writeCatchAt);
  assert.ok(writeAt >= 0 && writeCatchAt > writeAt && renderAt > writeCatchAt,
    "sale rendering stays outside the Firestore write catch so UI errors do not report a false database failure");
});

test("PWA manifest, install controls and service worker cover every site page", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.webmanifest"), "utf8"));
  const worker = await fs.readFile(path.join(root, "sw.js"), "utf8");
  const installer = await fs.readFile(path.join(root, "js/pwa.js"), "utf8");
  const pages = (await fs.readdir(root)).filter((filename) => filename.endsWith(".html"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "./index.html?source=pwa");
  assert.equal(manifest.scope, "./");
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "maskable"));
  assert.doesNotMatch(JSON.stringify(manifest), /community/i);
  for (const page of pages) {
    const html = await fs.readFile(path.join(root, page), "utf8");
    assert.match(html, /rel="manifest" href="manifest\.webmanifest"/, page);
    assert.match(html, /css\/pwa\.css/, page);
    assert.match(html, /src="js\/pwa\.js"/, page);
  }
  for (const icon of manifest.icons) await fs.access(path.join(root, icon.src));
  assert.match(installer, /beforeinstallprompt/);
  assert.match(installer, /appinstalled/);
  assert.match(installer, /Add to Home Screen/);
  assert.match(installer, /navigator\.serviceWorker\.register/);
  assert.match(worker, /const CACHE_NAME = "mailmart-app-shell-v13"/);
  /* Every module a page imports has to be precached, or the installed app
     opens the page offline without its logic. */
  assert.match(worker, /"js\/email-queue\.js"/);
  assert.match(worker, /"css\/dashboard\.css"/);
  assert.match(worker, /"js\/marketplace-banner-policy\.js"/);
  assert.match(worker, /"js\/marketplace-banners\.js"/);
  await fs.access(path.join(root, "css/dashboard.css"));
  assert.doesNotMatch(worker, /community/i);
  assert.match(worker, /cache\.addAll\(APP_FILES\.map\(appUrl\)\)/);
  assert.match(worker, /offline\.html/);
  assert.match(worker, /notificationclick/);
  assert.match(await fs.readFile(path.join(root, "index.html"), "utf8"), /data-pwa-install/);
});

test("site-wide theme applies immediately, persists after clicks, and is reused by another page", async () => {
  const source = await fs.readFile(path.join(root, "js/theme.js"), "utf8");
  const values = new Map([["mailmart:market-theme:v1:guest", "dark"]]);
  const loadPage = (classes = ["mm-light-theme"]) => {
    let toggle;
    const listeners = new Map();
    const attributes = new Map();
    const icon = { textContent: "☾" };
    const label = { textContent: "Dark" };
    const meta = { content: "#edf5ff" };
    const body = {
      dataset: {},
      classList: {
        names: new Set(classes),
        contains(name) { return this.names.has(name); },
        toggle(name, enabled) { enabled ? this.names.add(name) : this.names.delete(name); },
      },
      append(element) { toggle = element; },
    };
    const document = {
      body,
      documentElement: { dataset: {}, style: {} },
      createElement() {
        return {
          dataset: {},
          setAttribute(name, value) { attributes.set(name, value); },
          querySelector(selector) {
            if (selector.includes("data-theme-icon") || selector.includes("#themeToggleIcon")) return icon;
            if (selector.includes("data-theme-label") || selector.includes("#themeToggleText")) return label;
            return null;
          },
          addEventListener(name, handler) { listeners.set(name, handler); },
        };
      },
      getElementById(id) { return id === "themeToggle" ? toggle ?? null : null; },
      querySelector(selector) { return selector === 'meta[name="theme-color"]' ? meta : null; },
    };
    const localStorage = {
      get length() { return values.size; },
      key(index) { return [...values.keys()][index] ?? null; },
      getItem(key) { return values.get(key) ?? null; },
      setItem(key, value) { values.set(key, value); },
    };
    vm.runInNewContext(source, { document, localStorage });
    return { body, document, icon, label, meta, attributes, toggle, click: () => listeners.get("click")() };
  };

  const marketplace = loadPage(["market-body"]);
  assert.equal(marketplace.body.dataset.theme, "dark");
  assert.equal(marketplace.document.documentElement.style.colorScheme, "dark");
  assert.equal(marketplace.body.classList.contains("mm-light-theme"), false);
  assert.equal(marketplace.icon.textContent, "☀");
  assert.equal(marketplace.label.textContent, "Light");
  assert.equal(marketplace.meta.content, "#0b1728");
  assert.equal(values.get("mailmart:site-theme:v1"), "dark", "legacy marketplace preference migrates");

  marketplace.click();
  assert.equal(marketplace.body.dataset.theme, "light");
  assert.equal(marketplace.body.classList.contains("mm-light-theme"), false, "marketplace palette uses data-theme");
  assert.equal(values.get("mailmart:site-theme:v1"), "light");

  const accountPage = loadPage();
  assert.equal(accountPage.body.dataset.theme, "light", "the next page restores the saved choice");
  assert.equal(accountPage.body.classList.contains("mm-light-theme"), true);
  assert.equal(accountPage.attributes.get("aria-label"), "Switch to dark theme");
  assert.equal(accountPage.icon.textContent, "☾");
});

test("marketplace storefront is restored, theme-aware, and mounts safe admin-managed banner campaigns", async () => {
  const html = await fs.readFile(path.join(root, "marketplace.html"), "utf8");
  const page = await fs.readFile(path.join(root, "js/marketplace-page.js"), "utf8");
  const carousel = await fs.readFile(path.join(root, "js/marketplace-banners.js"), "utf8");
  const policy = await fs.readFile(path.join(root, "js/marketplace-banner-policy.js"), "utf8");
  const admin = await fs.readFile(path.join(root, "admin-marketplace.html"), "utf8");
  const wallet = await fs.readFile(path.join(root, "js/wallet.js"), "utf8");
  const css = await fs.readFile(path.join(root, "css/marketplace.css"), "utf8");

  for (const id of ["marketBannerCarousel", "marketBannerEmpty", "marketBannerImage", "marketBannerLink", "marketBannerPrevious", "marketBannerNext",
    "marketBannerDots", "marketBannerPause"]) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /class="mm-global-theme-toggle market-theme-toggle"[^>]*id="themeToggle"/);
  assert.match(html, /id="marketNotificationButton"/);
  assert.match(page, /mountNotificationBell\(user,\s*\{ isAdmin: false, trigger: \$\("marketNotificationButton"\) \}\)/);
  assert.match(html, /class="market-hero"[\s\S]*id="heroTitle"/);
  assert.match(html, /id="featuredSection"[\s\S]*id="featuredGrid"/);
  assert.match(html, /class="market-rewards-banner"[\s\S]*href="referrals\.html"/);
  assert.match(html, /class="market-bottom-nav"[\s\S]*Wishlist[\s\S]*Account/);
  assert.match(admin, /id="marketBannerFiles"[^>]*multiple/);
  assert.match(admin, /id="dashboardBannerFiles"[^>]*multiple/);
  assert.match(admin, /Dashboard banner carousel/);
  assert.match(admin, /Save marketplace banners/);
  assert.match(admin, /Save dashboard banners/);
  assert.match(admin, /Upload up to five landscape banners/);
  assert.match(policy, /MAX_MARKETPLACE_BANNERS = 5/);
  assert.match(policy, /MAX_MARKETPLACE_BANNER_IMAGE_CHARS = 180000/);
  assert.match(policy, /MAX_MARKETPLACE_BANNER_TOTAL_CHARS = 700000/);
  assert.match(wallet, /banners\.length > 5[\s\S]*up to five slides/);
  assert.match(admin, /fileToBase64\(file,\s*\{[\s\S]*?maxEdge:\s*1280,[\s\S]*?quality:\s*0\.7,[\s\S]*?maxBase64Chars:\s*MAX_MARKETPLACE_BANNER_IMAGE_CHARS/);
  assert.match(admin, /data-market-banner-link/);
  assert.match(admin, /normalizeMarketplaceBannerLink\(linkValues\.get\(index\) \?\? banner\.link, location\.href\)/);
  assert.match(admin, /loadMarketplaceBannerAnalytics/);
  assert.match(admin, /click-through rate/);
  assert.match(admin, /saveMarketplaceBanners\(banners\)/);
  assert.match(admin, /saveDashboardBanners\(banners\)/);
  assert.match(wallet, /settings", MARKETPLACE_BANNERS_SETTINGS_ID/);
  assert.match(wallet, /settings", DASHBOARD_BANNERS_SETTINGS_ID/);
  assert.match(wallet, /loadDashboardBanners[\s\S]*?return loadMarketplaceBanners\(\)/);
  assert.match(page, /mountMarketplaceBannerCarousel\("market"\)/);
  assert.match(await fs.readFile(path.join(root, "dashboard.html"), "utf8"), /mountMarketplaceBannerCarousel\("dashboard"\)/);
  assert.match(carousel, /const isDashboard = prefix === "dashboard"/);
  assert.match(carousel, /isDashboard \? loadDashboardBanners : loadMarketplaceBanners/);
  assert.match(carousel, /empty\.hidden = false/);
  assert.match(carousel, /stage\.hidden = true/);
  assert.match(carousel, /setInterval\(\(\) => showBanner/);
  assert.match(carousel, /external links must use HTTPS|normalizeMarketplaceBanners/);
  assert.match(css, /body\.market-body\[data-theme="dark"\]/);
  assert.match(await fs.readFile(path.join(root, "css/light-theme.css"), "utf8"), /body\.market-body\[data-theme="dark"\] \.mm-global-theme-toggle/);
});

test("member referral presentation keeps reward numbering and motion fallbacks correct", async () => {
  const html = await fs.readFile(path.join(root, "referrals.html"), "utf8");
  const steps = ["01 / EMAIL REFERRALS", "02 / GOODS REFERRALS", "03 / AFFILIATE SALES", "04 / LIFETIME COMMISSION"];
  const positions = steps.map((step) => html.indexOf(step));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.match(html, /aria-label="Your invitations; swipe horizontally to view all columns"/);

  const pageScript = await fs.readFile(path.join(root, "js/referrals-page.js"), "utf8");
  assert.match(pageScript, /prefers-reduced-motion: reduce/);
  assert.match(pageScript, /IntersectionObserver/);
});

test("member referral claims avoid a missing composite index and sort newest-first locally", async () => {
  const rewards = await fs.readFile(path.join(root, "js/referral-rewards.js"), "utf8");
  assert.match(rewards, /const q = all \? query\(base, orderBy\("createdAt", "desc"\)\)\s*: query\(base, where\("uid", "==", auth\.currentUser\.uid\)\);/);
  assert.match(rewards, /if \(!all\) claims\.sort\(\(a, b\) => timestampMillis\(b\.createdAt\) - timestampMillis\(a\.createdAt\)\)/);
});

test("member invitation feed avoids a missing composite index and stays newest-first", async () => {
  const referrals = await fs.readFile(path.join(root, "js/referrals.js"), "utf8");
  assert.match(referrals, /query\(collection\(db, REFERRALS\), where\("referrerUid", "==", uid\)\)/);
  assert.match(referrals, /referrals\.sort\(\(a, b\) => timestampMillis\(b\.joinedAt\) - timestampMillis\(a\.joinedAt\)\)/);
});

test("new referral query has a deployable composite index and frontend has entry points", async () => {
  const indexes = JSON.parse(await fs.readFile(path.join(root, "firestore.indexes.json"), "utf8")).indexes;
  assert.ok(indexes.some((index) => index.collectionGroup === "referrals" &&
    index.fields.map((field) => field.fieldPath).join(",") === "referrerUid,joinedAt"));
  assert.match(await fs.readFile(path.join(root, "dashboard.html"), "utf8"), /href="referrals.html"/);
  assert.match(await fs.readFile(path.join(root, "admin.html"), "utf8"), /href="admin-referrals.html"/);
});

test("all private service and claim queries have deployable indexes and service navigation exists", async () => {
  const indexes = JSON.parse(await fs.readFile(path.join(root, "firestore.indexes.json"), "utf8"));
  for (const group of ["referralClaims", "socialRequests", "rentals"]) assert.ok(indexes.indexes.some((i) => i.collectionGroup === group && i.fields.map((f) => f.fieldPath).join(",") === "uid,createdAt"), group);
  assert.ok(indexes.fieldOverrides.some((field) => field.collectionGroup === "rentalCodes" && field.fieldPath === "code" && field.indexes.length === 0));
  assert.match(await fs.readFile(path.join(root, "dashboard.html"), "utf8"), /href="services.html"/);
  assert.match(await fs.readFile(path.join(root, "admin.html"), "utf8"), /href="admin-services.html"/);
});

test("rules keep all legacy/new collection boundaries and balanced delimiters (not a rules compiler)", async () => {
  const text = await fs.readFile(path.join(root, "firestore.rules"), "utf8");
  assert.match(text, /function isFlaggedAdmin\(\)[\s\S]*?\.data\.get\('isAdmin', false\) == true/,
    "missing admin flags on legacy profiles must not block the allowlisted-email admin check");
  for (const collection of ["users", "sales", "presence", "settings", "transactions", "kyc", "listings", "orders", "mail", "referrals", "referralCodes", "affiliateApplications", "referralClaims", "referralAudit", "pushSubscriptions", "socialOffers", "socialRequests", "rentalCategories", "rentals", "rentalInboxes", "rentalCodes"]) assert.match(text, new RegExp("match /" + collection + "/"), collection);
  assert.doesNotMatch(text, /communityPosts|socialActivities|socialIdShape|socialUidShape|\/following\/|\/reposts\/|\/likes\/|\/reports\//);
  assert.doesNotMatch(text, /[A-Za-z0-9_]\$\(/, "Build dynamic document IDs first, then interpolate them as a full Firestore path segment.");
  const stripped = text.replace(/'[^'\\]*(?:\\.[^'\\]*)*'|\"[^\"\\]*(?:\\.[^\"\\]*)*\"|\/\/[^\n]*/g, "");
  const stack = [], pair = { ")": "(", "]": "[", "}": "{" };
  for (const c of stripped) {
    if ("([{".includes(c)) stack.push(c);
    else if (")]}".includes(c)) assert.equal(stack.pop(), pair[c]);
  }
  assert.equal(stack.length, 0);
});

test("notification surfaces are wired together (bell, email and web push delivery)", async () => {
  const admin = await fs.readFile(path.join(root, "admin.html"), "utf8");
  assert.match(admin, /href="admin-notifications\.html"/);
  assert.match(admin, /mountNotificationBell\(user,\{isAdmin:true\}\)/);

  for (const page of ["dashboard.html", "orders.html", "wallet.html", "sell.html"]) {
    assert.match(await fs.readFile(path.join(root, page), "utf8"), /mountNotificationBell/, page);
  }
  // The storefront keeps its logic in a module, not inline.
  assert.match(await fs.readFile(path.join(root, "js/marketplace-page.js"), "utf8"), /mountNotificationBell/);

  const dashboard = await fs.readFile(path.join(root, "dashboard.html"), "utf8");
  assert.match(dashboard, /id="push-alerts"/);
  assert.match(dashboard, /mountPushAlerts\(user/);

  const adminPage = await fs.readFile(path.join(root, "admin-notifications.html"), "utf8");
  for (const id of ["channelInApp", "channelBrowser", "channelSound", "channelEmail", "channelPush", "channelDigest",
    "audienceBuyer", "audienceSeller", "audienceAccount", "audienceAdmin", "broadcastForm", "broadcastTitle", "broadcastBody", "broadcastBtn"]) {
    assert.match(adminPage, new RegExp(`id="${id}"`), id);
  }
  assert.match(adminPage, /requires Firebase Trigger Email and working SMTP credentials/);
  const adminNotificationsPage = await fs.readFile(path.join(root, "js/admin-notifications-page.js"), "utf8");
  assert.match(adminNotificationsPage, /email: \$\("channelEmail"\)\.checked/);
  assert.match(adminNotificationsPage, /sendAdminBroadcast\(/);
  const notificationModule = await fs.readFile(path.join(root, "js/notifications.js"), "utf8");
  assert.match(notificationModule, /doc\(db, "settings", "announcements"\)/);
  assert.match(notificationModule, /runTransaction\(db/);
  assert.match(notificationModule, /state\.broadcasts/);
  for (const page of ["index", "login", "register", "services", "referrals", "admin-notifications", "admin-wallet"]) {
    assert.match(await fs.readFile(path.join(root, page + ".html"), "utf8"), /js\/notifications-shell\.js/, page + " global signed-in notifications");
  }
  assert.doesNotMatch(notificationModule, /socialActivities|community/);

  const workflow = await fs.readFile(path.join(root, ".github/workflows/notify-cron.yml"), "utf8");
  assert.match(workflow, /scripts\/notify-worker\.mjs/);
  assert.match(workflow, /FIREBASE_SERVICE_ACCOUNT/);
  assert.match(workflow, /cron: "\*\/5 \* \* \* \*"/);
  assert.match(workflow, /MAX_EMAILS_PER_RUN/);
  assert.match(workflow, /secrets\.VAPID_PRIVATE_KEY/);
  const serviceWorker = await fs.readFile(path.join(root, "sw.js"), "utf8");
  assert.match(serviceWorker, /addEventListener\("push"/);

  const sender = await fs.readFile(path.join(root, "scripts/notify-worker.mjs"), "utf8");
  assert.match(sender, /collectAlerts\(/);
  // One message per person: the sender must group before queueing or publishing.
  assert.match(sender, /buildDigest\(/);
  assert.match(sender, /channels\.digest/);
  assert.match(sender, /channels\.email/);
  assert.match(sender, /queueEmail\(/);
  assert.match(sender, /notificationMailDocumentId/);
  assert.match(sender, /mail\/\$\{/);
  assert.match(sender, /users\/\$\{/);
  assert.match(sender, /MAX_EMAILS/);
  assert.match(sender, /pushSubscriptions/);
  assert.match(sender, /settings\/announcements/);
  assert.match(sender, /broadcastUids/);
  assert.doesNotMatch(sender, /socialActivities|community activity/);
  assert.match(sender, /notifyLog/);
  const emailSender = await fs.readFile(path.join(root, "scripts/notification-email.mjs"), "utf8");
  assert.match(emailSender, /buildNotificationEmail/);
  assert.match(emailSender, /escapeHtml/);
  assert.match(await fs.readFile(path.join(root, "README.md"), "utf8"), /not installed\/configuration-verified by/);

  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");
  assert.match(rules, /match \/pushSubscriptions\/\{userId\}\/devices\/\{deviceId\}/);
});

test("every read rule that inspects stored data answers a missing document", async () => {
  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");
  assert.match(rules, /function documentMissing\(\) \{\s*return resource == null;/, "documentMissing() helper");
  /* A `get` for a document that does not exist has a null resource. A rule
     that dereferences resource.data then raises an error, which the rules
     engine treats as a denial — Firestore answers permission-denied for
     "nothing is stored here yet", which a client cannot distinguish from a
     real refusal. Every get/read rule that reads stored fields must therefore
     handle the missing case first. (`list` rules are excluded: a query always
     yields existing documents, and the query constraints are what the rule
     must match.) */
  const unprotected = [];
  for (const match of rules.matchAll(/allow (?:read|get)(?!\s*,)[^;]*;/g)) {
    const statement = match[0];
    if (!statement.includes("resource.data")) continue;
    if (statement.includes("documentMissing()") || statement.includes("resource == null")) continue;
    unprotected.push(`${rules.slice(0, match.index).split("\n").length}: ${statement.split("\n")[0].trim()}`);
  }
  assert.deepEqual(unprotected, [], "read rules that would answer permission-denied for a missing document");
});

test("the mail desk approves and credits the seller it is holding, on evidence the rules can check", async () => {
  const page = await fs.readFile(path.join(root, "subadmin-desk.html"), "utf8");
  const wallet = await fs.readFile(path.join(root, "js/wallet.js"), "utf8");
  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");

  // The card offers the whole outcome on every mail the desk holds — approve,
  // type the payout, then credit — not only after the seller answers with a
  // code, and no longer defers the money to somebody else's screen.
  assert.match(page, /import \{ formatDate, formatNaira, payEmailSale \} from "\.\/js\/wallet\.js"/);
  assert.match(page, /data-act="approve"/);
  assert.match(page, /data-act="credit"/);
  assert.match(page, /Credit seller wallet/);
  assert.match(page, /await payEmailSale\(\{[\s\S]{0,200}deskUser: viewerIsAdmin \? null : me/);
  assert.doesNotMatch(page, /paid into the seller's wallet by an administrator, from the sales screen/);
  // An invited seller's payout also pays the inviter, so the desk says why
  // instead of offering a button the rules would refuse.
  assert.match(page, /sellerProfile\.referredBy/);
  assert.match(page, /an administrator credits this payout/);

  // The desk path names the sale on the wallet and settles no rewards; the
  // administrator path is untouched and still settles them.
  assert.match(wallet, /export async function payEmailSale\(\{ sale, amount, adminUser, deskUser = null \}\)/);
  assert.match(wallet, /if \(fromDesk\) credit\.lastPayoutSaleId = sale\.id;/);
  assert.match(wallet, /const applyReferralReward = fromDesk \? \(\) => \{\} : await prepareEmailReferralReward/);
  assert.match(wallet, /const applyLifetime = fromDesk \? \(\) => \{\} : await prepareLifetimeReferral/);

  // A message goes out as one bounded field, and its audit trail is a second,
  // best-effort write: a rule that objects to the trail must not silence the
  // desk. The seller's page still renders `adminReply`.
  const emaildesk = await fs.readFile(path.join(root, "js/emaildesk.js"), "utf8");
  const messageFn = emaildesk.slice(emaildesk.indexOf("export async function messageSeller"),
    emaildesk.indexOf("export async function saveSellerPhone"));
  const firstWrite = messageFn.slice(messageFn.indexOf("await updateDoc"), messageFn.indexOf("} catch"));
  assert.match(firstWrite, /\{ adminReply: message\.slice\(0, 200\) \}/,
    "the message is written on its own, first");
  assert.ok(messageFn.indexOf("adminReply: message") < messageFn.indexOf("adminReplyAt"),
    "the message precedes its audit fields");
  assert.match(messageFn, /plainMessageRefused = true/);

  // Every write a desk payout makes is tied to the mail it is holding: the
  // sale step needs the ledger row and the amount, the ledger row needs the
  // sale, the wallet and the balance it produced, and the wallet needs a sale
  // it has not credited before.
  assert.match(rules, /function subAdminPayout\(\)/);
  assert.match(rules, /function deskPayoutEntry\(\)/);
  assert.match(rules, /function deskPayoutCredit\(\)/);
  assert.match(rules, /allow create: if signedIn\(\) && deskPayoutEntry\(\);/);
  assert.match(rules, /allow update: if isSubAdmin\(\) && deskPayoutCredit\(\);/);
  assert.match(rules, /resource\.data\.get\('lastPayoutSaleId', ''\) != saleId/);
  assert.match(rules, /get\(sellerPath\)\.data\.get\('referredBy', null\) == null/);
  assert.match(rules, /sameMoney\(d\.balance, getAfter\(rowPath\)\.data\.get\('balanceAfter', -1\)\)/,
    "the wallet write must land on the balance the ledger row produced");
  // A paid mail is finished business: the desk cannot reopen it.
  assert.match(rules, /before\.get\('status', ''\) != 'paid'/);
});

test("no rules clause lets a document that is not there decide somebody else's write", async () => {
  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");

  /* Every `allow` argument is resolved as a whole. A get()/getAfter() inside
     it that finds no document raises an error, and an error is a denial — so a
     clause that reads a payout row would otherwise decide whether a message to
     a seller, a saved number, an approval, an administrator's credit or a
     seller's own profile edit is allowed. This is the bug that shipped in the
     desk release: the payout read sat in the same OR chain as the writes made
     on every mail, and every one of them started answering "missing or
     insufficient permissions". */
  const statements = [...rules.matchAll(/allow [a-z, ]+: if [\s\S]*?;\n/g)].map((m) => m[0]);
  assert.ok(statements.length > 20, "the rules could be read as statements");
  assert.ok(statements.some((statement) => /deskPayoutEntry\(\)/.test(statement)));

  for (const statement of statements) {
    if (!/getAfter\(rowPath\)|deskPayoutEntry\(\)|subAdminPayout\(\)/.test(statement)) continue;
    const kind = statement.split(":")[0].trim();
    assert.doesNotMatch(statement, /subAdminProgress\(\)|subAdminAddsContact\(\)/,
      `${kind}: a payout read must not share a statement with the writes made on every mail`);
    assert.doesNotMatch(statement, /ownProfileEdit\(\)|listingFeeBalanceChange\(\)/,
      `${kind}: a payout read must not share a statement with a seller's own profile write`);
    assert.doesNotMatch(statement, /adminSettlement\(\)|adminLedgerEntry\(\)|adminRewardEntry\(\)/,
      `${kind}: a payout read must not share a statement with an administrator's write`);
  }

  // Dynamic path segments go through $(...). A parenthesised expression is not
  // interpolation — it is a literal document id that nothing ever writes, so
  // the rule silently checks a document that cannot exist.
  assert.doesNotMatch(rules, /documents\/[a-zA-Z]+\/\(/);
  assert.match(rules, /existsAfter\(rowPath\)/, "a payout row is asked for before it is read");

  // The desk's own ledger row is the last kind considered, so a payout that is
  // not happening cannot stand in the way of an administrator's row.
  assert.ok(rules.indexOf("&& deskPayoutEntry();") > rules.indexOf("&& sellerListingFeeDebit();"));
});

test("a mail that is missing a field still answers its rule instead of refusing the write", async () => {
  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");
  const sales = rules
    .slice(rules.indexOf("match /sales/{saleId}"), rules.indexOf("// ---------- presence"))
    // Comments describe the trap; `create` is where those keys are required.
    .split("\n").filter((line) => !line.trim().startsWith("//")).join("\n")
    .replace(/allow create: if [\s\S]*?;\n/g, "");

  /* `request.resource.data.sellerPhone` on a mail that has no number raises,
     and a raised read denies. That is exactly how "Ask the seller for
     something" failed while crediting worked: the message statement also
     resolved the save-a-number clause, that mail carried no sellerPhone, the
     read errored, and the whole statement was refused.

     These fields are all optional — a mail submitted before the field existed
     simply has none of them — so each is read with `.get(field, default)`.
     Fields the create rule requires (uid, status, claimedBy, submissions,
     updatedAt, createdAt) may be read directly. */
  const optional = [
    "sellerPhone", "sellerContactBy", "verificationType", "verificationStatus",
    "verificationRequestedAt", "verificationRequestedBy", "verificationValue",
    "adminReply", "adminReplyAt", "adminReplyBy", "payout", "paidAt",
    "rejectionReason", "reviewedBy", "reviewedAt"
  ];
  const offenders = [];
  for (const field of optional) {
    const direct = new RegExp(`(?:resource|request\\.resource)\\.data\\.${field}\\b`, "g");
    for (const match of sales.matchAll(direct)) {
      offenders.push(`${field} at sales offset ${match.index}`);
    }
  }
  assert.deepEqual(offenders, [], "optional fields are read with .get(field, default)");

  // One statement per kind of desk write: none of them may be decided by the
  // clause for another.
  for (const clause of ["subAdminProgress", "subAdminAddsContact", "subAdminMessage"]) {
    assert.match(rules,
      new RegExp(`allow update: if isSubAdmin\\(\\) && resource\\.data\\.claimedBy == uid\\(\\)\\n\\s*&& ${clause}\\(\\);`),
      `${clause} has its own statement`);
  }

  // A message is four fields on a mail the desk holds, and the rule says so:
  // nothing about status, verification or payout stands in its way.
  const message = rules.slice(rules.indexOf("function subAdminMessage()"), rules.indexOf("function subAdminProgress()"));
  assert.match(message, /hasOnly\(\['adminReply', 'adminReplyAt', 'adminReplyBy', 'updatedAt'\]\)/);
  // .size() counts UTF-8 bytes, so the bound has to be in bytes: a 200-letter
  // box can hold 800 bytes, and a rule that counts letters refuses it.
  assert.match(message, /size\(\) <= 800/);
  assert.doesNotMatch(message, /status|verification|payout|claimedBy/,
    "the message statement judges only the message");

  // Each judgement is made only about a field the write actually changes.
  assert.match(rules, /changed\.hasAny\(\['status'\]\)/);
  assert.match(rules, /changed\.hasAny\(\['verificationType'\]\)/);
});

test("the deployed ruleset can be told apart from the one in git", async () => {
  const rules = await fs.readFile(path.join(root, "firestore.rules"), "utf8");
  const firebase = await fs.readFile(path.join(root, "js/firebase.js"), "utf8");
  const setup = await fs.readFile(path.join(root, "setup-check.html"), "utf8");
  const desk = await fs.readFile(path.join(root, "subadmin-desk.html"), "utf8");

  /* A rules deploy can report success while the live ruleset stays stale, and
     then every new rule looks like "this account may not do that". One
     document id only this file allows makes the read itself the answer: an
     empty answer means these rules are live, permission-denied means they are
     not. The id and the constant have to move together. */
  const version = /export const RULES_VERSION = "([^"]+)";/.exec(firebase);
  assert.ok(version, "the build carries a rules version");
  assert.match(rules, new RegExp(`version == '${version[1]}'`),
    "the rules answer to the version this build expects");
  assert.match(rules, /match \/rulesVersion\/\{version\} \{\s*allow get: if version ==/);
  assert.match(setup, /getDoc\(doc\(db, "rulesVersion", RULES_VERSION\)\)/);
  assert.match(desk, /deployedRulesVersion\(\)/);
  // The refusal must say the deploy did not take effect, not leave the desk guessing.
  assert.match(desk, /running an OLDER ruleset than this page/);
});

test("a rules deploy cannot report success without being checked", async () => {
  const workflow = await fs.readFile(path.join(root, ".github/workflows/deploy-firestore.yml"), "utf8");
  const publish = await fs.readFile(path.join(root, "scripts/deploy-rules.mjs"), "utf8");
  const api = await fs.readFile(path.join(root, "scripts/lib/rules-api.mjs"), "utf8");

  /* `if ! firebase deploy ... | tee log; then` is judged by tee, which succeeds
     whenever it can write a file. That is how five deploys went green while
     production kept an older ruleset, and how every new rule reached the desk
     as "this account may not do that". The status of a pipeline has to be the
     status of the deploy. */
  assert.match(workflow, /set -o pipefail/);
  // Only real commands count: the comment above the step quotes the old line
  // to explain it, and that quotation is not a command.
  assert.doesNotMatch(workflow, /^\s+if ! npx[^\n]*\|\s*tee/m,
    "the deploy's exit status must not be read through a pipe to tee");

  /* `firebase deploy` asks the Service Usage API whether Firestore is enabled
     before it sends anything, and this project's service account is refused
     there. So rules are published over the Rules API instead: create a
     ruleset, point the release at it. Indexes may still use the CLI. */
  assert.match(workflow, /node scripts\/deploy-rules\.mjs/);
  // Comments quote the old command to explain it; only commands count.
  assert.doesNotMatch(workflow, /^\s+(?:if ! )?npx[^\n]*firebase-tools[^\n]*firestore:rules/m,
    "rules must not go through firebase-tools: its Service Usage check fails first");
  assert.match(publish, /projects\/\$\{PROJECT\}\/rulesets/);
  assert.match(publish, /method: "POST"/);
  assert.match(publish, /method: "PATCH"/);
  // UpdateRelease takes { release, updateMask }; flat, it is a 400 and the
  // ruleset is created but never released.
  assert.match(publish, /release: \{ name: RELEASE, rulesetName \}, updateMask: "rulesetName"/);
  assert.match(api, /releases\/cloud\.firestore/);

  /* And it must distrust its own exit code: read the release back and compare
     it with the file in this commit. */
  assert.match(publish, /rulesetName/);
  assert.ok(publish.includes('export const RULES_VERSION = "([^"]+)";'),
    "the publisher reads the version from js/firebase.js rather than a copy");
  assert.match(publish, /not contain \$\{VERSION\}/);
  assert.match(api, /process\.exit\(1\)/);
  // A key from another project authenticates fine and deploys to the wrong
  // place; the public half says which project it belongs to.
  assert.match(api, /key\.project_id !== PROJECT/);

  /* The failure has to be readable afterwards. The job summary is for people,
     the artifact host is not reachable from every network, the commit is. */
  assert.match(workflow, /actions\/upload-artifact@v4/);
  assert.match(workflow, /name: rules-deploy-log/);
  assert.match(workflow, /project in key/);
  assert.match(workflow, /MISMATCH/);
  assert.match(workflow, /commits\/\$\{\{ github\.sha \}\}\/comments/);
  assert.match(workflow, /if: failure\(\)/);
});
