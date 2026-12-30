# MailMart

Static MailMart frontend backed by Firebase Authentication, Cloud Firestore, and
Firestore Security Rules.

## Firebase setup

1. In the Firebase console, open **Build → Authentication → Sign-in method** and
   enable **Email/Password** and **Google**. Until Email/Password is enabled,
   every sign-up and sign-in is refused — `setup-check.html` reports exactly
   this as "Email/Password sign-in enabled: fail".
2. Open **Build → Firestore Database** and create a database.
3. Deploy the access rules:

   ```sh
   firebase deploy --only firestore:rules,firestore:indexes
   ```

   Until this step runs, the database uses the default deny-all rules and every
   page that reads Firestore fails. `.firebaserc` pins the project (`mailmartz`)
   so the command targets the right one; `setup-check.html` confirms it worked.
4. Add **`easypay-ng.github.io`** to **Authentication → Settings → Authorized
   domains**, otherwise Google sign-in is blocked and sign-in emails are
   rejected. Firebase ships that list containing only `localhost`,
   `mailmartz.firebaseapp.com` and `mailmartz.web.app` — none of which is where
   this site is actually served from (see **Hosting** below), so "Continue with
   Google" fails with `auth/unauthorized-domain` until the Pages domain is
   added by hand. Email/password sign-in is unaffected: it is not
   origin-restricted, which is why this can go unnoticed for a long time.
5. Register the administrator accounts. The addresses in `ADMIN_EMAILS` land on
   `admin.html` after signing in; everyone else lands on `dashboard.html`.

The browser configuration lives in `js/firebase.js`. A Firebase web API key
identifies the project — it is not a secret and is safe to ship in client code.
Never commit a service-account key.

## Hosting — and the trap that comes with it

The site is served by **GitHub Pages**, from the `main` branch, at
<https://easypay-ng.github.io/MailMart/>. It is *not* served by Firebase
Hosting, even though `firebase.json` still carries a `hosting` block and
`package.json` still has a `deploy:hosting` script.

That split is the single most important thing to understand about deploying
this app, because it is quietly asymmetric:

| File | Published by pushing to `main`? |
| --- | --- |
| `*.html`, `css/`, `js/` | **Yes** — Pages copies them straight out |
| `firestore.rules` | **No** — needs a Firebase deploy |
| `firestore.indexes.json` | **No** — needs a Firebase deploy |

Pushing to `main` therefore updates the *frontend* and nothing else. Editing
`firestore.rules`, committing it, and watching the Pages build go green looks
exactly like a successful deploy — but the database is still running whichever
ruleset was last sent to Firebase. For a database that has never had one sent,
that is the default **deny-all** ruleset, and then every page that reads
Firestore fails at once with `permission-denied`, signed in or not, admin or
not. That is the usual explanation for "it works locally but the live site
can't load anything".

Deploy the rules explicitly:

```sh
npm run deploy:rules      # firebase deploy --only firestore:rules,firestore:indexes
```

Or let CI do it: `.github/workflows/deploy-firestore.yml` deploys the rules and
indexes whenever either file changes on `main`. The workflow fails loudly until
a `FIREBASE_SERVICE_ACCOUNT` repository secret is added; a green Pages deploy
does not mean Firestore rules were deployed. The secret holds a service-account
JSON key from **Firebase Console → Project settings → Service accounts →
Generate new private key**. That key is a real credential: it belongs in GitHub
Secrets and must never be committed.

## How administrator access works

There are two halves, and only the first one is security:

- **Enforced (server-side):** `firestore.rules`. It only ever allows `isAdmin`
  to be true for an address on the administrator list, and it is what stops a
  non-admin from reading the `sales` collection. This evaluates on Google's
  infrastructure and cannot be bypassed from the browser.
- **Cosmetic (client-side):** `js/admin.js`. It decides where a user is
  redirected after signing in, and `admin.html` re-checks the flag before
  rendering. Deleting this check changes where the browser goes, not what
  Firestore will hand over.

To change who is an administrator, edit **both** `ADMIN_EMAILS` in `js/admin.js`
and `adminEmails()` in `firestore.rules`, then redeploy the rules.

Optionally, `scripts/set-admin-claims.mjs` sets an `admin: true` custom claim
via the Firebase Admin SDK. The app does not depend on it, but it is convenient
if you add a backend later. It needs a service-account key, which must never be
committed.

### Looking up a user

**Admin → Users** (`admin-users.html`) lists every profile in `users/`. Search by
name, email, phone, user ID or referral code, then open a user to see what they
registered with, their seller verification (including the ID photo), referrals
and full wallet ledger with receipts. The screen is read-only; money is still
moved from **Wallet Admin**. Search runs in the browser over the whole `users`
collection, which is fine for a modest member base but would need server-side
search for a very large one. Passwords and sign-in history live in Firebase
Authentication and are not readable from the browser.

## Marketplace

Sellers apply under **Sell → Verification**. An administrator approves them,
which sets `isSeller` on their user document — the Firestore rules check that
flag before allowing listings.

The marketplace home features an administrator-managed carousel of up to five
photos. Banner uploads are resized, compressed to JPEG, and stored as base64 in
the dedicated `settings/marketplaceBanners` document; administrators can review
image descriptions and publish carousel changes from **Marketplace Admin**.

Verified sellers can publish products with up to four photos, variations,
stock/low-stock indicators, delivery estimates, state-specific delivery fees,
and optional seller-set weekly or monthly payment plans. MailMart's separate
email buying/renting service is promoted as a banner; it is not a category for
user-created email listings.

The admin sets three separate marketplace charges under **Marketplace Admin
→ Fees**: buyer purchase fee (flat per order), seller listing/upload fee
(charged once when a new listing is posted), and seller sale commission
(percentage of the goods subtotal, excluding delivery). Paid Hot Deals and
Featured placements have independent admin-set prices, run for 24 hours, and
can be renewed for another 24 hours. A promotion request is charged to the
seller's wallet only after admin approval; the product listing itself remains
live when its promotion expires. Fee settings default to zero until MailMart
sets the agreed amounts. Affiliate commission is separate and funded by
MailMart, not deducted from the seller payout.

Buying an item records an order and raises a pending debit. An administrator
confirms payment; that atomically charges the buyer and pays the seller's
installment share with the configured seller commission deducted. Delivery can
be handled by the seller or MailMart. Ordinary orders are not paid out without
buyer confirmation; a delivery proof includes a picture and recipient
signature. The order-linked chat is visible only to its buyer, seller and
MailMart administrators. Admin/support can manually resolve a delivery dispute.

Voluntary cancellation of a paid, not-yet-dispatched order is reviewed by
MailMart. The buyer can request either full paid-amount wallet credit with no
fee, or a wallet refund after a fee of 20% of the full order price, capped at
the amount already paid. If MailMart or the seller cannot fulfill, an admin can
issue a full wallet refund of the amount actually paid. Seller payouts already
made are not automatically reversed; recovery/returns are a separate operator
decision. The browser's order quote is recomputed in `firestore.rules` against
the live listing and configured buyer/seller charges. Support/social URLs for
WhatsApp, Telegram, YouTube and X are admin-managed HTTPS settings and appear
only after official account URLs are configured; no unverified profile links
are seeded.

### Seller email notifications

