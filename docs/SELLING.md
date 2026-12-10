# Selling ShopTill

## License: GPL v2 or later

The plugin code is GPL v2 or later, the WordPress-idiomatic license. This is
the license the WordPress.org plugin directory requires, and it is the license
every commercial WordPress plugin company (WooCommerce itself, Yoast, ACF)
ships under. GPL means anyone who receives a copy may study, modify and
redistribute it.

## How the paid version works under GPL

The model every WordPress business uses, and the one to copy:

1. **Free core on wordpress.org** (GPL): sells from the WooCommerce catalogue (up to 50k SKUs via O(1) barcode/SKU indices and delta stock sync), offline IndexedDB queue, multi-transport thermal printing (WebUSB, WebSerial, WebBluetooth, Epson ePOS-Print, Star WebPRNT, local bridge, raster and ESC/POS `GS ( k` QR), full i18n/RTL with global number/currency formats, fast multi-cashier PIN switching, register shifts with blind Z-close, split-tender refunds/exchanges with credit notes, customer-facing display, append-only SHA-256 fiscal ledger with gapless sequences, end-of-day reports, cost-of-goods and profit tracking, and kiosk mode. Complete and ready on its own, which is what earns installs and reviews.
2. **Pro add-on and regional compliance packs, sold from your own site** (also GPL, distributed to buyers): concrete `Payment_Adapter` and `ClientPaymentAdapter` integrations (Stripe Terminal, Square, Tyro, SumUp, Pix, Swish), certified country-specific fiscalization adapters (German TSE/KassenSichV, French NF525, Italian RT, Austrian RKSV) built on the `shoptill_fiscal_seal` and `shoptill_receipt_payload` hooks, multi-outlet management (`shoptill_tax_location`), and priority support. GPL lets buyers share copies; what they cannot share is signed compliance packages, updates, and support.
3. **Services**: setup and data migration for shops moving off Square or Lightspeed, priced per till.

## Before submitting to wordpress.org

- [ ] `readme.txt` in the wp.org format (the current README.md is the repo's;
      wp.org wants its own with a stable tag and FAQ)
- [ ] SVN checkout of the plugin directory, initial import of `trunk/`
- [ ] Icons and banners (128x128 icon, 256x256, 800x400 banner)
- [ ] The demo GIF on the listing page (docs/demo-sale.gif in this repo)
- [ ] A tag per release: `svn cp trunk tags/1.0.0` and set the stable tag

## Positioning (the pitch in one line each)

- **vs FooSales ($19+/month/device):** a WooCommerce-native till with
  offline-first sales, global i18n/RTL, append-only fiscal audit trails, cost-of-goods reporting, and zero ongoing subscription lock-in.
- **vs Square ($79/month/location Retail Plus + hardware):** your shop, your
  data, your hardware (LAN, Bluetooth, Serial, USB, or print bridge), and it keeps selling when the internet does not.
- **vs a cash register:** stock, tax, shifts, credit notes, and the end-of-day count are already done
  by the till, not counted by hand at midnight.

## The channels, in the order to work them

1. **wordpress.org**: the install count is the top of the funnel for every
   WordPress plugin business. Free core, pro add-on upsell.
2. **The shop's own site**: a landing page with the demo GIF and a Buy button
   (Stripe or Gumroad) for the pro version.
3. **r/smallbusiness, r/woocommerce, Facebook WooCommerce groups**: honest
   "I built this, here is a 40-second GIF" posts. The GIF does the selling.
4. **YouTube**: a 3-minute setup video ranks for "WooCommerce point of sale"
   and the competition's videos are years old.
