=== ShopTill POS for WooCommerce ===
Contributors: booyaka101
Tags: point of sale, pos, woocommerce, retail, offline
Requires at least: 6.2
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 1.2.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

A point of sale for WooCommerce that sells straight from your shop's own catalogue, keeps stock in sync, and keeps selling when the internet does not.

== Description ==

ShopTill is a till for shops that already run on WooCommerce. Every sale is a normal WooCommerce order, so stock, taxes, coupons, reports, emails and refunds all go through the systems you already have. Nothing needs reconciling afterwards.

**The till itself**

* Product grid with categories, search by name, SKU or barcode, variation picker, stock badges, pinned items, a Recent chip of what this device last sold, and a count on each tile of what's already on the sale, all reachable from the keyboard too
* Barcode scanning with any keyboard-wedge scanner or the phone camera
* Split payments across cash, card, bank transfer and more
* Offline: the catalogue lives on the device and sales queue until the connection returns, applied exactly once
* Receipts on 80mm or 58mm thermal paper (direct to a USB printer, or through the browser's print dialog) or A4, and by email
* Refunds by item or amount (the whole order in one tap), with web orders paid off at the till and sales on account
* Collect or deliver later, with delivery charges taxed like the sale
* Tips on the charge screen as preset percentages
* End-of-day report per register: takings by method, tax, discounts, refunds, expected cash, cost of goods and profit (with WooCommerce native Cost of Goods Sold or a cost-of-goods plugin active)
* Drawer count at close, cash paid in and out
* Cashiers see the takings; managers see the margins
* A kiosk mode for a device that boots into the till and nothing else
* The till's look is the shop's own: light and dark, five accent presets or the shop's own colour, compact or comfortable tiles, solid panels for older screens, and a sale chime, per device
* Larger text for staff who read the till at arm's length, and a true-black dark theme for OLED screens
* Sale lines carry the product's photo, `/` on a keyboard goes to the search, and the sale panel drags wider with the products adjusting around it
* Works from anywhere on earth your shop is reachable: the owner in Hong Kong, the shop in Cape Town

**Under the hood**

* Every sale is a WooCommerce order (`created_via = shoptill`), on both order storage modes (HPOS and legacy)
* Prices, stock and costs editable from the till by staff who may edit products
* Costs read from and written to WooCommerce native Cost of Goods Sold (COGS), "Cost of Goods for WooCommerce" (WPFactory), or "WooCommerce Cost of Goods" (SkyVerge), frozen at sale time for late-syncing sales and partial refunds
* The API is scoped: a till's token works for the ShopTill API only, not the rest of WordPress
* Multi-transport receipt printing (WebUSB, WebSerial, WebBluetooth, Epson ePOS, Star WebPRNT, LocalBridge) with 1bpp GS v 0 raster rendering for CJK/RTL scripts, ESC/POS QR codes (`GS ( k`), and per-rate VAT/GST breakdown tables.
* Translatable end to end (including all PWA strings via WordPress `shoptill_pwa_messages`), full RTL CSS layout support, locale decimal parsing, 0- and 3-decimal currencies, and configurable scale barcodes.

**Source code and build**

The unminified Preact and TypeScript source for the bundled till application in `app/` is published at [https://github.com/Booyaka101/shoptill-pos](https://github.com/Booyaka101/shoptill-pos). To rebuild the bundle from source: `cd app && npm ci && npm run build`.

== Installation ==

1. Upload the `shoptill` folder to `/wp-content/plugins/` and activate. WooCommerce 8.0+ and WordPress 6.2+ are required.
2. Go to WooCommerce > Settings > ShopTill and set up registers, payment methods, the receipt, and the order status for POS sales.
3. Give counter staff the POS Cashier role. Administrators and shop managers can use the till already.
4. Open `/pos/` on the device and sign in with the WordPress username and password.

The site needs HTTPS for sign-in (application passwords are switched off without it), and pretty permalinks for the `/pos/` address.

== Frequently Asked Questions ==

= Does it process card payments? =

No, and on purpose. Card payments run on your existing standalone terminal, exactly as they do today. ShopTill records that the sale was paid by card and for how much, and the money path is unchanged. No PCI scope, no gateway fees, no lock-in.

= What happens when the internet goes down? =

The till keeps selling. The catalogue lives on the device in IndexedDB, sales queue locally, and each sale is applied exactly once when the connection returns. A retried sync can never double-charge.

= Does it work with my WooCommerce products? =

Yes, directly: simple products, variable products with variations, stock management, tax classes, coupons, GTIN barcodes, scale labels (EAN-13 starting 28 or 29). Products hidden from the till stay sellable online.

= Can I use it on more than one device? =

Yes. Each device signs in with the same shop account and gets its own API token. Two tills can close the same register at the same moment and both counts are kept.

= How do I print receipts? =

Connect a USB thermal printer under Settings in the till (Chrome or Edge), and receipts print with one tap, no dialog. Without one, the browser's print dialog works. The cash drawer kicks on cash sales when a printer is connected.

= How much does it cost? =

Nothing. This is the free core (including cost-of-goods tracking, ex-tax margin reporting, LAN printing, cashier PIN switching, and customer-facing display). A pro add-on with direct card terminal integrations, certified country-specific fiscalization adapters, multi-outlet management, and priority support is planned.

= Does it cover EU fiscalization laws (TSE, NF525, RT, RKSV)? =

No. ShopTill relies on WooCommerce's native tax engine and order records and is not a certified fiscal cash register under country-specific hardware or cryptographic signing mandates (such as German TSE/KassenSichV, French NF525, Italian RT, or Austrian RKSV).

== Changelog ==

= 1.2.0 =

* Refresh the till UI with the Booyaka v3 design system (Pure Paper light, Crisp Obsidian dark, Signal Terracotta accent) and Shell C sidebar navigation with inline SVG icons.
* Add a header light/dark theme toggle persisted to `localStorage["booyaka:theme"]` with pre-paint initialization and `?embed=1` chrome hiding.
* Add a keyboard shortcuts popover (`?`) and `Ctrl+Enter` / `Cmd+Enter` shortcut to charge the active sale when no modal is open.
* Replace legacy accent presets with `terracotta`, `forest`, `ochre`, `crimson`, and `graphite`, migrating saved legacy names automatically.
* Switch disabled primary CTAs to flat neutral surfaces, update PWA icons and manifest theme colors to `#0c0c0d` / `#d94e2a`, and align refunded order rows with other order items.

= 1.1.1 =

* Fix LAN and local bridge thermal printer connections from Settings (accept both `url` and `endpoint`, normalize origin-only URLs, fix bridge placeholder to `http://127.0.0.1:9191/print`, disconnect on transport switch, and persist endpoints so `resume()` reconnects after reload).
* Require `CAP_REFUND` on `/orders/{id}/exchange`, honor `refund_method` on downgrade exchanges, calculate replacement tax in the exchange dialog (using `customer_tax_exempt`), exclude `META_EXCHANGE_CREDIT` from unrecorded refunds, and count `META_TERMINAL_TIP` in daily tips.
* Include `terminal_tip` and `surcharge` in tender amounts while keeping split-payment remaining balances exact, attach `taxBreakdown` before auto-print, redact customer/fulfilment/fiscal blocks on ESC/POS gift receipts, await `reprintOrder` before printing, and preserve query params on Customer Display.
* Honor `blind` closes in `Shifts::close()` for cashiers without `manage_woocommerce`, enforce gapless `seq_no` continuity per register/doc type/year in `Fiscal::verify()`, and defer credit-note sequence allocation into `Fiscal::seal_refund()` so mid-request crashes do not leave sequence gaps.

= 1.1.0 =

* Add native WooCommerce Cost of Goods Sold (COGS) core support alongside WPFactory and SkyVerge cost plugins, with no third-party cost plugin required.
* Read and write product and variation costs via WooCommerce's native COGS APIs (handling variation inheritance, additive mode, explicit zero costs vs uncosted products, and preserving atomic stock edits).
* Convert accurately between ShopTill's per-unit costs and WooCommerce native per-line `_cogs_value` totals, keeping frozen historical costs intact across late offline syncs, catalog cost edits, partial refunds, and sealed fiscal orders.

= 1.0.1 =

* Rebuild till bundle with Vite 8.4.1 and patch dev dependency advisories (`css-what` via `node-html-parser` override, `semver` 6.3.2 for GHSA-rfgr-cjwv-66j6).
* Update `@types/node` and `@playwright/test` and bump CI GitHub Actions to v7.
* Align FAQ and screenshots section in `readme.txt` with WordPress.org guidelines.

= 1.0.0 =

* Global localization and formatting: unified WordPress-to-PWA translation delivery, full RTL CSS layout support, locale-aware decimal and lakh number parsing, 0- and 3-decimal currency scaling, 5-cent Swedish cash rounding, and locale-aware CSV and date formatting.
* Multi-transport hardware and printing: pluggable WebUSB, WebSerial, WebBluetooth, Epson ePOS, Star WebPRNT, and LocalBridge print transports, 1bpp raster ESC/POS receipts for CJK/Arabic/Hebrew/Thai scripts, native ESC/POS QR codes, configurable scale barcode rules, AZERTY/QWERTZ scanner recovery, and reliable iOS audio/cursor handling.
* 50k SKU scale and database architecture: replace global MySQL locking with DB-backed per-SKU/coupon lease locks and idempotency ledger, delta stock and tombstone sync endpoints, virtualized product grid, O(1) GTIN/SKU indexes, indexed customer lookup, quick product creation, and lightweight pack-queue counters.
* Retail counter and shift workflows: register shift open/float/overnight/cash-move/blind-close lifecycle, split-tender refunds with credit notes and card-to-cash caps, atomic exchanges, 4-6 digit cashier PIN switching preserving offline caches, labeled cross-tab parked carts, and a live second-screen customer display.
* Fiscal ledger, payment contracts, and ecosystem hardening: append-only SHA-256 hash-chained fiscal ledger with gapless sequence numbers, sealed-order tamper protection, tracked reprint copies, Payment_Adapter and ClientPaymentAdapter extension contracts, fail-closed webhook verification, per-rate VAT/GST receipt tables, WPML/Polylang filters, hidden bundle component filtering, and destination delivery tax routing.

= 0.11.0 =

* Prevent coupon previews from persisting ghost pending orders, preserve manual discounts across WooCommerce coupon recalculations, and apply stock counts as atomic adjustments.
* Harden live and offline price-change permissions, separate explicit offline payloads from clock-drift tolerance, flag unprivileged offline overrides for review, prevent backdating into closed register days, and protect login and customer endpoints.
* Track translated tips cleanly, isolate tax-exclusive cost-of-goods margin in staff reports, exclude trashed web orders from till refund totals, and refuse unsupported Multisite device tokens.
* Fix subtotal-tax rounding parity across all tax modes (including delivery charges and 0- and 3-decimal currencies), eliminate the LineEditor hook crash, replace native browser dialogs with an accessible modal confirm host, add multi-tab checkout locking, harden USB thermal receipts and keypad/scanner handling, and allow editing failed sync orders back in cart.
* Clear all WordPress Plugin Check checks with zero errors or warnings and run full WooCommerce legacy and HPOS integration and browser E2E suites in CI.

= 0.10.1 =

* Fix category lists from the API and device cache that could crash the till.
* Fix delayed logout, stale stock replies, and remembered usernames interfering with a new login.
* Keep tips in payment suggestions and show them on original, reprinted, and thermal receipts.
* Stop held quantity-button timers when their dialog closes.
* Reject malformed and overflowing monetary inputs, and update a vulnerable build dependency.

= 0.10.0 =

* Refunds: an All items button for the whole-order return, steppers that keep counting under a held press, and a plain note when a payout is capped by an earlier amount refund.
* Order times read the way a counter does: just now, minutes ago, the time today.
* The quantity steppers (line editor and refunds) share one part now, and the held press truly repeats: each step builds on the last.

= 0.9.0 =

* The keys reach the grid: down from the search walks the tiles, arrows move between them, Enter rings one up.
* A Recent chip holds what this device actually sells, freshest first, with no searching for the third coffee of the morning.
* Custom items come again as one-tap chips; the line editor previews its total while you type, and its steppers repeat under a held press.
* Clearing the sale or removing a line is one tap with a moment of Undo, instead of a confirm in the way.
* The accent colour can be the shop's own hex, not just a preset, and panels can be solid instead of glass for older screens.

= 0.8.0 =

* Cart lines carry the product's photo, so a long sale reads at a glance.
* Larger text for staff who read the till at arm's length, and a true-black dark theme for OLED screens.
* A short buzz on the phone when an item lands on the sale, and `/` on a keyboard goes to the search.

= 0.7.0 =

* The till's look, its way: five accent colours, compact or comfortable product tiles, and a sale chime, all per device, in Settings.
* Product tiles show how many are already on the sale, so a glance at the grid says what's rung up.

= 0.6.0 =

* Tips on the charge screen, as preset percentages or a typed amount.
* Thermal printing and the cash drawer straight over USB (ESC/POS over WebUSB).
* A kiosk mode for a device that boots into the till and nothing else.
* Translatable: 155 strings in the pot file.

= 0.5.0 =

* Cost of goods and profit in the staff report, read from the shop's cost plugin and frozen at sale time.
* Price changes and discounts restricted to staff who may edit products.
* A refund taken in wp-admin counts on its sale's register.

= 0.4.0 =

* First public release: catalogue, selling, payments, receipts, refunds, offline queue, reports with drawer counts, kiosk mode.

== Upgrade Notice ==

= 1.2.0 =
Refreshes the till with the Booyaka v3 design system, Shell C sidebar navigation, inline SVG icons, header light/dark theme toggle, keyboard shortcuts popover (`?` and `Ctrl+Enter`), and curated accent presets with automatic migration of legacy saved accents.

= 1.1.1 =
Fixes LAN/bridge thermal printing, exchange authorization and tax/report accounting, terminal tip split math, gift/reprint/auto-print receipts, Customer Display query params, blind shift closes, and gapless fiscal ledger verification.

= 1.1.0 =
Adds built-in support for WooCommerce native Cost of Goods Sold (COGS) for till cost editing, offline cost freezing, and staff profit reporting without requiring a third-party cost plugin.

= 1.0.0 =
Major global flagship release adding custom database tables for locks, idempotency, shifts, fiscal ledger chains, and delta sync, plus multi-transport raster printing, full i18n/RTL, exchanges, split refunds, PIN switching, and payment extension contracts.

= 0.11.0 =
Hardens security, offline sync, tax and currency parity, receipt printing, and WordPress Plugin Check compliance. Existing offline sales and queued orders stay on the device.

= 0.10.1 =
Fixes category crashes, login races, tip payments and receipts, and input validation. Existing offline sales stay on the device.

= 0.10.0 =
Refunds get an All-items button, repeating steppers, and honest notes about capped payouts; order times read like a counter reads them.

== Screenshots ==

1. Product grid with category filters, search, and active sale cart
2. Checkout screen with cash and card payment options, quick-cash buttons, and keypad
3. Till, kiosk mode, and offline sync settings
4. Mobile layout with product grid and compact cart bar
