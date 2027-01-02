# Changelog

## 1.2.0 (2027-01-02)

- Refresh the till UI with the Booyaka v3 design system (Pure Paper light, Crisp Obsidian dark, Signal Terracotta accent) and Shell C's single 228px sidebar and page-head layout with inline 1.5px stroke SVG icons (`app/src/icons.tsx`), keeping a compact single nav bar on tablet and phone viewports (#26).
- Add a header light/dark theme toggle backed by `booyaka:theme` `localStorage` persistence (shared via `readStoredTheme()` in `app/src/state.ts`), pre-paint theme initialization in `app/index.html`, and `?embed=1` chrome hiding (#26).
- Add a keyboard shortcuts popover (`?`) and `Ctrl+Enter` / `Cmd+Enter` shortcut to charge the active sale when no modal is open (#26).
- Update accent presets to `terracotta`, `forest`, `ochre`, `crimson`, and `graphite`, migrating saved legacy accents (`cyan`, `violet`, `magenta`, `amber`, `blue`) in `app/src/prefs.ts` (#26).
- Use flat neutral styling (`opacity: 1`) on disabled primary CTAs, update PWA icon and manifest colors to `#0c0c0d` / `#d94e2a`, replace emoji/glyph action buttons with SVG icons, and align refunded order rows with other order items (#26).

## 1.1.1 (2027-01-01)

- Fix LAN and local bridge thermal printer connections across `settings.tsx`, `bridge.ts`, `epos.ts`, `webprnt.ts`, `prefs.ts`, and `main.tsx`: extract a shared `createHttpTransport` lifecycle, accept both `url` and `endpoint`, normalize origin-only `http(s)://` URLs, fix the bridge placeholder to `http://127.0.0.1:9191/print`, disconnect active transports on switch, persist/restore endpoints across reloads, and enforce loopback validation on LocalBridge `resume()` (#25).
- Enforce `CAP_REFUND` on `/orders/{id}/exchange` in both `Rest::register_routes()` and `Orders::exchange_order()`, honor `refund_method` on downgrade exchanges before defaulting to `cash`, calculate replacement tax in `ExchangeModal` using store tax rules and `customer_tax_exempt` (guarding deleted customers), fix `ExchangeResponse.refund` typing, exclude `META_EXCHANGE_CREDIT` from unrecorded refunds via shared `Reports::refund_paid_back()`, and count `Orders::META_TERMINAL_TIP` in daily tips (#25).
- Include `terminal_tip` and `surcharge` in `tender.amount` while keeping split-payment remaining balances exact across 0-, 2-, and 3-decimal currencies, attach `taxBreakdown` before auto-printing, redact customer, fulfilment, copy number, fiscal doc, hash, and QR bytes on ESC/POS gift receipts, await `api.reprintOrder()` before printing (with offline fallback), and preserve existing query parameters (such as `?shoptill_app=index`) when opening Customer Display (#25).
- Honor boolean `blind` in `Shifts::close()` by redacting `expected_cash` and `variance` to `null` (with `blind: true`) in responses for cashiers without `manage_woocommerce`, enforce gapless `seq_no` continuity starting at `1` per `sale:<register>:<year>` and `<doc_type>:<register>` key in `Fiscal::verify()`, and allocate `credit_note_<register>` sequences inside `Fiscal::seal_refund()` (plus sealing on idempotent refund retries in `Rest::change_order()`) so mid-request crashes do not burn or skip sequence numbers (#25).

## 1.1.0 (2026-12-30)

- Add native WooCommerce Cost of Goods Sold (COGS) core support (`CostOfGoodsSoldController::feature_is_enabled()` / `woocommerce_feature_cost_of_goods_sold_enabled`) alongside WPFactory and SkyVerge cost plugins (#22).
- Read and write simple, variable, and variation costs via WooCommerce's native COGS APIs (`get_cogs_value()`, `get_cogs_value_is_additive()`, `set_cogs_value()`), keeping uncosted products `null`, explicit `0` costs `0.0`, variation inheritance and additive costs accurate, and atomic stock updates intact.
- Convert cleanly between per-unit costs and WooCommerce's per-line `_cogs_value` order-item totals (`_shoptill_cogs_unit_cost` + `woocommerce_calculated_order_item_cogs_value`), keeping offline frozen costs, partial refunds after catalog cost changes, sealed fiscal saves, and staff daily profit reports in parity with WooCommerce order COGS totals.
- Keep WPFactory/SkyVerge precedence and dual-write synchronization when native COGS is enabled alongside a third-party cost plugin, and expand CI server integration tests on both legacy and HPOS stores.

## 1.0.1 (2026-12-27)

- Rebuilt till bundle with Vite 8.4.1 (#12).
- Patched dev dependency security advisories: `node-html-parser` override for `css-what` (#13) and `semver` 6.3.2 for GHSA-rfgr-cjwv-66j6 (#14).
- Updated `@types/node` (#20), `@playwright/test` (#18), and CI GitHub Actions to v7 (#2, #3, #4).
- Aligned WordPress.org `readme.txt` FAQ and screenshots (#15) and upgraded `README.md` to the Booyaka Instrument kit (#16).

## 1.0.0 (2026-12-10)

- Database architecture and 50k SKU scale: add seven custom tables (`wp_shoptill_locks`, `wp_shoptill_idempotency`, `wp_shoptill_sequences`, `wp_shoptill_fiscal_ledger`, `wp_shoptill_shifts`, `wp_shoptill_tombstones`, `wp_shoptill_stock_log`), replace global `shoptill_stock` locking with deterministic per-SKU/coupon lease locks, add cursor-resumable `per_page=500` catalog sync, `/stock?since=` and `/catalog/tombstones?since=` delta endpoints with ETag/304 support, indexed `wc_customer_lookup` search, virtualized Sell grid (`ResizeObserver`), `O(1)` GTIN/SKU indexes, decoupled live `stockById` overlay, quick product creation (`POST /products`), and `GET /orders/pack-counts`.
- Global i18n, RTL, and regional tax parity: deliver all PWA translations through `I18n::pwa_messages()` (`shoptill_pwa_messages`), emit `<html lang dir>` with CSS logical properties and `.keypad { direction: ltr }`, parse comma decimals, Indian lakh numbers, and Unicode digits reliably, fix `0`- and `3`-decimal currency scaling and Mod-10 scale barcodes, add 5-cent Swedish cash rounding, support shipping/fee tax classes and customer/per-sale tax exemptions (`is_vat_exempt`, `tax_exempt`), add destination delivery tax (`shoptill_destination_tax` / `shoptill_tax_location`), and exclude hidden bundle-component products.
- Multi-transport hardware and printing: add the `PrintTransport` registry (WebUSB, WebSerial, WebBluetooth, Epson ePOS HTTP, Star WebPRNT, LocalBridge) with normalized endpoints, Canvas 1bpp `GS v 0` raster receipts for non-Latin scripts, `ESC t` codepage selection, native `GS ( k` QR codes, Pin 2/5 drawer kick, cutter/feed/auto-print settings, AZERTY/QWERTZ `e.code` scanner recovery, IME composition guards, cursor hiding, and synchronous iOS `AudioContext` unlock.
- Counter workflows, shifts, refunds, and exchanges: add multi-cashier 4-6 digit PIN setup/switching (`/auth/pin`, `/auth/pin-switch`) with offline cache preservation, register shifts (`/shifts/*`) supporting opening floats, overnight windows, idempotent cash moves, and server blind close, split-tender partial refunds with `CN-` credit notes and cashier card-to-cash caps, atomic per-order-locked exchanges (`/orders/{id}/exchange`), persistent `CheckoutSession` recovery, labeled cross-tab parked carts, and a live `?display=customer` second screen.
- Security, fiscal ledger, and extension contracts: harden Authorization/CGI fallbacks (`X-ShopTill-Auth`, `GET /auth/probe`, `POST /auth/rotate`), enforce originating `cashier_id` permissions and `$0` custom-item/scale validation, add an append-only SHA-256 hash-chained fiscal ledger (`/fiscal/ledger`, `/fiscal/verify`) with gapless `INV-` sequences, sealed-order tamper protection (`shoptill_allow_sealed_edit`), tracked reprint copies (`POST /orders/{id}/reprint`), per-rate VAT/GST receipt breakdowns with SVG QR codes, and PHP/TS `Payment_Adapter` and `ClientPaymentAdapter` contracts with fail-closed webhook verification and terminal tip/surcharge handling.

## 0.11.0 (2026-12-10)

- Harden trust boundaries and idempotency in the REST backend: block live price overrides by unprivileged accounts, separate explicit offline payloads from clock-drift tolerance, flag unprivileged offline price or discount overrides for manager review, prevent backdating sales into closed register days, preserve pending orders that already saved `_shoptill_client_id`, and avoid persisting ghost pending orders during coupon previews.
- Strengthen authentication and customer controls: normalize email logins before sanitization, add per-account login rate limiting alongside IP throttling with the `shoptill_client_ip` filter, return uniform `401` responses for non-POS accounts, enforce `only_customer()` uniformly, return `409 shoptill_customer_exists` on duplicate customer creation, and gate cashier customer edits behind `shoptill_cashier_edit_customers`.
- Improve reporting and WooCommerce compatibility: track tips via `_shoptill_tip` metadata across translations, show tips separately in daily reports and CSVs, isolate tax-exclusive profit margins on costed items, exclude trashed orders from `web_refunds`, clear variation caches and transients on product updates, fix `Admin_Discount_Order` namespace matching, fix subdirectory plain-permalink redirects, and escape `window.SHOPTILL` JSON with `JSON_HEX_TAG | JSON_HEX_AMP`.
- Preserve POS manual line discounts when WooCommerce adds, removes, or recalculates coupons, apply stock counts as atomic adjustments through WooCommerce, and reject new or existing till tokens on unsupported Multisite installs.
- Improve financial math and currency parity: fix `round_at_subtotal` tax summing and delivery charge rounding, scale rounding checks and `0.005`/`0.001` tolerances for 0- and 3-decimal currencies (JPY, KWD), prevent negative `displayDiscount` when delivery is charged, and fix `quickCash()` suggestions.
- Harden the offline PWA, hardware, and counter UX: fix the conditional `useMemo` hook crash in `LineEditor`, portal `Modal` to `document.body`, guard `Keypad` input against stale mount echoes, replace native `confirm()`/`alert()` dialogs with `<ConfirmHost />`, add multi-tab checkout locking (`navigator.locks` + `BroadcastChannel`), persist `requestIds()` in IndexedDB, handle offline retry backoff and 4xx validation errors, guard `idleSignout` offline, improve USB thermal receipt formatting and printer disconnect checks, add blind close toggles, and support recovering failed orders into the cart.
- Meet WordPress Plugin Check requirements (0 errors, 0 warnings), refresh `shoptill.pot`, and expand CI to cover PHP 7.4/8.3/8.4, `WordPress/plugin-check-action@v1`, and WooCommerce legacy + HPOS Docker integration, parity, and Playwright E2E suites.

## 0.10.1 (2026-10-14)

- Normalize category lists from the API and cached bootstrap data to prevent the sell-screen crash.
- Prevent delayed logout and stale stock responses from affecting a newer login. Leave a username being entered alone when the remembered username arrives late.
- Include tips in payment suggestions after selecting a tip or removing a split payment. Show fee breakdowns on original, reprinted, and thermal receipts, but not gift receipts.
- Stop held quantity-button timers when their dialog closes.
- Reject malformed and overflowing prices, quantities, discounts, tips, payments, costs, and stock counts instead of treating them as zero or accepting infinity.
- Update source-map-js to 1.2.2 and add CI for unit tests, production builds, dependency auditing, and PHP syntax on 7.4 and 8.3.

## 0.10.0 (2026-10-12)

The refund round: the flow a shop leans on when something comes back.

- All items, one tap: the refund dialog offers the whole-order return as a single button — the common case, previously a row of plusses. The footer keeps saying what will be paid out as the picking changes.
- The refund's −/+ steppers repeat under a held press, like the line editor's — and both now share one part. This also fixes a quiet fault in 0.9.0's line-editor repeat: the held press captured its starting value, so it advanced once and stuck; the shared stepper builds each step on the last.
- When picked items are worth more than is left to pay out (an amount refund already took some of it), the dialog says so plainly instead of silently paying the smaller figure.
- Order times read the way a counter does: "just now", "4 min ago", the clock time for earlier today, then the full date — in the shop's clock, as the till's times always are.

## 0.9.0 (2026-10-11)

The counter-flow release: less reaching, less retyping, less second-guessing.

- The keys reach the grid. Down from the search walks onto the first tile; the arrows move between them a column at a time; Enter on a tile rings it up; Esc climbs back to the search. A fast burst ending in Enter is still a scanner's code, exactly as before — human-paced typing never trips it.
- A Recent chip, beside Pinned: whatever this device has actually sold, freshest first, kept on the device. A search still looks past it, and it is never the opening screen — Pinned and All stay in charge of that. Variations count as their parent.
- Custom items come again. The custom-item dialog remembers the last few this device rang up and offers them as one-tap chips (name · price), carrying their quantity and tax class. The shop that sells the same bespoke thing all day stops retyping it.
- The line editor answers while you type: a live line total follows the quantity, price and discount as they're entered (a mistyped number shows a dash rather than a guess). The quantity steppers repeat under a press that stays down — one step for a tap, then a step every 110ms — so quantity 12 is one press, not eleven.
- Undo instead of confirm. Clearing the sale or removing a line happens at once, with a six-second Undo in the toast that follows. Only an empty sale can be brought back, so a newer one is never overwritten; the toast itself stays click-through except for its Undo.
- The accent colour can be the shop's own hex, not just the five presets — a colour well in Settings, mixed darker for the light theme and lifted for the dark so any colour stays legible. Picking a preset hands control back.
- Solid panels instead of glass (Settings → Appearance, per device): for older screens and wall-mounted tablets where blur stutters. The token does the work; the overlay and tile badges lose their blur too.
- The open sale now also writes itself out with the page (pagehide), a best-effort companion to the 300ms debounce — closing the tab right after ringing a line up is less likely to lose it.

## 0.8.0 (2026-10-11)

The at-a-glance release: the sale itself becomes readable from a step away.

- Cart lines carry the product's photo (a rounded thumbnail beside the quantity), so a long sale scans at a glance and "did the right thing go on?" is answered by looking, not reading. Custom items keep the space they had; the seed shop's flat white now carries a photo so the dev till shows one.
- Larger text (Settings → Appearance, per device): the whole skin is rem-based, so one root size carries it — for staff who read the till at arm's length or through glasses.
- A true black dark theme (Settings → Appearance, per device), for OLED counters: pure blacks cost no light, so the screen sits quieter in a dim shop and the battery lasts a shift. The light theme is untouched.
- A short buzz on the phone when an item lands on the sale (its own toggle, next to the chime). On tills without a buzzer it costs nothing.
- `/` on a keyboard goes to the product search from anywhere outside a field or a dialog, for shops that live on a scanner and a keyboard.
- The sale panel is the shop's own width: drag the handle between the products and the sale (or arrow-key it) and the product grid gives it room a column at a time. The width is per device, and a double-click takes it back to the default.
- The grand total in the cart pops when it changes — a discount, a price override, a coupon — the way the item count on the phone's tab already does. Reduced-motion preferences keep turning it off.

## 0.7.0 (2026-10-11)

The customization release: the till's look becomes the shop's own.

- Accent colour (Settings → Appearance, per device): five presets — cyan (as it was), violet, magenta, amber and blue — recolour the nav, chips, keypad glow and fills. The glows and shadows are mixed from the accent itself rather than hard-coded cyan, so every choice looks meant. The money button stays green whatever the shop picks: on a till, green means one thing.
- Product tiles, comfortable or compact (Settings → Appearance, per device). Compact fits more of the catalogue on screen at once — smaller squares, tighter gaps — for big lists and small counters.
- A sale chime: two soft notes and a buzz on the phone when a sale completes, the sound a shop knows as money's in the drawer. Switched off under Settings → Appearance; a device that can't play it just gets the visual.
- The grid now says what's rung up: a tile shows ×N while the product is on the sale, top-left so the stock badges keep their corner, appearing with a pop so a tap or a scan visibly lands there too. A variable parent counts what its variations put on.
- Small polish: a search that finds nothing says what was searched for; the change on the sale-done screen pops as it appears.

## 0.6.0 (2026-10-07)

Tips, the wp.org readme, and the report that counts them.

- Tips on the charge screen (Settings, Ask for tips): preset percentages or a typed amount, added to the order as a WooCommerce fee item that is not taxed (a gratuity, not a sale). The tip rides the order total, the payment, the receipt and the day's takings, and the report keeps it apart from products like a delivery charge. With the setting off, nothing appears.
- readme.txt in the wordpress.org format: the description, FAQ (including the honest "does it process card payments?" answer), the changelog, and the upgrade notice.
- The report's per-product breakdown now subtracts tips as well as delivery charges, so the table adds up to the day's gross.

## 0.5.1 (2026-10-07)

The sellability release: licensing, translations, a demo.

- The plugin is GPL v2 or later, with the proper license header in the plugin file, a LICENSE in the plugin folder, and a selling guide (docs/SELLING.md) covering the free-core-plus-pro-addon model, the wp.org submission checklist and the positioning against FooSales and Square.
- languages/shoptill.pot: 155 translatable strings extracted, so the till can speak the shop's language. Drop a .po/.po compiled to .mo in languages/ and WordPress picks it up.
- docs/demo-sale.gif: a real sale rung up and charged on the dev shop, recorded end to end, for the listing page and the landing page.

## 0.5.0 (2026-10-07)

Thermal printing and the cash drawer, straight over USB. This is the release
where the till stops feeling like software with a printer attached and starts
feeling like a till.

- Settings → Receipt printer → Connect: a thermal printer on USB is driven directly (ESC/POS over WebUSB; Chrome or Edge). Receipts print with one tap and no dialog, in the same layout as the printed preview: shop heading, order and register, lines with quantities and amounts, taxes, total, payment and change, notes, the footer, the cut. A Test print and a Kick drawer button prove the wiring on the counter.
- The cash drawer kicks on cash sales when a printer is connected (ESC p pulse on pin 2). The drawer, the receipt and the charge become one gesture.
- Text is transliterated for the printer's 8-bit codepage (accents fold, unmappable characters print as a question mark rather than mojibake); the byte stream is unit-tested down to the cut command.
- Without a printer, nothing changes: the browser's print dialog carries on as before, and the same buttons fall back to it automatically.

## 0.4.1 (2026-10-07)

A usability pass over the flows a cashier repeats all day.

- The sign-in screen remembers the last username on the device, so starting a shift is a password and a tap.
- A line added to the sale announces itself: it slides in with a brief glow, and on a phone the item count on the collapsed tab pops, so a tap or a scan visibly landed even when the sheet is shut. Reduced-motion preferences turn both off.
- The cart's tool buttons on a phone meet the 44px touch target (they were 36px), a real difference with gloves or a hurry.

## 0.4.0 (2026-10-07)

The kiosk release: the till as an appliance rather than a web page.

- Kiosk mode (Settings, per device): full screen, the screen never sleeps (wake lock), right-click and text dragging off, the cursor hides itself while idle, and Esc's exit from full screen is undone by the next tap. Optional sign-out after five minutes untouched, so a counter is never left signed in.
- Real install icons (192, 512 and a maskable 512), so Windows and Android install the till as a proper app with a proper icon instead of a browser shortcut.
- Kiosk setup guide (docs/kiosk-setup.md): Windows assigned access for a device that boots into the till and nothing else, Android screen pinning and dedicated devices, and the deliberate exits.

## 0.3.0 (2026-10-07)

The cost-of-goods release, plus a till skin rebuilt for the counter.

- Costs read from and written to the shop's cost-of-goods plugin (WPFactory's, either generation, or SkyVerge's): costs on each item of a till sale, cost and profit in the staff report, none of it for a cashier. A staff till freezes the cost it had when the sale was made, so a sale that syncs days later is costed as the stock it actually sold. Freezing is the same privilege as seeing, so an account the cost plugin keeps out of its numbers has its claimed costs ignored.
- The report's per-product cost column is net of returns, like the day's totals, so the table adds up to them; returned units show beside the sold count, and the per-product profit column is gone in favour of the day's.
- Price overrides and discounts, on a line or the whole sale, are staff work unless Cashiers may change prices is switched on. A cashier's till hides the fields, the shop refuses a deliberate change from an account that may not make one, and a sale that synced after such a change is kept as charged and noted. A stale price is not an override: the customer paid what the shelf said.
- A refund taken in wp-admin now counts on the register its sale was rung up on; the parents are loaded together, so a busy day's report pays no per-refund query.
- Both themes rebuilt on one token set: dark as the counter look (deep base, cyan accent, green money button, glass cart and dialogs, square photo tiles with gradient scrims, keys that seat under a press), light as the day look. Reduced-motion preferences turn the movement off.

## 0.2.0 (2026-10-06)

- First complete release: catalogue, selling, payments, receipts, orders and refunds, pay later, collect and deliver, end-of-day reports with drawer counts, offline queue with idempotent sync, product editing from the till, cashier role, two seed modes and full test suites (server, parity, e2e, unit).
