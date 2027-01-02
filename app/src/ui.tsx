import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { listenForScans, SCAN_GAP } from './barcode';
import { uid } from './cart';
import { getKv, setKv } from './db';
import { t } from './i18n';
import { IconClose } from './icons';

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [href], [tabindex]:not([tabindex="-1"])';

let openModals = 0;

function setBackgroundInert(inert: boolean) {
  if (typeof document === 'undefined') return;
  for (const el of document.querySelectorAll<HTMLElement>('#app > .app, #app > main.login')) {
    el.inert = inert;
    if (inert) el.setAttribute('aria-hidden', 'true');
    else el.removeAttribute('aria-hidden');
  }
}

/** Keeps `--vvh`, `--vvo`, and `--kb` synced to `visualViewport` so modals and toasts stay clear of soft keyboards. */
export function startViewportVars(): () => void {
  if (typeof window === 'undefined') return () => {};
  const root = document.documentElement;
  const update = () => {
    const vv = window.visualViewport;
    if (!vv) {
      root.style.setProperty('--vvh', `${window.innerHeight}px`);
      root.style.setProperty('--vvo', '0px');
      root.style.setProperty('--kb', '0px');
      delete root.dataset.keyboard;
      return;
    }
    const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    root.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    root.style.setProperty('--vvo', `${Math.round(vv.offsetTop)}px`);
    root.style.setProperty('--kb', `${kb}px`);
    if (kb > 0) root.dataset.keyboard = 'open';
    else delete root.dataset.keyboard;
  };
  update();
  const vv = window.visualViewport;
  vv?.addEventListener('resize', update);
  vv?.addEventListener('scroll', update);
  window.addEventListener('resize', update);
  return () => {
    vv?.removeEventListener('resize', update);
    vv?.removeEventListener('scroll', update);
    window.removeEventListener('resize', update);
  };
}

