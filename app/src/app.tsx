import { Fragment, type JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { config } from './api';
import { t, tn } from './i18n';
import { BrandMark, IconKeyboard, IconMoon, IconOrders, IconReports, IconSell, IconSettings, IconSun, IconUser } from './icons';
import { boot, cart, failedCount, notify, online, openToPack, pendingCount, queue, register, screen, syncing, theme, toast, toPack, type Screen } from './state';
import { chooseRegister, pinSwitch, signedIn, signOut, updateReady } from './sync';
import { CustomerDisplay } from './screens/customer-display';
import { Login } from './screens/login';
import { Orders } from './screens/orders';
import { PrintRoot } from './screens/receipt';
import { Reports } from './screens/reports';
import { Sell } from './screens/sell';
import { Settings } from './screens/settings';
import { ConfirmHost, Modal, Spinner, startViewportVars } from './ui';

const NAV: [Screen, string, (props: JSX.SVGAttributes<SVGSVGElement>) => JSX.Element][] = [
  ['sell', 'Sell', IconSell],
  ['orders', 'Orders', IconOrders],
  ['reports', 'Reports', IconReports],
  ['settings', 'Settings', IconSettings],
];

const SCREEN_TITLES: Record<Screen, string> = {
  sell: 'Sell',
  orders: 'Orders',
  reports: 'Reports',
  settings: 'Settings',
};

function resolvedTheme(value: typeof theme.value): 'light' | 'dark' {
  if (value === 'dark' || value === 'light') return value;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
  return 'light';
}

function ShortcutsPopover({ onClose }: { onClose: () => void }) {
  return (
    <div class="shortcuts-popover" role="dialog" aria-label={t('Keyboard shortcuts')}>
      <h2>
        <span>{t('Keyboard shortcuts')}</span>
        <button type="button" class="link small" onClick={onClose} aria-label={t('Close')}>
          Esc
        </button>
      </h2>
      <div class="shortcut-row">
        <span>{t('Search products')}</span>
        <kbd>/</kbd>
      </div>
      <div class="shortcut-row">
        <span>{t('Charge active sale')}</span>
        <kbd>Ctrl+Enter</kbd>
      </div>
      <div class="shortcut-row">
        <span>{t('Move across product grid')}</span>
        <kbd>Arrows</kbd>
      </div>
      <div class="shortcut-row">
        <span>{t('Add tile or take amount')}</span>
        <kbd>Enter</kbd>
      </div>
      <div class="shortcut-row">
        <span>{t('Close dialog or return')}</span>
        <kbd>Esc</kbd>
      </div>
      <div class="shortcut-row">
        <span>{t('Toggle shortcuts')}</span>
        <kbd>?</kbd>
      </div>
    </div>
  );
}

function RegisterPicker() {
  return (
    <main class="login" dir={boot.value?.rtl ? 'rtl' : 'ltr'}>
      <div class="form">
        <div class="login-brand">
          <BrandMark size={18} />
          <span class="brand-name">ShopTill</span>
          <span class="brand-ver">{config.version}</span>
        </div>
        <h1>{t('Which register is this?')}</h1>
        {boot.value!.registers.map((r) => (
          <button key={r.id} class="row-button big" onClick={() => chooseRegister(r)}>
            <strong>{r.name}</strong>
            {r.outlet && <span class="muted">{r.outlet}</span>}
          </button>
        ))}
        <button type="button" class="link" onClick={() => void signOut()}>
          {t('Sign out')}
        </button>
      </div>
    </main>
  );
}

const LATE = 30 * 60_000;

function SyncStatus() {
  // Ticks, so a sale stuck on the device gets noticed even when nothing else changes.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const pending = pendingCount.value;
  const failed = failedCount.value;
  const waited = pending ? now - Math.min(...queue.value.filter((q) => q.status === 'pending').map((q) => q.created_at)) : 0;
  const late = waited > LATE;
  const minutes = Math.round(waited / 60_000);
  const age = minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
  let text = online.value ? t('Online') : t('Offline');
  if (failed) text = t('{count} failed', { count: failed });
  else if (late) text = t('{count} to sync, oldest {age}', { count: pending, age });
  else if (pending) text = t('{count} to sync', { count: pending });
  let title = online.value ? t('Connected to the shop') : t('Sales are saved on this device and sync when the connection is back');
  if (late) title = t("A sale has been waiting {age} to reach the shop. Until it does, it isn't in the shop's stock or reports.", { age });
  return (
    <button
      class={`status-pill ${failed ? 'bad' : late || !online.value ? 'off' : 'ok'}`}
      onClick={() => {
        screen.value = 'orders';
        if (failed || pending) window.dispatchEvent(new CustomEvent('shoptill-open-queue'));
      }}
      title={title}
    >
      {syncing.value ? <Spinner /> : <span class="dot" />} <span class="status-text">{text}</span>
    </button>
  );
}

const PIN_KEYS = ['7', '8', '9', '4', '5', '6', '1', '2', '3', 'C', '0', '⌫'];

function PinLockModal({ onClose }: { onClose: () => void }) {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submitPin = async (code: string) => {
    if (busy || code.length < 4) return;
    setBusy(true);
    setError('');
    try {
      const nextUser = await pinSwitch(code);
      notify(t('Signed in as {name}.', { name: nextUser.name }));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  const pressKey = (k: string) => {
    if (busy) return;
    if (k === 'C') setPin('');
    else if (k === '⌫') setPin((p) => p.slice(0, -1));
    else if (pin.length < 6) setPin((p) => p + k);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (/^\d$/.test(e.key)) pressKey(e.key);
      else if (e.key === 'Backspace') pressKey('⌫');
      else if (e.key === 'Enter' && pin.length >= 4) {
        e.preventDefault();
        void submitPin(pin);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pin, busy]);

  return (
    <Modal title={t('Switch cashier')} onClose={onClose}>
      <p class="muted small">
        {t('Enter a 4 to 6 digit cashier PIN. Open products and customers stay ready on this device.')}
      </p>
      <div class="pin-dots" aria-label={t('{count} digits entered', { count: pin.length })}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <span key={i} class={`pin-dot${i < pin.length ? ' filled' : ''}`} />
        ))}
      </div>
      <div class="keypad">
        {PIN_KEYS.map((k) => (
          <button key={k} type="button" onClick={() => pressKey(k)} aria-label={k === '⌫' ? t('Backspace') : k === 'C' ? t('Clear') : k}>
            {k}
          </button>
        ))}
      </div>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <button type="button" class="primary big" disabled={busy || pin.length < 4} onClick={() => void submitPin(pin)}>
        {busy ? <Spinner /> : t('Unlock')}
      </button>
    </Modal>
  );
}

