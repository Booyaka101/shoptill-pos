import { useState } from 'preact/hooks';
import { api, config } from '../api';
import { type ScannerLayout } from '../barcode';
import { clearAll } from '../db';
import { connectPrinter, disconnectPrinter, escposReceipt, kick, printer, printerError, printBytes } from '../escpos';
import { t, tn } from '../i18n';
import { idleSignout, kiosk } from '../kiosk';
import { ACCENTS, accent, accentCustom, autoPrint, density, haptics, printCodepage, printCutter, printDrawerPin, printEndpoint, printFeedLines, printRenderMode, printTransport, scannerLayout, solid, sounds, textSize, trueBlack } from '../prefs';
import { getTransport, listTransports, type CutterMode, type DrawerPin, type EscPosCodepage, type PrintRenderMode, type PrintTransportId } from '../print';
import { boot, lastSync, pendingCount, products, queue, register, syncing, theme } from '../state';
import { shopDateTime, shopDay } from '../time';
import { chooseRegister, exportQueueJson, loadQueue, pollStock, shopNow, signOut, storagePersisted, syncCatalogue } from '../sync';
import { confirmAction, downloadFile, Spinner, StorageWarningBanner } from '../ui';

const CODEPAGES: { id: EscPosCodepage; label: string }[] = [
  { id: 'cp437', label: 'CP437 (US / standard)' },
  { id: 'cp850', label: 'CP850 (Western Europe)' },
  { id: 'cp858', label: 'CP858 (Western Europe + Euro)' },
  { id: 'cp1252', label: 'Windows-1252 (Latin-1)' },
  { id: 'cp866', label: 'CP866 (Cyrillic)' },
  { id: 'cp1251', label: 'Windows-1251 (Cyrillic)' },
  { id: 'wpc1256', label: 'WPC1256 (Arabic)' },
];

