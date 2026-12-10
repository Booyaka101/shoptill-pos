/**
 * The sale chime and feedback tones. Browsers (especially iOS Safari) block
 * WebAudio unless the AudioContext is unlocked synchronously inside a user
 * gesture before any async awaits run.
 */
import { sounds, haptics } from './prefs';

let ctx: AudioContext | null = null;
let unlocked = false;

function ensureContext(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor =
    typeof window !== 'undefined'
      ? window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : typeof AudioContext !== 'undefined'
        ? AudioContext
        : undefined;
  if (!Ctor) return null;
  ctx = new Ctor();
  return ctx;
}

/**
 * Synchronously creates/resumes AudioContext and plays a 1-sample silent buffer
 * inside the user's first pointer/key gesture to unlock WebAudio on iOS Safari.
 */
export function unlockAudio(): boolean {
  try {
    const c = ensureContext();
    if (!c) return false;
    if (c.state === 'suspended') void c.resume().catch(() => {});
    if (!unlocked) {
      const buf = c.createBuffer?.(1, 1, 22050);
      const src = c.createBufferSource?.();
      if (buf && src) {
        src.buffer = buf;
        src.connect(c.destination);
        src.start(0);
      }
      unlocked = true;
    }
    return true;
  } catch {
    return false;
  }
}

if (typeof document !== 'undefined') {
  const onFirstGesture = () => {
    if (unlockAudio() && ctx?.state === 'running') {
      document.removeEventListener('pointerdown', onFirstGesture, true);
      document.removeEventListener('keydown', onFirstGesture, true);
    }
  };
  document.addEventListener('pointerdown', onFirstGesture, { capture: true, passive: true });
  document.addEventListener('keydown', onFirstGesture, { capture: true, passive: true });
}

function note(freq: number, at: number, dur: number, type: OscillatorType = 'sine') {
  const c = ensureContext();
  if (!c) return;
  if (c.state === 'suspended') void c.resume().catch(() => {});
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  const t = c.currentTime + at;
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(0.16, t + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
  osc.connect(gain).connect(c.destination);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

type FeedbackNote = readonly [freq: number, at: number, dur: number, type?: OscillatorType];

function playFeedback(notes: readonly FeedbackNote[], vibratePattern: VibratePattern) {
  if (!sounds.value) return;
  try {
    for (const [freq, at, dur, type] of notes) note(freq, at, dur, type);
  } catch {
    // Ignore unsupported audio.
  }
  if (typeof navigator !== 'undefined') navigator.vibrate?.(vibratePattern);
}

export function saleChime() {
  playFeedback([[880, 0, 0.16], [1174.66, 0.1, 0.3]], 30);
}

export function errorBeep() {
  playFeedback([[220, 0, 0.18, 'triangle']], [40, 30, 40]);
}

/** A short tick of a buzz, when an item lands on the sale. Phones only, and only where supported. */
export function addedBuzz() {
  if (!haptics.value) return;
  if (typeof navigator !== 'undefined') navigator.vibrate?.(8);
}