Sellers are emailed when they receive an order, and buyers receive a status/refund notice after an administrator reviews a paid-order cancellation or issues a fulfillment-failure refund. General event and announcement emails use this same **Trigger Email** extension, which watches documents in `mail`. The browser queues only the narrowly authorized transactional notices; the scheduled Admin SDK worker queues general notification messages after applying the administrator's channel and event policy. Install the extension with:

```sh
firebase ext:install firebase/firestore-send-email --project mailmartz
```

It needs working SMTP credentials, and it requires the Blaze plan. The code
assumes the extension is watching the `mail` collection; it does not install the
extension, set its SMTP credentials, or verify delivery. Confirm the extension
instance and send a test before leaving **Admin → Notifications → Email
notifications** enabled. Without it, general email documents are only queued,
not delivered. The extension runs with admin privileges, so the `mail` rules
constrain browser writes: buyers can notify only the real seller for an order,
while admins can notify only the buyer for an approved cancellation or
fulfillment refund. The scheduled worker uses the Admin SDK and its own
server-side policy/recipient checks, never a browser write, for general
notifications.

## PWA installation

MailMart can be installed from its **Install app** button, which is available on
every site page and repeated in the marketing home-page hero. On supported
Android/desktop browsers it opens the native install prompt; on iPhone/iPad it
shows the Safari **Share → Add to Home Screen** steps. The button hides after the
browser reports that the PWA is installed.

`manifest.webmanifest` sets the app name, standalone display mode, `/`-relative
scope and branded 192/512-pixel icons. `sw.js` precaches the static page shell,
styles and local scripts, refreshes same-origin files when online, and shows
`offline.html` when an uncached route is opened without a connection. The PWA
shell can open offline, but sign-in, account data, checkout and Firebase-backed
features still require internet access. The worker derives its scope from its
registration so the same files work from GitHub Pages' `/MailMart/` subpath.

## Official Telegram group