export function Settings() {
  const [message, setMessage] = useState('');
  const [pin, setPin] = useState('');
  const [pinMsg, setPinMsg] = useState('');
  const [pinErr, setPinErr] = useState('');
  const [pinBusy, setPinBusy] = useState(false);
  const b = boot.value!;
  const transports = listTransports();
  const needsEndpoint = printTransport.value === 'epos' || printTransport.value === 'webprnt' || printTransport.value === 'bridge';

  const resync = async () => {
    setMessage('');
    try {
      await syncCatalogue(true);
      await pollStock();
      setMessage(t('Synced {n} products.', { n: products.value.size }));
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  const savePin = async (e: Event) => {
    e.preventDefault();
    const cleaned = pin.trim();
    if (!/^\d{4,6}$/.test(cleaned)) {
      setPinErr(t('Enter a 4 to 6 digit numeric PIN.'));
      setPinMsg('');
      return;
    }
    setPinBusy(true);
    setPinErr('');
    setPinMsg('');
    try {
      await api.setPin(cleaned);
      setPin('');
      setPinMsg(t('Cashier PIN updated.'));
    } catch (err) {
      setPinErr(err instanceof Error ? err.message : String(err));
    } finally {
      setPinBusy(false);
    }
  };

  // Read from the device, not this tab's copy: another tab may have queued sales since.
  const logout = async () => {
    const pending = (await loadQueue()).length;
    if (
      pending &&
      !(await confirmAction(
        tn(
          '{n} sale has not synced yet. They stay on this device and sync after the next sign-in. Sign out?',
          '{n} sales have not synced yet. They stay on this device and sync after the next sign-in. Sign out?',
          pending,
        ),
        {
          title: t('Unsynced sales'),
          confirmLabel: t('Sign out'),
        },
      ))
    ) {
      return;
    }
    await signOut();
  };

  const reset = async () => {
    const unsynced = () => confirmAction(t('Sync or discard the unsynced sales first.'), { title: t('Unsynced sales'), alert: true });
    if ((await loadQueue()).length) return void (await unsynced());
    if (!(await confirmAction(t('Remove all shop data from this device and sign out?'), { title: t('Remove shop data'), confirmLabel: t('Remove data'), danger: true }))) {
      return;
    }
    if (!(await clearAll())) return void (await unsynced());
    await signOut();
    location.reload();
  };

  return (
    <main class="settings">
      <section>
        <h2>{t('Till')}</h2>
        <label>
          {t('Register')}
          <select
            value={register.value?.id}
            onChange={(e) => {
              const r = b.registers.find((x) => x.id === e.currentTarget.value);
              if (r) chooseRegister(r);
            }}
          >
            {b.registers.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.outlet ? ` (${r.outlet})` : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Appearance')}
          <select value={theme.value} onChange={(e) => (theme.value = e.currentTarget.value as typeof theme.value)}>
            <option value="system">{t('Match device')}</option>
            <option value="light">{t('Light')}</option>
            <option value="dark">{t('Dark')}</option>
          </select>
        </label>
        <div class="field">
          {t('Accent colour')}
          <div class="swatches">
            {ACCENTS.map((a) => (
              <button
                key={a}
                type="button"
                class={`swatch${!accentCustom.value && accent.value === a ? ' active' : ''}`}
                data-swatch={a}
                aria-label={`${a[0].toUpperCase()}${a.slice(1)} accent`}
                aria-pressed={!accentCustom.value && accent.value === a}
                onClick={() => {
                  accentCustom.value = null;
                  accent.value = a;
                }}
              />
            ))}
            {/* The shop's own colour, whatever it is; it wins over the presets. */}
            <input
              type="color"
              class={`swatch colour${accentCustom.value ? ' active' : ''}`}
              aria-label={t('Custom colour')}
              title={t('Custom colour')}
              value={accentCustom.value ?? '#d94e2a'}
              onInput={(e) => (accentCustom.value = e.currentTarget.value)}
            />
          </div>
        </div>
        <label>
          {t('Product tiles')}
          <select value={density.value} onChange={(e) => (density.value = e.currentTarget.value as typeof density.value)}>
            <option value="comfortable">{t('Comfortable')}</option>
            <option value="compact">{t('Compact - more on screen')}</option>
          </select>
        </label>
        <label>
          {t('Text size')}
          <select value={textSize.value} onChange={(e) => (textSize.value = e.currentTarget.value as typeof textSize.value)}>
            <option value="standard">{t('Standard')}</option>
            <option value="large">{t('Large')}</option>
          </select>
        </label>
        <label>
          {t('Barcode scanner keyboard')}
          <select value={scannerLayout.value} onChange={(e) => (scannerLayout.value = e.currentTarget.value as ScannerLayout)}>
            <option value="auto">{t('Auto-detect')}</option>
            <option value="us_qwerty">US QWERTY</option>
            <option value="fr_azerty">FR AZERTY</option>
            <option value="de_qwertz">DE QWERTZ</option>
          </select>
        </label>
        <label class="check">
          <input type="checkbox" checked={trueBlack.value} onChange={(e) => (trueBlack.value = e.currentTarget.checked)} />
          {t('True black dark theme (OLED screens)')}
        </label>
        <label class="check">
          <input type="checkbox" checked={solid.value} onChange={(e) => (solid.value = e.currentTarget.checked)} />
          {t('Solid panels instead of glass (easier on older screens)')}
        </label>
        <label class="check">
          <input type="checkbox" checked={sounds.value} onChange={(e) => (sounds.value = e.currentTarget.checked)} />
          {t('Play a chime when a sale completes')}
        </label>
        <label class="check">
          <input type="checkbox" checked={haptics.value} onChange={(e) => (haptics.value = e.currentTarget.checked)} />
          {t('Buzz the phone when an item is added')}
        </label>
      </section>

      <section>
        <h2>{t('Kiosk')}</h2>
        <label class="check">
          <input type="checkbox" checked={kiosk.value} onChange={(e) => (kiosk.value = e.currentTarget.checked)} />
          {t('Kiosk mode (full screen, screen stays on, right-click and dragging off)')}
        </label>
        <label class="check">
          <input type="checkbox" checked={idleSignout.value} onChange={(e) => (idleSignout.value = e.currentTarget.checked)} />
          {t('Sign out after five minutes untouched')}
        </label>
        <p class="muted small">
          {t("For a till that boots into itself and nothing else, set the device up with Windows assigned access or Android screen pinning: see Kiosk setup in the plugin's docs folder. Esc leaves full screen; the next tap returns.")}
        </p>
      </section>

      <section>
        <h2>{t('Receipt printer')}</h2>
        <label>
          {t('Printer connection')}
          <select
            value={printTransport.value}
            onChange={(e) => {
              const next = e.currentTarget.value as PrintTransportId;
              if (next === printTransport.value) return;
              const prev = getTransport(printTransport.value);
              if (prev?.status().connected) void prev.disconnect();
              printTransport.value = next;
            }}
          >
            {transports.map((tr) => (
              <option key={tr.id} value={tr.id} disabled={!tr.isSupported()}>
                {tr.label}
                {!tr.isSupported() ? ` (${t('unsupported')})` : ''}
              </option>
            ))}
          </select>
        </label>
        {needsEndpoint && (
          <label>
            {t('Printer address / endpoint')}
            <input
              value={printEndpoint.value}
              onInput={(e) => (printEndpoint.value = e.currentTarget.value)}
              placeholder={printTransport.value === 'bridge' ? 'http://127.0.0.1:9191/print' : 'http://192.168.1.50'}
            />
          </label>
        )}
        {printer.connected.value ? (
          <p>
            {t('Connected to')} <strong>{printer.name.value}</strong>.{' '}
            {t("Receipts print straight to it, the drawer kicks on cash sales, and the browser's print dialog is only a fallback.")}
          </p>
        ) : 'usb' in navigator || printTransport.value !== 'webusb' ? (
          <p class="muted">{t('A thermal printer: receipts print with one tap and the cash drawer kicks on cash sales, no print dialog.')}</p>
        ) : (
          <p class="muted">{t("This browser cannot talk to USB printers (Chrome or Edge can). Receipts keep using the browser's print dialog.")}</p>
        )}
        {!printer.connected.value && printerError.value && (
          <div class="banner error" role="alert">
            <strong>{printerError.value.message}</strong>
            {printerError.value.code === 'driver_locked' && (
              <span>
                {t('Windows bound the default usbprint.sys spooler driver to this printer, which blocks browser WebUSB access. Use a local print bridge (such as QZ Tray) for Windows printing, or install the WinUSB driver if dedicating this printer to Chrome or Edge.')}
              </span>
            )}
          </div>
        )}
        <div class="row-actions">
          <button
            onClick={() => void connectPrinter(needsEndpoint ? { url: printEndpoint.value.trim() } : undefined)}
            disabled={printer.connected.value}
          >
            {printer.connected.value ? t('Connected') : t('Connect printer')}
          </button>
          {printer.connected.value && (
            <button onClick={() => void disconnectPrinter()}>{t('Disconnect')}</button>
          )}
          <button
            onClick={() =>
              void printBytes([
                ...escposReceipt(
                  {
                    client_id: 'test',
                    number: null,
                    date: Date.now(),
                    lines: [{ name: t('Printer test'), qty: 1, unit: 0, total: 0, discount: 0, sku: '', meta: '' }],
                    subtotal: 0,
                    discount: 0,
                    coupons: [],
                    taxes: [],
                    tax: 0,
                    total: 0,
                    prices_include_tax: false,
                    payments: [],
                    customer: '',
                    email: '',
                    note: '',
                    register: register.value?.name ?? '',
                    cashier: boot.value?.user.name ?? '',
                    refunded: 0,
                  },
                  { name: config.shopName, footer: t('If you can read this, the printer is set up.') },
                  {
                    codepage: printCodepage.value,
                    cutter: printCutter.value,
                    feedLines: printFeedLines.value,
                    renderMode: printRenderMode.value,
                  },
                ),
              ])
            }
            disabled={!printer.connected.value}
          >
            {t('Test print')}
          </button>
          <button onClick={() => void kick()} disabled={!printer.connected.value}>
            {t('Kick drawer')}
          </button>
        </div>
        <label>
          {t('Print mode')}
          <select value={printRenderMode.value} onChange={(e) => (printRenderMode.value = e.currentTarget.value as PrintRenderMode)}>
            <option value="text">{t('Text (ESC/POS codepage)')}</option>
            <option value="raster">{t('Raster image (Unicode / CJK / RTL)')}</option>
          </select>
        </label>
        <label>
          {t('Character codepage')}
          <select value={printCodepage.value} onChange={(e) => (printCodepage.value = e.currentTarget.value as EscPosCodepage)}>
            {CODEPAGES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Cash drawer pin')}
          <select value={printDrawerPin.value} onChange={(e) => (printDrawerPin.value = e.currentTarget.value as DrawerPin)}>
            <option value="pin2">{t('Pin 2 (standard)')}</option>
            <option value="pin5">{t('Pin 5')}</option>
            <option value="both">{t('Both pins')}</option>
            <option value="none">{t('Disabled')}</option>
          </select>
        </label>
        <label>
          {t('Paper cutter')}
          <select value={printCutter.value} onChange={(e) => (printCutter.value = e.currentTarget.value as CutterMode)}>
            <option value="partial">{t('Partial cut')}</option>
            <option value="full">{t('Full cut')}</option>
            <option value="none">{t('No cut')}</option>
          </select>
        </label>
        <label>
          {t('Feed lines after receipt')}
          <input
            type="number"
            min={0}
            max={12}
            value={printFeedLines.value}
            onInput={(e) => {
              const n = parseInt(e.currentTarget.value, 10);
              if (!Number.isNaN(n)) printFeedLines.value = Math.max(0, Math.min(12, n));
            }}
          />
        </label>
        <label class="check">
          <input type="checkbox" checked={autoPrint.value} onChange={(e) => (autoPrint.value = e.currentTarget.checked)} />
          {t('Auto-print receipt when sale completes')}
        </label>
      </section>

      <section>
        <h2>{t('Sync')}</h2>
        <p>
          {t('{n} products on this device. Last synced {when}.', { n: products.value.size, when: lastSync.value ? shopDateTime(lastSync.value) : t('never') })}
        </p>
        <p>{pendingCount.value ? tn('{n} sale waiting to sync.', '{n} sales waiting to sync.', pendingCount.value) : t('No sales waiting.')}</p>
        <StorageWarningBanner show={queue.value.length > 0 && storagePersisted.value === false} />
        <div class="row-actions">
          <button onClick={resync} disabled={syncing.value}>
            {syncing.value ? <Spinner /> : t('Re-sync products')}
          </button>
          {queue.value.length > 0 && (
            <button
              type="button"
              onClick={() => void exportQueueJson().then((json) => downloadFile(`shoptill-unsynced-queue-${shopDay(shopNow())}.json`, [json], 'application/json'))}
            >
              {t('Export unsynced queue (JSON)')}
            </button>
          )}
        </div>
        {message && <p class="muted">{message}</p>}
      </section>

      <section>
        <h2>{t('Account')}</h2>
        <p>
          {t('Signed in as {user} on {shop}.', { user: b.user.name, shop: b.store.store_name })}
        </p>
        <form class="search-bar" onSubmit={savePin}>
          <input
            type="password"
            inputMode="numeric"
            maxLength={6}
            value={pin}
            onInput={(e) => setPin(e.currentTarget.value)}
            placeholder={t('4-6 digit cashier PIN')}
            aria-label={t('Cashier PIN')}
          />
          <button type="submit" disabled={pinBusy || !pin.trim()}>
            {pinBusy ? <Spinner /> : t('Set cashier PIN')}
          </button>
        </form>
        {pinMsg && <p class="muted">{pinMsg}</p>}
        {pinErr && <p class="error" role="alert">{pinErr}</p>}
        <div class="row-actions">
          <button
            type="button"
            onClick={() => {
              const url = new URL(location.href);
              url.searchParams.set('display', 'customer');
              window.open(url.toString(), 'shoptill-customer-display', 'noopener');
            }}
          >
            {t('Open customer display')}
          </button>
          <button onClick={logout}>{t('Sign out')}</button>
          <button class="danger" onClick={reset}>
            {t('Remove shop data from this device')}
          </button>
        </div>
        <p class="muted small">ShopTill {config.version}</p>
      </section>
    </main>
  );
}