export function App() {
  const [pinModal, setPinModal] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const isCustomerDisplay = typeof location !== 'undefined' && new URLSearchParams(location.search).get('display') === 'customer';
  const dir = boot.value?.rtl ? 'rtl' : 'ltr';
  const currentTheme = resolvedTheme(theme.value);

  useEffect(() => startViewportVars(), []);
  useEffect(() => {
    document.documentElement.dir = dir;
    if (boot.value?.bcp47) document.documentElement.lang = boot.value.bcp47;
  }, [dir, boot.value?.bcp47]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && shortcutsOpen) {
        e.preventDefault();
        setShortcutsOpen(false);
        return;
      }
      const el = document.activeElement;
      const inField =
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && el.isContentEditable);
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !inField) {
        e.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && screen.value === 'sell' && !document.querySelector('.modal')) {
        const chargeBtn = document.querySelector<HTMLButtonElement>('#cart button.charge');
        if (chargeBtn && !chargeBtn.disabled) {
          e.preventDefault();
          chargeBtn.click();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shortcutsOpen]);

  const toggleTheme = () => {
    theme.value = resolvedTheme(theme.value) === 'dark' ? 'light' : 'dark';
  };

  if (isCustomerDisplay) return <CustomerDisplay />;

  if (signedIn.value === null) {
    return (
      <>
        <main class="login" dir={dir}><Spinner /></main>
        <ConfirmHost />
      </>
    );
  }
  if (!signedIn.value) {
    return (
      <>
        <Login />
        <ConfirmHost />
      </>
    );
  }
  if (!register.value) {
    return (
      <>
        <RegisterPicker />
        <ConfirmHost />
      </>
    );
  }
  const waiting = toPack.value.web + toPack.value.later;

  return (
    <>
      <div class="app app-shell" dir={dir}>
        <aside class="sidebar" aria-label={t('Primary navigation')} data-hide-embed>
          <div class="sidebar-brand">
            <BrandMark />
            <span class="brand-name">{boot.value?.store.store_name || config.shopName}</span>
            <span class="brand-ver">{config.version}</span>
          </div>

          <div class="sidebar-group">
            <h2 class="sidebar-group-title">{t('Operations')}</h2>
            <nav class="sidebar-nav">
              {NAV.map(([key, label, Icon]) => (
                <Fragment key={key}>
                  <div class="sidebar-row">
                    <button
                      type="button"
                      class={`sidebar-item${screen.value === key ? ' active' : ''}`}
                      onClick={() => (screen.value = key)}
                    >
                      <span class="nav-left">
                        <Icon />
                        <span>{t(label)}</span>
                      </span>
                    </button>
                    {key === 'orders' && waiting > 0 && (
                      <button
                        type="button"
                        class="badge pack-badge"
                        aria-label={tn('{count} order to pack', '{count} orders to pack', waiting)}
                        onClick={() => {
                          screen.value = 'orders';
                          openToPack.value = toPack.value.web ? 'web' : 'later';
                        }}
                      >
                        {waiting}
                      </button>
                    )}
                  </div>
                </Fragment>
              ))}
            </nav>
          </div>

          <div class="sidebar-bottom">
            <div class="sidebar-meta">
              <span class="sidebar-meta-k">{t('Register')}</span>
              <span class="sidebar-meta-v">{register.value.name}</span>
            </div>
            <div class="sidebar-credit">Christo Bosch / Booyaka101</div>
          </div>
        </aside>

        <div class="ops-main">
          <header class="topbar page-head" data-hide-embed>
            <div class="page-head-left">
              <h1 class="page-title">{t(SCREEN_TITLES[screen.value])}</h1>
              <span class="register-name page-sub">{register.value.name}</span>
            </div>
            <div class="page-head-right">
              {online.value && (
                <button type="button" class="status-pill user-pill" onClick={() => setPinModal(true)} title={t('Switch cashier (PIN)')}>
                  <IconUser />
                  <span>{boot.value?.user.name ?? t('Switch cashier')}</span>
                </button>
              )}
              {updateReady.value && (
                <button
                  type="button"
                  class="status-pill"
                  disabled={cart.value.lines.length > 0}
                  onClick={() => location.reload()}
                  title={cart.value.lines.length ? t('Finish or park this sale first') : t('A newer version of ShopTill is installed on the shop')}
                >
                  {t('Update')}
                </button>
              )}
              <SyncStatus />
              <button
                type="button"
                class={`icon-btn${shortcutsOpen ? ' is-active' : ''}`}
                aria-label={t('Keyboard shortcuts')}
                aria-expanded={shortcutsOpen}
                title={t('Keyboard shortcuts (?)')}
                onClick={() => setShortcutsOpen((open) => !open)}
              >
                <IconKeyboard />
              </button>
              <button
                type="button"
                class="icon-btn"
                aria-label={currentTheme === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
                title={currentTheme === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
                onClick={toggleTheme}
              >
                {currentTheme === 'dark' ? <IconSun /> : <IconMoon />}
              </button>
            </div>
          </header>

          <div class="workspace-body">
            {screen.value === 'sell' && <Sell />}
            {screen.value === 'orders' && <Orders />}
            {screen.value === 'reports' && <Reports />}
            {screen.value === 'settings' && <Settings />}
          </div>
        </div>
      </div>
      {shortcutsOpen && <ShortcutsPopover onClose={() => setShortcutsOpen(false)} />}
      {pinModal && <PinLockModal onClose={() => setPinModal(false)} />}
      {/* Mounted before anything is said in them, or screen readers may not announce it. */}
      <div role="status">
        {toast.value?.kind === 'info' && (
          <div class={`toast info${toast.value.undo ? ' can-touch' : ''}`}>
            {toast.value.text}
            {toast.value.undo && (
              <button
                class="undo"
                onClick={() => {
                  const undo = toast.value!.undo!;
                  toast.value = null;
                  undo();
                }}
              >
                {t('Undo')}
              </button>
            )}
          </div>
        )}
      </div>
      <div role="alert">{toast.value?.kind === 'error' && <div class="toast error">{toast.value.text}</div>}</div>
      <PrintRoot />
      <ConfirmHost />
    </>
  );
}