MailMart’s customer community is hosted in our official Telegram group. Join
MailMart Nigeria at [t.me/MailmartNigeria](https://t.me/MailmartNigeria). The
link is published directly on the homepage, dashboard and marketplace; it does
not depend on administrator-configured social links.

## Notifications

MailMart has a notification centre: a bell (top bar on the dashboard, a floating
button elsewhere) with a feed of commerce events and administrator announcements,
plus browser system notifications while a MailMart page is open and permission is
granted. Closed-app email alerts go to members’ registered account addresses;
opted-in devices also get Web Push (VAPID) alerts with MailMart closed. The
administrator can edit event wording, enable/disable email, and send an
**all-member announcement** at **Admin → Notifications** (`admin-notifications.html`).

The switchboard is a single Firestore document, `settings/notifications`:

```json
{
  "version": 1,
  "channels": {
    "inApp": true, "browser": true, "sound": true,
    "email": true, "push": true, "digest": true
  },
  "audiences": { "buyer": true, "seller": true, "account": true, "admin": true },
  "events": {
    "buyer_shipped": {
      "enabled": true,
      "title": "Order Update",
      "body": "Your order {orderId} has been dispatched! Track your order in your dashboard."
    }
  }
}
```

There is one entry per event. Orders cover received, payment confirmed,
dispatched, completed, cancelled/refunded and balance-due; wallet covers deposit
approved or declined, withdrawal paid or declined, payouts and refunds; digital
services cover social-account and email-code requests; seller verification
covers approval and rejection; administrators get new orders awaiting payment.
Each can be turned off or reworded independently. The four `audiences` switches
are master switches: turning “Buyer” off silences every buyer event everywhere
without discarding the wording saved for it. `{orderId}`, `{item}`, `{total}`,
`{statusLabel}`, `{buyer}`, `{seller}` and `{actor}` are available placeholders.
Saving takes effect on every open page immediately (the client watches the
document); a missing or half-saved document falls back to the catalogue defaults
in `js/notification-policy.js` rather than breaking the bell.

Administrators can also send a one-off announcement to all members from the same
page. The latest 50 notices are stored in `settings/announcements`, which signed-in
members can read and only administrators can write. Open in-app feeds update live
when that channel is enabled; email recipients are queued from registered account
profiles, and opted-in devices receive the notice on a scheduled run when
the push channel is enabled. The feed shows announcements as unread even when
a member was away when they were published.

Firestore rules keep `settings/*` readable to signed-in users and writable only
by administrators, so the browser cannot re-enable an event or edit its own
wording.

### What actually delivers an alert

Three paths share one policy: the browser feed, scheduled email and Web Push. The scheduled worker folds records through the same pure
`js/notification-policy.js` module as the in-app bell.

**1. The in-app bell (while a MailMart page is open).** The page keeps live
listeners on the records the person's rules already allow: their orders as
buyer and seller, their wallet ledger, their service requests, and their
verification document — plus platform-wide orders and service requests for an
administrator. A status or activity the administrator enabled appears in the
feed, and the browser's Notification API raises a system alert. `sw.js` supplies
the click handler and the `ServiceWorkerRegistration.showNotification` path
Android Chrome requires.

**2. Scheduled email (with MailMart closed).**
`.github/workflows/notify-cron.yml` runs `scripts/notify-worker.mjs` on a
schedule. For each enabled event it resolves the member's registered address from
`users/{uid}.email` and queues one email per person in the `mail` collection.
A lone alert keeps its configured wording; multiple alerts become a short
digest. Turning **Channels → Email notifications** off stops new general
notification emails without affecting the in-app bell or push channel.

The worker uses a stable mail-document ID and commits the email queue row and
its channel-specific `notifyLog` records together, so an interrupted run does
not enqueue the same digest twice. A queue row means “handed to the extension”,
not “delivered to the inbox”: Firebase Trigger Email must be installed and
configured with SMTP credentials. It is a separate Firebase service from this
worker, requires the Blaze plan, and is not installed/configuration-verified by
this code change. If the extension is not ready, the worker can create queue
rows but that alone will not send email. Email defaults on when there is no
saved notification policy, so configure the extension first or turn the email
switch off until it is ready.

The worker scans commerce records changed since its last complete run (stored in
`notifyState/cursor`), reaching back at most 24 hours. Recent all-member
announcements are retried for up to 24 hours, and email queueing is capped at
`MAX_EMAILS_PER_RUN` (default 250). Anything left over is picked up next run.
The email channel uses the email address on the MailMart profile; it does not
expose a user-editable email field or an SMTP credential to the browser.

**3. Web Push (with MailMart closed).** Members turn it on per device under
**Dashboard → Push alerts** or from the bell. The browser subscribes using the
VAPID public key and saves the subscription at
`pushSubscriptions/{uid}/devices/{id}`. The same scheduled worker signs each
message with the private key and sends it through the browser vendor's push
service; `sw.js` shows it. Expired subscriptions are deleted automatically.
No Firebase Blaze plan or extra app is needed. Sent alerts are logged as
`notifyLog/{event}:{kind}:{record}::{uid}::push`.

Limits worth knowing:

- **Not instant.** GitHub treats `*/5` as best effort, and runs of this
  repository have been 3–8 hours apart. Instant delivery needs something that
  reacts to database writes, such as a Cloud Function (Blaze plan).
- **Scheduled workflows pause** after 60 days without repository activity.
- **iPhone and iPad** need iOS 16.4+ and MailMart added to the Home Screen.
- **Signing out** stops alerts on that browser until the same account returns.

#### VAPID keys (one time)

```sh
npx web-push@3.6.7 generate-vapid-keys
```

In GitHub → **Settings → Secrets and variables → Actions**, add
`VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`. Then run **Actions → Send
notifications → Run workflow** once: it publishes the public key to
`settings/webPush`, which is where browsers read it. Never commit or share the
private key. Changing the keys invalidates existing subscriptions; devices
re-subscribe the next time their owner opens MailMart.

### Deploying this

The `devices` subcollection needs the updated `firestore.rules` published to
Firebase. `.github/workflows/deploy-firestore.yml` does this on pushes to `main`;
check that the run is green, because a failed run leaves the old rules live.
The workflows also need the `FIREBASE_SERVICE_ACCOUNT` secret. Email separately
needs the Firebase Trigger Email extension and working SMTP credentials.

### Trying it quickly

1. Install and configure Firebase Trigger Email with SMTP credentials, then
   verify a test email before enabling the channel. The existing setup command
   is in [Seller email notifications](#seller-email-notifications).
2. Sign in as an administrator, open **Admin → Notifications**, leave
   “Order dispatched” enabled, and make sure **Email notifications** is on.
3. Ship a test order. The buyer's email address from `users/{uid}.email` should
   receive “Order Update” after the scheduled worker queues it and the extension
   processes it. The buyer's open page also shows the in-app notice.
4. On a phone, sign in as the buyer and turn on **Dashboard → Push alerts**,
   then close MailMart. Ship another order and run the **Send notifications**
   workflow by hand; the alert should arrive.

`tests/notifications.test.mjs` covers policy merge, audience separation, event
matching, digests and de-duplication offline. `tests/notification-email.test.mjs`
covers address validation, escaped email content and stable mail queue IDs; both
suites need no Firebase. `tests/web-push.test.mjs` covers push delivery and
the catch-up window.

## Referrals and affiliates

Open **Dashboard → Referrals & Affiliates** (`referrals.html`). The program has
four reward tracks, all in naira. Referrals must be email-verified and approved
by an administrator before their rewards can be released:

| Program | Qualification | Recipient and amount | Frequency |
| --- | --- | --- | --- |
| Email referral | The invitee’s approved email sale is paid into their wallet | Referrer: **₦200** | Once per invitee, with the first payout |
| Goods referral | The invitee’s first paid goods order is delivered and they confirm receipt | Referrer: **₦500**; invited buyer: **₦200** | Once per invitee, not every order |
| Affiliate sales | A sale attributed at checkout to an approved affiliate is fully paid, delivered and confirmed | Affiliate: admin-set category/product rate (fallback **5%**) of the discounted goods subtotal; paid by MailMart | Per qualifying order |
| Lifetime direct-referral activity | Eligible earnings/spending actually settle; purchases are fulfilled | Referrer: **4–5%**, chosen by admin for that referral | Every eligible event, no expiry or downline |

**Registration alone earns nothing.** Email verification is available at sign-up
and on the referral page, and is required before applying to be an affiliate.
Delivery and buyer purchase fees never enter the affiliate calculation. Admin can
set category defaults and per-product overrides (fallback 5%); for example, a 5% rate on ₦10,000
of goods pays **₦500** from MailMart funds, regardless of the delivery/service
fees. The seller payout is not reduced by affiliate commission.

### Links and attribution

- Invitation links point to `register.html?ref=MM-<uid>`. The entire,
  case-sensitive Firebase UID is used, avoiding truncated-code collisions.
  A code may also be entered on the registration form. Existing users get a
  code when they open Referrals; they cannot retroactively add an inviter.
- Profile, code and invitation record are created atomically. If profile
  creation fails, the pending invitation is bound to that specific new UID in
  session storage, so the dashboard/wallet repair in the same browser tab can
  retry it without assigning it to another account. Browsers that disable
  session storage support this only in the current document.
- Only exact public `referralCodes/{code}` lookups are available before login.
  They contain a UID, affiliate availability and timestamps, **not** private
  user profiles. Invitation history uses minimal `referrals` records instead
  of granting referrers permission to read their invitees’ accounts or sales.
- Affiliate links point to `marketplace.html?aff=MM-<uid>`; an optional `item`
  parameter opens a specific product. Signed-out buyers return to that product
  after signing in/registering. The code persists in that tab, can be replaced
  by another link, and is visible/editable at checkout. An inactive or invalid
  code must be corrected or removed; it is never silently credited elsewhere.
- Affiliate approval is checked by the rules when the order is placed. The
  stored affiliate and referrer cannot change afterwards. Suspending an
  affiliate prevents new attributions but does not revoke already attributed
  legitimate sales. An affiliate cannot earn on their own purchase or listing.
  Referral rewards are direct/one-level only; there are no rewards on referrals
  of referrals.

### Administrator operations and money movement

Use **Admin → Referrals & Affiliates** (`admin-referrals.html`) to approve,
reject, suspend or reactivate affiliates. Applicants must accept the affiliate
terms and describe how they will bring sales; rejected applications may be
resubmitted without erasing the previous review metadata.

The email reward is part of `payEmailSale()` itself. For approved referrals the
seller payout and ₦200 referrer credit commit together. Otherwise the seller
still receives their approved payout and the fixed reward is queued in
`referralClaims`; it is not spendable until reviewed and released. The first-paid
sale marker is set immediately so a second sale cannot consume another fixed
bonus. A sale must be approved before **Pay into wallet** is available.

For goods, confirmation of delivery records the first completed order on the
invitation record but **does not move money**. This shared record serialises
simultaneous deliveries, so an administrator cannot consume the first-purchase
bonus by reviewing a later order first. After delivery, use **Release eligible
rewards** in Referral Admin. It atomically applies every eligible credit, wallet
balance, immutable ledger entry and review marker. Later orders skip fixed
purchase bonuses but can still earn affiliate commission. Unpaid, cancelled,
undelivered and refunded orders do not qualify. Refunds/cancellations are only
available before reward completion; a completed, rewarded order cannot be
refunded through this workflow.

The fixed bonuses and affiliate commission **can stack** if both independently
qualify. A referrer who is also the attributed affiliate receives both credits;
the balance is accumulated once, with separate ledger rows and running balances.
All program rewards are **platform-funded**, with the quoted seller payout
unchanged. There is no automatic budget/funding-pool debit; the operator must
budget for these credits just as for manual admin credits.

The wallet’s referral transaction types are `email_referral`, `purchase_referral`,
`purchase_welcome`, `affiliate_commission` and `lifetime_commission`. Deterministic IDs and one-time
milestone markers prevent retries/concurrent reviews from paying twice. Only
administrators can write completed rewards, and the rules validate their source
events, recipients and amounts. Ordinary users cannot raise pending rewards,
change their inviter, or activate affiliate access. Wallet-balance arithmetic
still has the existing trusted-administrator boundary described below.

**Deployment:** publish the frontend **and** run `npm run deploy:rules` to deploy
the new rules and indexes. A Pages deploy alone is insufficient. No Cloud
Function, service-account file in the browser, or new paid extension is needed.
New orders store their payment-ledger document ID; settlement of older orders
resolves the existing payment outside the transaction, then revalidates it
inside. This also fixes the Web SDK’s unsupported transaction-query/read-after-
write path in the former marketplace settlement code.

### Referral verification, lifetime commission and dashboard

- New invitation records start `unverified`, or `pending` if the Firebase sign-in
  email is already verified. Verification uses the actual Firebase ID token;
  it **never automatically approves a referral** or clears a fraud flag.
- **Referral Admin → Referral verification & abuse review** supports pending,
  approved, flagged and rejected cases, public reasons, spam/bot/duplicate/
  reward-looting risk categories, and a per-referral **4–5% rate**. The initial
  rate is 4%; admin changes apply to future events. Claims keep the event's
  original rate. Approval requires recorded sign-in email verification.
- Public decisions are visible to the inviter/invitee. Investigation notes are
  in separate, admin-only append-only `referralAudit` records, not on the shared
  referral record. This is a **manual review queue**, not an automatic bot or
  fraud detection system.
- Real eligible ledger types are `email_payout`, `order_payment`, `order_payout`,
  legacy `social_sale` records, `social_purchase` and `rental_payment`. New
  social settlements are customer purchases only. Commission uses the actual
  settled naira amount (including the fees in an actual goods debit;
  unlike the separate product-specific, goods-only affiliate base). Deposits, withdrawals,
  refunds, arbitrary admin credits and **all referral/affiliate rewards are
  excluded**. No recursive rewards-on-rewards or downline commissions.
- Every lifetime event queues `referralClaims/lifetime_<sourceTransactionId>`;
  it does not immediately inflate available cash. Admin releases only after
  referral approval, exact source/amount validation and business fulfilment.
  Goods require confirmed delivery **and full payment** where applicable.
  Lifetime rewards are additional platform-funded credits, not deductions from
  the invitee's quoted earnings and not extra purchase charges.
- Fixed first-purchase bonuses held during referral review release or reject
  **together**. An unrelated approved affiliate's valid commission can proceed
  independently. Flagged/rejected referrals accrue no new rewards while blocked;
  existing pending claims remain blocked until the referral is approved, or
  until the claim itself is rejected with a reason. Paid rewards are immutable.
- `referrals.html` uses real approved-referral counts, pending claim totals and
  the current wallet balance in the screenshot-inspired 2×2 cards. Successful
  means verified/admin-approved, not just registrations. **Shopping credits
  are not enabled**: no issuance/redemption policy was provided, so that card
  explicitly shows ₦0/not enabled. All current bonuses are cash. Screenshot
  example balances are never seeded into user accounts.
- Existing invitation records are not silently auto-approved or retroactively
  attributed. An existing invitee can verify their email and enter review;
  already paid fixed bonuses/ledger entries remain one-time. New lifetime claims
  are created by future settlement events, not by scanning historical deposits.

## Seller-set goods instalments

Sellers choose whether a product allows weekly (1–35 payments) or monthly
(1–12 payments) instalments. Plans are zero-interest; the entire order total is
split in integer kobo and the final payment absorbs rounding. Buyers may also
choose full “cash-and-carry” payment, which must be paid in full before dispatch.
All instalment plans require full payment before the product is delivered.

For plans longer than three weeks or two months, the seller must bring the
product to MailMart's office for receipt/verification before the plan is
available. Each order snapshots its payment schedule and fulfillment terms.
Due dates advance by weeks or calendar months from the first confirmed payment.
The buyer can request the next installment from **Orders**; each payment is
confirmed by an administrator under **Marketplace Admin → Awaiting payment**.
Payment and the seller's share settle atomically, so the seller is paid only the
current installment share and the configured sale commission is deducted.
There is no automatic wallet debit or reminder service.

The missed-payment policy still needs a secure scheduled backend before it can
be automated. In particular, the requested first-missed-payment carry-over and
second-miss cancellation/no-refund rule conflicts with paying the seller as
each installment arrives (and the instruction that defaulted funds go to
MailMart). The app does **not** currently auto-cancel/default an order or divert
already-settled installment money; that accounting must be clarified before
launching long-duration plans.

For a paid, not-yet-dispatched order, a buyer can request cancellation for
review: either the full amount paid as no-fee wallet credit, or a wallet refund
after a fee equal to 20% of the full order price, capped at the amount already
paid. If MailMart or the seller cannot fulfill, an administrator can issue a
full refund of the amount actually paid. Already-issued seller payouts are not
automatically reclaimed; returned goods and seller/platform recovery remain an
admin decision. Canceled/refunded orders are excluded from completed-order
rewards.

## MailMart social sales and manual Gmail code rentals

User entry: **Dashboard → Services** (`services.html`). Administration:
`admin-services.html`, linked from the other admin desks. Catalogs are empty
until an administrator configures real prices and availability; no fictional
stock, balances, Gmail accounts or rental codes are generated.

### MailMart social accounts for customer purchase

An administrator lists social accounts or business assets that MailMart owns or
is authorized to transfer, sets one customer price, and manages available
stock. Customers can request a purchase from MailMart; this flow no longer
accepts social-account sales from users. Offers must describe only transfers
permitted by the platform. The app never collects passwords, session cookies or
recovery secrets.

A purchase request snapshots the current admin price. A changed displayed
quote requires review/renewed consent; later catalog edits do not reprice an
accepted request. Admin manually verifies MailMart's entitlement, the platform
permission, available stock and the completed handoff. Completion atomically
debits the quoted wallet amount, reduces stock, writes one immutable ledger row
and queues the eligible lifetime claim. Rejection/cancellation of an uncharged
request moves no money. Personal-account trades forbidden by a provider's terms
must not be listed or approved. Legacy inbound social-sale requests can only be
rejected; they cannot be settled.

**External transfer limitation:** this is a reviewed request/settlement flow,
not a provider API or escrow service. No external social-platform transfer can
be rolled back by a Firestore transaction. Buyer funds are rechecked at
settlement, not reserved at request creation; operators must establish a safe
handover/payment procedure and resolve external transfer disputes. Do not
represent it as automatic account delivery or protected escrow.

### Authorized Gmail code rentals

1. Admin creates categories (for example card-sale-platform registration,
   Instagram registration, other authorized tests), sets **at least ₦50/code**,
   and enables availability only when an authorized inbox can be provided.
2. A verified user chooses a category and explains their authorized purpose.
   The full category price must be available at request time; ₦50 alone is not
   sufficient for a higher-priced category. **One request = one code.**
3. Admin reviews the use, supplies an existing inbox they control or are
   authorized to provide, and confirms that authorization. Assignment atomically
   **rechecks and reserves/debits the quoted code price**. Insufficient funds or
   duplicate assignment leaves the request and wallet unchanged.
4. The customer sees the assigned address, not a Gmail login. Admin manually
   retrieves the requested code from that authorized inbox and delivers it.
   Delivery finalizes the reserved ledger entry without charging twice. Only
   then is a lifetime commission claim created.
5. The code is in private `rentalCodes/{rentalId}`, **not** the permanent rental
   record, financial ledger, referral record or public catalog. In-app access expires ten
   minutes after delivery (provider expiry may be sooner); rules deny expired reads even to admin clients and
   prohibit collection listing. If an unfulfilled funded rental is rejected,
   refund exactly its reserved price once; no lifetime commission is earned.

Gmail dot/plus/Googlemail aliases share one canonical lock. A mailbox is bound
to one customer and cannot be recycled to another customer or used by two active
rentals, avoiding cross-customer account-recovery exposure. Users acknowledge
that a temporary code service does not grant permanent mailbox ownership.

**No automatic Gmail-account generation, Gmail API integration, unauthorized
inbox access, other people's sign-ins, financial/banking OTPs, spam, mass
registration or restriction bypass.** Requests are manually reviewed, not a
technical guarantee of an external provider's consent. Admin must reject
unapproved purposes. No permanent email account, inbox login or password is
sold to customers through Services. The separate legacy user-to-MailMart
email-sale workflow is unchanged and is extremely sensitive; see Security notes
below before enabling it.

**Production retention gate:** enable Firestore TTL on
`rentalCodes.expiresAt` (Console → Firestore → TTL, or an appropriately authorized
`gcloud firestore fields ttls update expiresAt --collection-group=rentalCodes
--enable-ttl --project=mailmartz`). TTL deletion is asynchronous; expiry access
control is enforced by rules even before deletion. Code payload indexing is
excluded in `firestore.indexes.json`. Never use service-account keys or Gmail
passwords in client code. Decide lawful retention/deletion for request metadata
and investigation records separately before launch.

## Wallet

The wallet is **naira-only**. Every amount stored in `users/{uid}.balance` and
every row of the `transactions` ledger is ₦, formatted with
`formatNaira()` from `js/wallet.js`. Nothing in the app quotes, stores or pays
a foreign currency.

There is one balance per account (`users/{uid}.balance`) and one append-only
ledger (`transactions`). A ledger row records the type, the direction, the
amount, the balance it produced (`balanceAfter`), and — when an administrator
acted — who acted. The types:

| Type | Direction | Who creates it | What it means |
| --- | --- | --- | --- |
| `deposit` | credit | the user (pending) → admin settles | Bank transfer into the wallet |
| `withdrawal` | debit | the user (pending) → admin settles | Payout to a Nigerian bank |
| `order_payment` | debit | the buyer, when placing a marketplace order | Held pending until an administrator confirms the order |
| `order_payout` | credit | settlement, atomically | The seller's share of a confirmed order |
| `email_payout` | credit | the sales screen, atomically | Payment for an approved email sale |
| `order_refund` | credit | a refund, atomically | A refunded order returned to the buyer |
| `listing_fee` | debit | seller listing creation, atomically | Admin-configured one-time fee for a new listing |
| `listing_promotion` | debit | admin approves a promotion, atomically | Paid 24-hour Hot Deal or Featured placement |
| `email_referral` | credit | first email payout, atomically | ₦200 to the invitee’s referrer |
| `purchase_referral` | credit | referral admin, after first delivery | ₦500 to the buyer’s referrer |
| `purchase_welcome` | credit | referral admin, after first delivery | ₦200 to the invited buyer |
| `affiliate_commission` | credit | referral admin, after paid delivery | Admin-set product rate of goods subtotal; MailMart-funded |
| `lifetime_commission` | credit | referral admin, after source/review checks | 4–5% of an eligible direct invitee event |
| `social_sale` (legacy) / `social_purchase` | credit / debit | legacy records / reviewed service settlement | Historical social-sale credits; new settlements debit the customer for a MailMart offer |
| `rental_payment` | debit | admin assigns, then delivers | Reserved one-code price, finalized on delivery |
| `rental_refund` | credit | admin rejects an unfulfilled funded rental | Return exactly the reserved code price |

Money moves in two steps, so that no user can credit themselves:

1. A user raises a **pending** request — a deposit (with a screenshot of the
   transfer), a withdrawal to a Nigerian bank, or a marketplace order (which
   raises its own pending `order_payment`). This appends a row to
   `transactions` and moves nothing.
2. An administrator settles it. This is the only thing that changes a balance:
   * deposits and withdrawals are settled from `admin-wallet.html`;
   * order payments are confirmed from **Marketplace Admin**, which charges the
     buyer, pays the seller, completes the pending `order_payment` row and
     writes the seller's `order_payout` row — all in one transaction;
   * email sales are paid from the sales screen (**Pay into wallet**), which
     marks the sale paid, credits the seller's balance and writes the
     `email_payout` row — again in one transaction.

Every settlement runs inside a Firestore `runTransaction()`, so the ledger
row(s) and the balance update either all land or none does — a half-applied
transfer is the one outcome a wallet must never produce. Settling an
`order_payment` from the wallet screen is refused by `js/wallet.js` (and would
charge the buyer twice); it belongs to the marketplace screen.

A refund is a new `order_refund` credit row, not an edit of history: the
purchase stays on the buyer's record and the refund sits next to it.

Deposits are manual by design: the administrator publishes the account users
transfer to, users upload proof, and an administrator confirms and credits —
the one-hour target. Withdrawals are approved, then marked paid once the bank
transfer is actually sent — the 24-hour target.

The `transactions` query needs the composite index in
`firestore.indexes.json`:

```sh
firebase deploy --only firestore:indexes
```

**Trust boundary, stated plainly:** the client computes the new balance, and
the rules only check that whoever writes it is an administrator. That stops
ordinary users cold, but a compromised or careless administrator session could
still write a wrong number. If you want the arithmetic verified server-side,
settlement should move into a Cloud Function. The ledger is append-only either
way, so a bad entry is always traceable.

## Migrating accounts from Supabase

Firebase and Supabase are separate identity systems, so accounts are not carried
over automatically. Pick one:

- **Re-registration** — simplest. Existing users sign up again.
- **Import** — the Firebase Admin SDK's `auth.importUsers()` accepts bcrypt
  hashes, which is what Supabase (GoTrue) stores. Export `auth.users` from the
  Supabase database and import with `{ hash: { algorithm: 'BCRYPT' } }`.

Either way, the `users` and `sales` rows in Postgres have to be copied into
Firestore by hand. There is no automatic conversion — export to JSON and write
the documents with a script.

## Email queue and sub-administrator desk

A seller submits a mail under **Sell Email**. It lands in a queue, and the
seller is told to keep the account open, because Google is about to send
something.

Someone at the desk claims the mail, logs the account in on their phone,
triggers Google's check, and asks the seller for it. The seller's page then
opens a field — a box for the code, or a request to type **done** once they
have tapped a prompt. Whatever they send goes straight back to whoever is
holding that mail.

**Only one person can hold a mail.** Claiming runs inside a Firestore
`runTransaction()`: it reads the mail, refuses if someone else already holds
it, and writes the claim otherwise. Two sub-admins tapping the same mail at
the same instant are serialised, so exactly one wins and the other is told it
is taken. `firestore.rules` enforces the same condition independently, so a
modified client cannot claim a mail that is already held — the transaction is
what makes it fair, the rules are what make it enforced.

Administrators promote sub-admins under **Desk Team**: find a registered user
by email and add them. Nobody can make themselves a sub-admin by signing up;
only an administrator sets that flag.

An appointed account does not have to know the desk's address. Once the
appointment is read from `users/{uid}.isSubAdmin`, **Mail Desk** appears in the
dashboard's menu (and in Settings as *Open mail desk*); administrators see the
same entry. Everyone else's dashboard looks exactly as before. The menu entry is
a shortcut, not the lock: `subadmin-desk.html` re-checks the flags against the
server and `firestore.rules` enforces them, so hiding the button protects
nothing that the rules do not already protect.

Someone on the desk asks the seller for things the way the Sales Review screen
does — **Ask for a code**, **Ask for a prompt**, or a message typed into
**Ask the seller for something** when the question is neither ("is the recovery
phone still yours?"). All three land on the seller's live Sell Email page; the
seller answers the free-form one in the follow-up box, and the reply appears
both in the card's seller notes and as a banner/chime on the desk. Only the
person holding the mail can send to that seller — the rules check `claimedBy`
before allowing the write.

**Who to ring.** A seller who is offline is not going to answer a code request,
so every mail on the desk carries the seller's contact panel: name, phone (a
`tel:` link plus a **WhatsApp** shortcut for Nigerian numbers) and the address
the member registered with. Those are **the details from registration**, read
from `users/{uid}`:

* the rules allow a desk account to **get one profile by uid** — the seller
  whose uid it already has from a sale — but not to **list** the member
  directory, which stays administrator-only. `get` and `list` are separate
  rules on purpose;
* the panel says where the details came from (*"From the details this seller gave
  at registration"*), and the wallet balance is never rendered on the desk even
  though the profile carries it;
* one profile read per seller per session, cached, so a desk full of mails does
  not hammer Firestore.

The seller's own page also copies `sellerName`, `sellerPhone` and `sellerEmail`
onto the submission (**Sell Email**), which is what the queue cards use and what
keeps the number visible when a profile read is refused — for example before the
rules are deployed. That refresh waits for the profile read to land rather than
racing the sale snapshot, which is what used to leave the panel empty on the one
visit that mattered. `js/email-queue.js#saleContact()` normalises the number for
both links; a submission with no details says so instead of inventing one.

Two more safety nets:

* **An administrator's desk view** can also write the registration details onto
  the sale once (`backfillContact`), so the copy survives an offline session and
  shows on the queue card for everyone.
* **Whoever is holding the mail** can save the number the seller gives them over
  the phone ("Save number" under the empty panel) when the registration has no
  phone on it at all. `saveSellerPhone()` writes `sellerPhone` and
  `sellerContactBy`; the rules allow it *only* while the field is still blank, so
  a later holder cannot quietly point the call at a different number.

**Approve, then credit — from the desk.** The card carries the whole outcome
for any mail the desk is holding, not only for the ones where the seller came
back with a code: type the payout in **Payout ₦**, **Worked — approve**, then
**Credit seller wallet**. The amount is whatever the person who approves types;
there is no fixed rate to keep in step with, and no second screen to visit.

Both the desk and Sales Review do the same thing under the hood:
`js/wallet.js#payEmailSale()` runs one transaction that marks the sale `paid`,
credits `users/{uid}.balance`, and appends `transactions/email_payout_<saleId>`
— wallet and audit trail land together or not at all. What differs is who is
trusted to move which wallet, because a sub-admin is not an administrator:

* **An administrator** at the desk (or on Sales Review) pays any approved sale,
  and the seller's invite reward is settled out of the same transaction, on the
  same terms as before.
* **A desk account** may only pay a mail it is *holding*, and the credit it
  writes names the sale on the wallet (`users/{uid}.lastPayoutSaleId`). The
  rules use that name: the new balance must equal the `balanceAfter` of the
  ledger row for *that* sale, that row must belong to *that* seller, and the
  sale must be one the caller holds and is marking paid. A sale that already
  credited the wallet cannot be named again, so one paid mail credits one
  wallet once — and a desk account cannot mint a balance with no mail to show
  for it. Cumulative arithmetic is never checked (that is `payEmailSale`'s job);
  the rules check that the number is one a real payout produced.
* **A seller who was invited by another member** is left to an administrator.
  Their payout also pays the inviter, which is a third wallet — administrator-
  only. The desk card says so and disables the button instead of failing on a
  refusal, and `payEmailSale()` refuses it before writing anything.
* A **paid** mail is finished: the desk can no longer push it back to
  approved/rejected, so a settled wallet cannot be reopened for a second payout.

The desk also shows **who did what** on a mail — "Asked by" the account that
requested the code or prompt, "Reviewed by" whoever completed or rejected it,
and the **reason** when it was rejected. Those fields were always written and
never displayed, and the Reject button on Sales Review used to write the status
alone; it now asks for a reason, records the reviewer, and the seller sees both
on their own status card.

New mails reach everyone with the desk open. The queue updates live, a banner
appears, the browser shows a notification once permission is granted, and a
short chime plays. A presence heartbeat records who has had the desk open in
the last two minutes, so both the desk and the team page show who is actually
there rather than who merely has permission.

### Working the queue on **Sales Review** (`admin.html`)

A sale document carries the mailbox being sold (`email`), its password and the
seller's `uid` — but no phone number. The contact details an administrator
needs when the seller has gone quiet live on `users/{uid}`, so the page reads
that profile once per seller (only an administrator may read another member's
profile under the rules) and renders it on the card:

* **Seller** — display name, falling back to the username and then the email.
* **Phone** — a `tel:` link, plus a **WhatsApp** shortcut for the numbers that
  fit the Nigerian numbering plan, because that is the channel that actually
  reaches someone who is offline.
* **Registered email** — the address the *member* signed up with, which is a
  different thing from the mailbox being sold (the card labels both).
* **Wallet** — the balance a payout would land in.

Sales Review lists the member directory because an administrator may; the mail
desk reads the same name, phone and email for one seller at a time, and sees the
reviewer and rejection reason on the card so a decision taken by an appointed
account is never anonymous.

`js/email-queue.js` also decides what still needs a person, so unattended mail
does not sink under everything already handled:

| Badge | Means |
| --- | --- |
| Seller replied — verify now | the seller answered a verification request; the desk is blocking them |
| Approved — payout not sent | the sale was approved but the wallet was never credited |
| Verification failed — try again | the code or prompt did not work |
| Not reviewed yet | nobody has approved or rejected it |
| Waiting on the seller | a verification was requested and the seller has not answered — *ring them* |

The **Needs action** filter shows only those, with a live count, and the
**Sort** control defaults to *Needs action first*: highest priority at the top,
and inside one priority the mail that has waited longest leads. Each card also
states how long it has been waiting and whether anybody has picked it up. All
of that is pure logic in `js/email-queue.js` and covered by
`tests/email-queue.test.mjs`; the payout path is covered by
`tests/desk-payout.test.mjs` (the desk credits its own mail, refuses a mail
somebody else holds, refuses an invited seller, and an administrator keeps the
full referral settlement).

`admin-email.html` is the older copy of this screen; it now links to the full
one instead of hiding the contact details and the ordering.

### A word on what this workflow stores

It collects account passwords, and it has sub-admins signing into those
accounts on their own phones. It also makes every member's registration details
(name, phone, registered address) readable by anyone on the desk, one seller at
a time, because the person who has to ring them needs a number. Each submission
carries a copy as well, and that copy disappears with the sale. Anyone appointed
to the desk should be treated as someone who can see a member's contact details
and the passwords of the mailboxes in the queue. The rules keep passwords readable only by the
seller, administrators and whoever is on the desk — but that is access
control, not protection. It is also now someone who can **move money**: a desk
account credits the seller of a mail it holds, in the amount it types. The
rules bound that tightly — the mail has to be one it holds, the wallet write
has to match the ledger row that names that sale, the seller cannot be an
invited member, and one sale pays once — but the figure is still a person's
judgement, so appoint accordingly. This concentrates a great deal of legal and security
exposure in one place, and it deserves advice before real accounts flow
through it.

## Local development

Serve the repository over HTTP (ES modules do not work reliably through
`file://`):

```sh
python3 -m http.server 8000
# or: npm run serve
```

Then open `http://localhost:8000`.

## Tests

Use Node 22 for tests. The static site itself still has no build step.

```sh
npm ci
npm test
```

The offline suite executes the real business modules behind a mocked Firebase
boundary and checks amounts, case-sensitive links, signup recovery, first-sale
and first-purchase milestones, concurrent payouts, overlapping recipients,
transaction read ordering, rollback, checkout attribution and page syntax.
It does **not** substitute for security-rule tests.

For the actual Firestore rules and the full checkout-to-reward flow, install
Java 21 and run:

```sh
npm run test:rules
```

This downloads/starts the official Firestore emulator and uses the disposable
`demo-mailmart` project, never production. It needs no Firebase credentials.
The emulator tests use authenticated contexts and the unmodified business
modules, replacing only their Firebase connection. `.github/workflows/test.yml`
is configured to run both suites with Node 22 and Java 21 on pull requests and
`main`.

**Local validation (2026-10-15):** 60 offline policy/transaction/source checks pass.
Mocked Chromium smoke covers desktop/mobile referral results, private admin
reviews, social requests/settlement, manual Gmail assignment/code delivery/
reveal, instalment checkout/delivery and monthly admin confirmation, in addition
to the earlier registration/affiliate flows. These use no production data and
are not a substitute for rules tests.

Java 21 was installed in the scratch environment, but `npm run test:rules`
cannot download the official `cloud-firestore-emulator-v1.19.8.jar` from
`storage.googleapis.com` because that host is blocked here. The expanded rules
suite has **not executed** and the rules have **not been compiler-verified in
this workspace**. Run the official emulator suite successfully in CI/an
unrestricted environment, verify source/index rules against a disposable
project, and configure rental-code TTL before production. The pull-request CI
workflow is configured to run these checks; no deployment or production-data
change has been performed.

## "Check your Firestore security rules…" — what that means

Most pages used to show one sentence for every failure:

> Could not load … Check your Firestore security rules and that you are signed in.
> Could not load … Check your Firestore security rules and that you are an administrator.

That sentence is now gone from the pages: each one reports the error code
Firebase actually returned plus what to do about it. The three things that
produce it, in the order they are worth checking:

1. **The rules were never deployed.** A Firestore database runs the default
   *deny-all* ruleset until `firestore.rules` is deployed, and then **every**
   read and write from a page is refused — signed in or not, admin or not. This
   is the usual cause when *most* pages fail at once. Fix it from the folder
   that contains `firebase.json`:

   ```sh
   npm i -g firebase-tools     # once
   firebase login              # once
   firebase deploy --only firestore:rules,firestore:indexes
   ```

   The same applies if the project was left in Firestore's "test mode": those
   rules allow everything for 30 days and then start refusing everything.

   Note that **pushing to `main` does not do this for you.** GitHub Pages
   publishes the HTML and JavaScript and ignores `firestore.rules` entirely, so
   the rules can sit correct-looking in git while the live database still
   refuses everything — see [Hosting](#hosting--and-the-trap-that-comes-with-it).

2. **A composite index is missing.** That arrives as `failed-precondition`, not
   `permission-denied`, and Firebase prints a one-click create-index link in the
   browser console. `firebase deploy --only firestore:indexes` creates the ones
   the pages need (see `firestore.indexes.json`).

3. **The account genuinely is not allowed.** `permission-denied` on an
   admin-only screen, while the ordinary pages work, means the rules are live
   and simply do not grant that account the privilege — check `ADMIN_EMAILS` in
   `js/admin.js` and `adminEmails()` in `firestore.rules`, or the `isAdmin` /
   `isSeller` / `isSubAdmin` fields on the user's document.

### "Firestore refused the request" for anything that checks a row first

Several writes need to know whether a related document exists yet, and they ask
inside a transaction:

| Page | Reads | Meaning |
| --- | --- | --- |
| `sell.html` | `transactions/listing_fee_{listing}` | has this listing been charged already? |
| `orders.html` | `transactions/{order}_month_{n}` | was this instalment request already raised? |
| `orders.html`, `sell.html` | `cancellationRequests/{order}` | has the buyer filed a cancellation? |
| `sell.html` | `promotionRequests/{request}` | is a promotion already pending? |
| `wallet.html` | `transactions/order_refund_{order}` | has this order been refunded? |

A `get` for a document that is **not there** carries `resource == null`, and a
read rule that says `resource.data.uid == uid()` then raises an error — which
the rules engine treats as a denial. Firestore therefore answered
`permission-denied` for "nothing exists at this id yet", and because the read is
part of a transaction, the entire write was abandoned: the page reported
"Firestore refused the request for this account" for a perfectly valid account.
The deployed ruleset now answers that case with `documentMissing()`, and
`setup-check.html` reports it as **Existence checks (a document that does not
exist yet)** — the one check that tells this failure apart from a ruleset that
was never deployed.

### Known limit: a settlement can exhaust the rules expression budget

Firestore allows roughly 1000 expressions per request, shared by every write in
a transaction. `settleOrderPayment()` updates the order, both wallets, the
payment row and the listing, and writes the payout plus referral rows; each of
those documents is checked by rules that resolve several `get()`/`getAfter()`
accesses, which the settlement can push past the limit. Firestore then answers
`permission-denied` with *"Unable to evaluate the expression as the maximum of
1000 expressions to evaluate has been reached"*. The transactions `create` rule
is written as one statement per ledger-row shape so evaluation stops at the
first match instead of resolving every branch, which keeps most writes well
inside the budget; the two settlement flows exercised by
`npm run test:rules` (*full checkout → … → reward release* and *four-week
plans*) still hit it, and that is what the `Rules tests` job reports. Treat a
`permission-denied` during **approve payment** on Marketplace Admin as this
limit rather than an account problem, and split that settlement into smaller
transactions if it shows up in production.

### "Sellers can't upload products"

Posting an item requires **both** `kyc/{uid}.status == 'approved'` and
`users/{uid}.isSeller == true`, plus a wallet balance covering the configured
listing fee, plus the current `firestore.rules` actually being deployed. If any
one of those is missing the upload fails:

* **Stale rules.** If the `Deploy Firestore rules and indexes` workflow is
  failing, the live database still enforces an older ruleset (or deny-all).
  The deploy needs `FIREBASE_SERVICE_ACCOUNT` to have the **Firebase Rules
  Admin** (or **Firebase Admin**) role; check the Actions run, fix the role if
  Firebase returned 403, re-run the workflow, or run `npm run deploy:rules`
  locally. `setup-check.html` confirms whether the rules are live.
* **Approved verification but no seller flag.** Applications approved directly
  in the Firebase console, or from before the paired `isSeller` write existed,
  can have `kyc.status == 'approved'` with no `isSeller` on `users/{uid}`.
  `sell.html` now detects this and explains it instead of showing a generic
  permission error. Under **Marketplace Admin → Verification → Restore seller
  access**, click *Check approved sellers* and then *Restore seller access*
  for each affected account.
* **A listing fee is set and the deployed rules cannot answer "does this row
  exist yet?"** `createListing()` charges the configured `settings/platform`
  `listingFee` in the same transaction that creates the listing, so it used to
  read `transactions/listing_fee_{listingId}` first to make sure no fee row was
  already there. That document cannot exist (the listing id is minted in the
  same call), and a read rule that inspects `resource.data` has nothing to
  inspect for a missing document — the rules engine treats the error as a
  denial, so the whole transaction returned `permission-denied`. The visible
  symptom was a **verified seller whose wallet was funded** still being told
  "Firestore refused the request for this account" while posting, with no
  listing created and no fee charged. Two changes fixed it:
  `createListing()` no longer pre-reads the ledger row (the rules already keep
  that collection append-only), and every `get`/`read` rule that looks at
  `resource.data` now answers a missing document through `documentMissing()` —
  the same statement `setup-check.html` probes under **Existence checks**.
  Post a test item for a seller with ₦0 balance and no fee configured, then
  again with a fee configured and a funded wallet, to confirm both paths.
* **Listing fee / photo format.** When a listing fee is set, the seller must
  fund their wallet first. Product photos must be JPEG/PNG (browsers generally
  cannot decode iPhone HEIC files); `js/image.js` gives a clear message and
  falls back to `<img>` decoding when `createImageBitmap` rejects.

`setup-check.html` answers the question directly. It now checks Authentication
as well as Firestore, and the auth checks run even while signed out:

* **Authentication reachable** — the project's public auth config answers with
  the web API key the app itself uses.
* **Domain authorised for Google sign-in** — the address the site is open on is
  compared with Firebase's authorised-domain list. A domain that is not on the
  list is exactly what makes "Continue with Google" fail with
  `auth/unauthorized-domain` (add it under **Authentication → Settings →
  Authorized domains**).
* **Email/Password sign-in enabled** — a deliberately impossible sign-in probe
  tells you whether the provider is enabled, without creating or changing
  anything. `ADMIN_ONLY_OPERATION` means it is still disabled in the console.

Once signed in it runs the same reads the pages run, one at a time, and prints
the verdict — rules live or not, which documents this account may read, and
which composite indexes exist. It is safe to run at any time and writes
nothing except a skipped check's note.

## "Unable to sign in" — what that means

Sign-in failures are translated by `friendlyAuthError()` in `js/account.js`,
including the two that used to hide behind a generic message:

* `auth/unauthorized-domain` — Google sign-in from an address not on Firebase's
  authorised-domain list. Add the domain in the console; email/password sign-in
  keeps working either way.
* `auth/admin-restricted-operation` / `auth/operation-not-allowed` — the
  provider is disabled in the console. Enable **Email/Password** (and **Google**)
  under Authentication → Sign-in method.

Registration also no longer dead-ends. It used to report "Unable to create your
account" when the *profile* write failed — even though the login had already
been created — and a retry then hit "email already in use" with no way forward.
Now `ensureUserProfile()` (also in `js/account.js`) creates the profile if it is
missing, is retried automatically by the dashboard and the wallet page, and the
Google button on the register page no longer rewrites an existing profile
(which the security rules rightly refused).

## Layout

| Path | Purpose |
| --- | --- |
| `js/firebase.js` | Firebase app, Auth and Firestore clients, error diagnostics |
| `js/admin.js` | Administrator list, access check, post-login redirect |
| `js/account.js` | Auth error translation, atomic profile/referral creation/repair |
| `referrals.html` | Invitation links, milestones, affiliate applications and sales links |
| `admin-referrals.html` | Verification/fraud review, lifetime rates/claims, affiliate/reward review |
| `js/referral-rewards.js` | Verified review, private audits, held and lifetime reward claims |
| `services.html` / `admin-services.html` | User requests and admin prices/manual fulfilment |
| `js/services.js` | Customer-only social purchases, Gmail rental reserve/finalize/refund |
| `js/installments.js` | Weekly/monthly kobo arithmetic, delivery gates and due-date schedule |
| `js/referrals.js` | Private attribution, applications and atomic reward settlement |
| `js/referral-policy.js` | Agreed naira amounts and commission calculations |
| `setup-check.html` | Reports Authentication config, rules/indexes/session |
| `js/image.js` | Image → base64 helper (receipts, listings, KYC) |
| `firestore.rules` | Server-side access control |
| `scripts/` | Optional Admin SDK helpers |
| `wallet.html` | User wallet: deposit, withdraw, full naira history |
| `admin-wallet.html` | Administrator settlement desk |
| `js/wallet.js` | Ledger, deposits, withdrawals, email sale payouts, settlement |
| `js/data/nigeria.js` | 37 states, 774 LGAs, 48 banks with NIP codes |
| `marketplace.html` | Responsive storefront discovery, search, offers and product details |
| `js/marketplace-page.js` | Storefront filtering, product gallery, wishlist, cart and checkout |
| `css/marketplace.css` | Marketplace theme and responsive storefront styles |
| `sell.html` | Seller verification, paid listings, promotions and sales dashboard |
| `orders.html` | Order tracking for buyers and sellers |
| `admin-marketplace.html` | Verification queue, listings, fees, settlement |
| `js/marketplace.js` | KYC, listings, orders, pricing |
| `css/app.css` | Shared component foundation |
| `css/light-theme.css` | Marketplace-inspired light palette across 20 non-storefront pages |
| `subadmin-desk.html` | The mail desk: claim, verify, ask the seller, approve and pay |
| `admin-team.html` | Promote sub-admins, see who handled what |
| `admin-users.html` | Every user's profile, registration details and transactions (read-only) |
| `js/user-directory.js` | User search/sort and ledger totals behind `admin-users.html` |
| `js/emaildesk.js` | Queue, atomic claim, presence, notifications |
| `js/notifications.js` | Bell, device alerts, live order feed, policy watcher |
| `js/notification-policy.js` | Event catalogue, admin policy merge, alert matching |
| `admin-notifications.html` | Administrator switches and wording for notifications |
| `js/admin-notifications-page.js` | Notification admin form and save/reset/test |
| `js/push.js` | Web Push opt-in and per-device subscriptions |
| `scripts/web-push-sender.mjs` | Push delivery and catch-up window |
| `scripts/notify-worker.mjs` | Scheduled sender: Firestore → policy → email and Web Push |
| `.github/workflows/notify-cron.yml` | Runs the sender on a schedule |
| `sw.js` | Notification click handling for Android/desktop |

## Security notes

The existing sales workflow collects third-party email passwords and OTP-like
follow-ups. This is extremely sensitive authentication data and it is stored in
the `sales` collection. Do not deploy that workflow without reviewing its
legality, consent model, encryption, retention/deletion rules, audit controls,
and Firestore rules. Prefer a provider-authorized OAuth transfer flow that never
exposes passwords or one-time codes.

Firestore documents are capped at 1 MiB. `js/image.js` exists so images are
downscaled before being stored as base64 — encoding a raw camera photo would
exceed that limit and the write would be rejected.
