/**
 * Kiosk mode: the till as an appliance rather than a web page.
 *
 * Full screen, a screen that never sleeps, no right-click or text dragging, a
 * cursor that disappears while idle in kiosk mode, and (optionally) signing out
 * after five minutes untouched so the counter is never left signed in.
 */
import { signal, effect } from '@preact/signals';
import { getKv, setKv } from './db';
import { checkingOut, online } from './state';
import { signOut } from './sync';

export const kiosk = signal(false);
export const idleSignout = signal(false);

export const IDLE_CURSOR_MS = 6000;
const IDLE_SIGNOUT_MS = 5 * 60 * 1000;

// -- wake lock: the screen stays on while the till is showing --

let wakeLock: WakeLockSentinel | null = null;

async function keepAwake(on: boolean) {
  try {
    if (on && typeof document !== 'undefined' && document.visibilityState === 'visible' && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    // Refused (battery saver, unsupported): the till works, the screen just sleeps.
  }
}

// -- idle timers --

let cursorTimer: ReturnType<typeof setTimeout> | undefined;
let signoutTimer: ReturnType<typeof setTimeout> | undefined;

export function revealCursor() {
  if (typeof document !== 'undefined') {
    document.documentElement.classList.remove('cursor-hidden', 'cursor-idle');
  }
}

export function hideCursor() {
  if (typeof document !== 'undefined' && kiosk.value) {
    document.documentElement.classList.add('cursor-hidden');
  }
}

const bootReady = () => typeof document !== 'undefined' && !!document.querySelector('.app');

export const armIdle = () => {
  revealCursor();
  clearTimeout(cursorTimer);
  clearTimeout(signoutTimer);
  if (kiosk.value) {
    cursorTimer = setTimeout(hideCursor, IDLE_CURSOR_MS);
  }
  if (idleSignout.value && bootReady() && !checkingOut.value && online.value) {
    signoutTimer = setTimeout(async () => {
      if (!idleSignout.value || !bootReady() || checkingOut.value || !online.value) return;
      await signOut();
    }, IDLE_SIGNOUT_MS);
  }
};

// -- fullscreen --

const inFullscreen = () => typeof document !== 'undefined' && !!document.fullscreenElement;

async function goFullscreen() {
  if (inFullscreen() || !kiosk.value || typeof document === 'undefined') return;
  try {
    await document.documentElement.requestFullscreen();
  } catch {
    // Needs a user gesture; the pointerdown listener below re-arms it.
  }
}

const isTyping = (e: Event) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
};

let listenersBound = false;
function bindDocumentListeners() {
  if (listenersBound || typeof document === 'undefined') return;
  listenersBound = true;
  document.addEventListener('visibilitychange', () => void keepAwake(kiosk.value));
  for (const ev of ['mousemove', 'pointermove', 'pointerdown', 'keydown'] as const) {
    document.addEventListener(ev, armIdle, { passive: true });
  }
  document.addEventListener('fullscreenchange', () => {
    // Leaving fullscreen (Esc, a stray F11) is the one gesture we can't catch as
    // it happens, so the next tap anywhere brings the kiosk back.
    if (kiosk.value && !inFullscreen()) document.addEventListener('pointerdown', goFullscreen, { once: true });
  });
  document.addEventListener('contextmenu', (e) => kiosk.value && !isTyping(e) && e.preventDefault());
  document.addEventListener('selectstart', (e) => kiosk.value && !isTyping(e) && e.preventDefault());
  document.addEventListener('dragstart', (e) => kiosk.value && e.preventDefault());
}

bindDocumentListeners();

// -- wiring --

export function startKiosk() {
  bindDocumentListeners();
  // Restore first: the persist effects below must not write the default over a
  // kiosk device's saved settings before IndexedDB has answered.
  void Promise.all([getKv<boolean>('kiosk'), getKv<boolean>('idleSignout')]).then(([k, i]) => {
    idleSignout.value = !!i;
    if (k) {
      kiosk.value = true;
      void keepAwake(true);
      if (typeof document !== 'undefined') document.addEventListener('pointerdown', goFullscreen, { once: true });
    }
    restored = true;
  });

  effect(() => {
    const on = kiosk.value;
    if (typeof document !== 'undefined') document.documentElement.classList.toggle('kiosk', on);
    if (!on) revealCursor();
    void keepAwake(on);
    if (on) void goFullscreen();
    if (!on && inFullscreen()) void document.exitFullscreen().catch(() => {});
    if (restored) void setKv('kiosk', on);
    armIdle();
  });
  effect(() => {
    if (restored) void setKv('idleSignout', idleSignout.value);
  });
  effect(() => {
    void idleSignout.value;
    void checkingOut.value;
    void online.value;
    armIdle();
  });
}

let restored = false;
