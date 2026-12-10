import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLocale, hasCjk, normalizeSearch, setMessages, t, tn } from '../../src/i18n';
import { boot } from '../../src/state';

const origBoot = boot.value;

afterEach(() => {
  setMessages({});
  boot.value = origBoot;
  vi.unstubAllGlobals();
});

describe('getLocale & t', () => {
  it('resolves locale from boot signal then window fallback then en-US', () => {
    boot.value = null;
    expect(getLocale()).toBe('en-US');

    vi.stubGlobal('window', { SHOPTILL: { bcp47: 'sv-SE' } });
    expect(getLocale()).toBe('sv-SE');

    boot.value = { bcp47: 'ja-JP' } as NonNullable<typeof boot.value>;
    expect(getLocale()).toBe('ja-JP');
  });

  it('falls back to key when missing and interpolates named variables', () => {
    setMessages({
      'Hello, {name}!': 'Hej, {name}!',
      'Stock: {count} of {total}': 'Lager: {count} av {total}',
    });
    expect(t('Missing translation key')).toBe('Missing translation key');
    expect(t('Hello, {name}!', { name: 'Astrid' })).toBe('Hej, Astrid!');
    expect(t('Stock: {count} of {total}', { count: 3, total: 10 })).toBe('Lager: 3 av 10');
    expect(t('Unmatched {placeholder}')).toBe('Unmatched {placeholder}');
  });
});

describe('tn plural rules via Intl.PluralRules', () => {
  it('handles English one vs other', () => {
    boot.value = { bcp47: 'en-US' } as NonNullable<typeof boot.value>;
    expect(tn('{n} item', '{n} items', 0, { n: 0 })).toBe('0 items');
    expect(tn('{n} item', '{n} items', 1, { n: 1 })).toBe('1 item');
    expect(tn('{n} item', '{n} items', 2, { n: 2 })).toBe('2 items');
  });

  it('handles Arabic 6 plural categories (zero, one, two, few, many, other)', () => {
    boot.value = { bcp47: 'ar' } as NonNullable<typeof boot.value>;
    setMessages({
      'item': 'عنصر واحد',
      'items': '{n} عنصر',
      'items.zero': 'لا عناصر',
      'items.two': 'عنصران',
      'items.few': '{n} عناصر',
      'items.many': '{n} عنصرا',
    });
    expect(tn('item', 'items', 0, { n: 0 })).toBe('لا عناصر');
    expect(tn('item', 'items', 1, { n: 1 })).toBe('عنصر واحد');
    expect(tn('item', 'items', 2, { n: 2 })).toBe('عنصران');
    expect(tn('item', 'items', 3, { n: 3 })).toBe('3 عناصر');
    expect(tn('item', 'items', 11, { n: 11 })).toBe('11 عنصرا');
    expect(tn('item', 'items', 100, { n: 100 })).toBe('100 عنصر');
  });

  it('handles Polish plural categories (one, few, many, other) and inline forms override', () => {
    boot.value = { bcp47: 'pl' } as NonNullable<typeof boot.value>;
    const forms = {
      one: '{n} produkt',
      few: '{n} produkty',
      many: '{n} produktów',
      other: '{n} produktu',
    };
    expect(tn('one', 'many', 1, { n: 1 }, forms)).toBe('1 produkt');
    expect(tn('one', 'many', 2, { n: 2 }, forms)).toBe('2 produkty');
    expect(tn('one', 'many', 5, { n: 5 }, forms)).toBe('5 produktów');
    expect(tn('one', 'many', 1.5, { n: 1.5 }, forms)).toBe('1.5 produktu');
  });
});

describe('normalizeSearch & hasCjk', () => {
  it('applies NFKC width folding, diacritic stripping, and d-stroke mapping', () => {
    expect(normalizeSearch('  ＡＢＣ ﬁle  ')).toBe('abc file');
    expect(normalizeSearch('Café Crème Naïve')).toBe('cafe creme naive');
    expect(normalizeSearch('Đà Nẵng Ð')).toBe('da nang d');
  });

  it('respects Turkish İ / I casing rules when locale is tr-TR', () => {
    expect(normalizeSearch('İSTANBUL', 'tr-TR')).toBe('istanbul');
    // Turkish capital I without dot lowercases to dotless ı (\u0131), distinct from dotted i.
    expect(normalizeSearch('ISPARTA', 'tr-TR')).toBe('\u0131sparta');
    expect(normalizeSearch('ISPARTA', 'en-US')).toBe('isparta');
  });

  it('triggers CJK detection on a single Han, Hiragana, Katakana, or Hangul character', () => {
    expect(hasCjk('茶')).toBe(true);
    expect(hasCjk('あ')).toBe(true);
    expect(hasCjk('カ')).toBe(true);
    expect(hasCjk('한')).toBe(true);
    expect(hasCjk('Tea')).toBe(false);
    expect(hasCjk('')).toBe(false);
    expect(hasCjk('SKU-123')).toBe(false);
  });
});