export function Modal(props: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean; footer?: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  const onClose = useRef(props.onClose);
  onClose.current = props.onClose;
  useLayoutEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    if (openModals++ === 0) setBackgroundInert(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const modals = document.querySelectorAll('.modal');
      if (modals[modals.length - 1] !== ref.current) return;
      if (e.key === 'Escape') onClose.current();
      else if (e.key === 'Tab') {
        // Keep keyboard focus inside the top dialog instead of the till behind it.
        const items = [...ref.current!.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length);
        if (!items.length) return;
        const i = items.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i === items.length - 1 ? 0 : i + 1;
        e.preventDefault();
        items[next].focus();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
        target.scrollIntoView({ block: 'nearest' });
      }
    };
    const modalEl = ref.current;
    window.addEventListener('keydown', onKey);
    modalEl?.addEventListener('focusin', onFocusIn);
    (modalEl?.querySelector<HTMLElement>('[autofocus]') ?? modalEl)?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      modalEl?.removeEventListener('focusin', onFocusIn);
      if (--openModals <= 0) {
        openModals = 0;
        setBackgroundInert(false);
      }
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  // Only a press that starts on the backdrop closes it, not a text selection dragged out of the dialog.
  const downOnBackdrop = useRef(false);
  const content = (
    <div
      class="overlay"
      onMouseDown={(e) => (downOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => e.target === e.currentTarget && downOnBackdrop.current && props.onClose()}
    >
      <div class={`modal${props.wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={props.title} ref={ref} tabIndex={-1}>
        <header>
          <h2>{props.title}</h2>
          <button class="icon" aria-label={t('Close')} onClick={props.onClose}>
            <IconClose />
          </button>
        </header>
        <div class="modal-body">{props.children}</div>
        {props.footer && <footer>{props.footer}</footer>}
      </div>
    </div>
  );
  return typeof document !== 'undefined' && document.body ? createPortal(content, document.body) : content;
}

const KEYS = ['7', '8', '9', '4', '5', '6', '1', '2', '3', '00', '0', '⌫'];

/**
 * Cash-register style entry: digits fill from the right, so 1 2 5 0 reads 12.50. Works with a
 * physical keyboard too. A suggested amount is replaced by the first digit typed, not added to;
 * change `suggestion` whenever the parent suggests a new amount.
 */
export function Keypad(props: { cents: string; suggestion?: unknown; onChange: (cents: string) => void; onEnter: (cents: string) => void }) {
  const pad = useRef<HTMLDivElement>(null);
  // Keys can arrive faster than re-renders, so build on the last value typed, not the last rendered.
  const value = useRef(props.cents);
  const fresh = useRef(true);
  const seen = useRef(props.suggestion);
  if (seen.current !== props.suggestion) {
    seen.current = props.suggestion;
    fresh.current = true;
  }
  if (fresh.current) value.current = props.cents;
  const onChange = useRef(props.onChange);
  onChange.current = props.onChange;
  const onEnter = useRef(props.onEnter);
  onEnter.current = props.onEnter;

  const press = (k: string) => {
    const cents = fresh.current && k !== '⌫' ? '' : value.current;
    if (k !== '⌫' && cents.length >= 10) return;
    fresh.current = false;
    value.current = k === '⌫' ? cents.slice(0, -1) : (cents + k).replace(/^0+/, '');
    onChange.current(value.current);
  };

  // A barcode scanned while the keypad has the keyboard types digits into it; put the entry back.
  const beforeBurst = useRef({ value: value.current, fresh: true, at: 0 });
  useEffect(
    () =>
      listenForScans(() => {
        const b = beforeBurst.current;
        if (performance.now() - b.at > SCAN_GAP) return;
        value.current = b.value;
        fresh.current = b.fresh;
        onChange.current(b.value);
      }),
    [],
  );

  // The button last tapped, which leaves Enter to the keypad; one tabbed to takes Enter as its own press.
  const tapped = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const onPointer = (e: PointerEvent) => {
      tapped.current = e.target instanceof Element ? e.target.closest('button, a') : null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Tab') tapped.current = null;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const modals = document.querySelectorAll('.modal');
      if (modals.length && !modals[modals.length - 1].contains(pad.current)) return;
      const now = performance.now();
      if (now - beforeBurst.current.at > SCAN_GAP) beforeBurst.current = { value: value.current, fresh: fresh.current, at: now };
      else beforeBurst.current.at = now;
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('⌫');
      else if (e.key === 'Enter') {
        const button = e.target instanceof Element ? e.target.closest('button, a') : null;
        if (button && button !== tapped.current && !pad.current?.contains(button)) return;
        // Also stops Enter from re-clicking whichever keypad button has focus.
        e.preventDefault();
        // What was typed, which may not have rendered yet.
        onEnter.current(value.current);
      }
    };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  return (
    <div class="keypad" ref={pad}>
      {KEYS.map((k) => (
        <button key={k} type="button" onClick={() => press(k)} aria-label={k === '⌫' ? t('Backspace') : k}>
          {k}
        </button>
      ))}
    </div>
  );
}

export const centsToAmount = (cents: string, decimals: number) => Number(cents || '0') / 10 ** decimals;
export const amountToCents = (amount: number, decimals: number) => String(Math.round(amount * 10 ** decimals) || '');

export interface ConfirmOptions {
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** When true, shows only a single acknowledgement button (replaces window.alert). */
  alert?: boolean;
}

interface PendingConfirm {
  message: string;
  options: ConfirmOptions;
  resolve: (ok: boolean) => void;
}

const confirmQueue = signal<PendingConfirm[]>([]);

/** Shows an accessible in-app confirmation (or alert) dialog and resolves with the user's choice. */
export function confirmAction(message: string, options: ConfirmOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    confirmQueue.value = [...confirmQueue.value, { message, options, resolve }];
  });
}

/** Renders the active confirmation dialog queued via `confirmAction()`. */
export function ConfirmHost() {
  const current = confirmQueue.value[0];
  if (!current) return null;
  const { message, options, resolve } = current;
  const finish = (ok: boolean) => {
    confirmQueue.value = confirmQueue.value.slice(1);
    resolve(ok);
  };
  const title = options.title ?? (options.alert ? t('Notice') : t('Confirm'));
  const confirmLabel = options.confirmLabel ?? (options.alert ? t('OK') : t('Confirm'));
  const cancelLabel = options.cancelLabel ?? t('Cancel');
  return (
    <Modal
      title={title}
      onClose={() => finish(false)}
      footer={
        <>
          {!options.alert && (
            <button type="button" autofocus={!!options.danger} onClick={() => finish(false)}>
              {cancelLabel}
            </button>
          )}
          <button type="button" class={options.danger ? 'danger' : 'primary'} autofocus={!options.danger} onClick={() => finish(true)}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <p>{message}</p>
    </Modal>
  );
}

const REQUEST_IDS_KV = 'requestIds';
const REQUEST_ID_TTL_MS = 24 * 60 * 60 * 1000;
type UnansweredEntry = { body: string; id: string; at: number };
const unanswered = new Map<string, UnansweredEntry>();
let requestIdsLoaded = false;

function pruneUnanswered(now = Date.now()) {
  for (const [scope, entry] of unanswered) {
    if (now - entry.at > REQUEST_ID_TTL_MS) unanswered.delete(scope);
  }
}

function persistUnanswered() {
  if (typeof indexedDB === 'undefined') return;
  pruneUnanswered();
  void setKv(REQUEST_IDS_KV, Object.fromEntries(unanswered)).catch(() => {});
}

/** Loads persisted unanswered idempotency keys from IndexedDB so retries survive a page reload. */
export async function restoreRequestIds(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const saved = await getKv<Record<string, UnansweredEntry>>(REQUEST_IDS_KV);
    requestIdsLoaded = true;
    if (!saved || typeof saved !== 'object') return;
    const now = Date.now();
    for (const [scope, entry] of Object.entries(saved)) {
      if (!unanswered.has(scope) && entry && typeof entry.body === 'string' && typeof entry.id === 'string' && now - (entry.at ?? 0) <= REQUEST_ID_TTL_MS) {
        unanswered.set(scope, { body: entry.body, id: entry.id, at: entry.at });
      }
    }
  } catch {
    // Best-effort hydration; in-memory keys still work if storage is unavailable.
  }
}

/**
 * The same id for the same request sent again, so a retry after a lost answer isn't made twice, even from
 * the dialog opened again or after a page reload. Once it is answered, the same request made later is a new one.
 */
export function requestIds(scope: string) {
  if (!requestIdsLoaded) {
    requestIdsLoaded = true;
    void restoreRequestIds();
  }
  return {
    id(body: object) {
      const key = JSON.stringify(body);
      let last = unanswered.get(scope);
      if (last?.body !== key) {
        last = { body: key, id: uid(), at: Date.now() };
        unanswered.set(scope, last);
        persistUnanswered();
      }
      return last.id;
    },
    // Only the request that was answered, not a different one started while it was on its way.
    answered(id: string) {
      if (unanswered.get(scope)?.id !== id) return false;
      unanswered.delete(scope);
      persistUnanswered();
      return true;
    },
  };
}

/** Triggers a client-side file download and revokes the object URL once Safari/browsers start reading it. */
export function downloadFile(filename: string, parts: BlobPart[], type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(parts, { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Warns when the browser has not granted persistent storage and unsynced sales are at risk of eviction. */
export function StorageWarningBanner({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <div class="banner" role="alert">
      <strong>{t('Offline storage is not marked persistent in this browser.')}</strong>
      <span>{t('Add ShopTill to your Home Screen and keep this device synced so browser storage cleanup does not remove unsynced sales.')}</span>
    </div>
  );
}

export function Spinner() {
  return <span class="spinner" aria-label={t('Loading')} />;
}

/**
 * −/+ around whatever sits between them (an editable input, or a plain count).
 * A tap steps once; a press that stays down keeps stepping: one step for the
 * tap, then a step every 110ms, so quantity 12 is one press, not eleven.
 * The live value is read through a ref, so the repeats build on each other
 * rather than the one captured when the press began.
 */
export function Stepper(props: {
  value: number;
  onChange: (n: number) => void;
  max?: number;
  less: string;
  more: string;
  children: ComponentChildren;
}) {
  const live = useRef(props);
  live.current = props;
  const hold = useRef<{ timeout: number; interval: number } | null>(null);
  const repeated = useRef(false);

  const step = (dir: 1 | -1) => {
    const { value, onChange, max } = live.current;
    const next = Math.max(0, Math.min(max ?? Infinity, value + dir));
    if (next !== value) onChange(next);
  };
  const stop = () => {
    if (!hold.current) return;
    clearTimeout(hold.current.timeout);
    clearInterval(hold.current.interval);
    hold.current = null;
  };
  useEffect(() => stop, []);
  const start = (e: PointerEvent, dir: 1 | -1) => {
    if (e.button !== 0) return;
    stop();
    repeated.current = false;
    const timeout = window.setTimeout(() => {
      hold.current!.interval = window.setInterval(() => {
        repeated.current = true;
        step(dir);
      }, 110);
    }, 420);
    hold.current = { timeout, interval: 0 };
  };

  const key = (dir: 1 | -1, label: string) => (
    <button
      type="button"
      aria-label={label}
      onPointerDown={(e) => start(e, dir)}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onClick={() => {
        if (repeated.current) {
          repeated.current = false;
          return;
        }
        step(dir);
      }}
    >
      {dir < 0 ? '−' : '+'}
    </button>
  );

  return (
    <div class="stepper">
      {key(-1, props.less)}
      {props.children}
      {key(1, props.more)}
    </div>
  );
}
