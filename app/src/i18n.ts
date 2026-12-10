import { signal } from '@preact/signals';
import { boot } from './state';

const messages = signal<Record<string, string>>({});
const pluralRulesCache = new Map<string, Intl.PluralRules>();

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// Seed from initial server-injected config if present.
if (typeof window !== 'undefined' && window.SHOPTILL?.i18n && typeof window.SHOPTILL.i18n === 'object') {
  messages.value = window.SHOPTILL.i18n;
}

export function setMessages(map: Record<string, string> | undefined | null): void {
  messages.value = map && typeof map === 'object' ? map : {};
}

export function getLocale(): string {
  if (boot.value?.bcp47) return boot.value.bcp47;
  if (typeof window !== 'undefined' && window.SHOPTILL?.bcp47) return window.SHOPTILL.bcp47;
  return 'en-US';
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => (key in vars ? String(vars[key]) : match));
}

function getPluralRules(locale: string): Intl.PluralRules {
  let cached = pluralRulesCache.get(locale);
  if (!cached) {
    try {
      cached = new Intl.PluralRules(locale);
    } catch {
      cached = new Intl.PluralRules('en-US');
    }
    pluralRulesCache.set(locale, cached);
  }
  return cached;
}

/** Translates a UI key with optional `{var}` interpolation, falling back to the English key. */
export function t(key: string, vars?: Record<string, string | number>): string {
  const template = messages.value[key] ?? key;
  return interpolate(template, vars);
}

/** Plural-aware translation backed by `Intl.PluralRules(bcp47)`. */
export function tn(
  singularKey: string,
  pluralKey: string,
  count: number,
  vars?: Record<string, string | number>,
  forms?: Partial<Record<Intl.LDMLPluralRule, string>>,
): string {
  const rule = getPluralRules(getLocale()).select(count);
  const msgFormKey = `${pluralKey}.${rule}`;
  const template =
    forms?.[rule] ??
    messages.value[msgFormKey] ??
    (rule === 'one' ? (messages.value[singularKey] ?? singularKey) : (messages.value[pluralKey] ?? pluralKey));
  return interpolate(template, { count, ...vars });
}

/** Returns true when the string contains any CJK/Kana/Hangul character (allowing 1-char searches). */
export function hasCjk(str: string): boolean {
  return CJK_RE.test(str);
}

/** Normalizes text for locale-safe search (NFKC width folding, Turkish I/i folding, Latin diacritic removal). */
export function normalizeSearch(str: string, locale?: string): string {
  const loc = locale || getLocale();
  return str
    .normalize('NFKC')
    .toLocaleLowerCase(loc)
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .replace(/[đð]/g, 'd')
    .trim();
}
