import type { Bootstrap } from './api';

const asRecord = <T>(v: unknown): Record<string, T> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {};

/** PHP arrays with gaps in their keys arrive as objects, including in older cached bootstraps. */
export function normalizeBootstrap(raw: Bootstrap): Bootstrap {
  const value: unknown = raw.categories;
  const categories = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [];
  const next: Bootstrap = {
    ...raw,
    categories: categories.filter((c): c is Bootstrap['categories'][number] =>
      !!c && typeof c === 'object' && Number.isInteger(c.id) && typeof c.name === 'string' && Number.isInteger(c.parent),
    ),
  };
  if (raw.countries !== undefined) next.countries = asRecord<string>(raw.countries);
  if (raw.states !== undefined) {
    const rawStates = asRecord<unknown>(raw.states);
    const states: Record<string, Record<string, string>> = {};
    for (const [country, map] of Object.entries(rawStates)) states[country] = asRecord<string>(map);
    next.states = states;
  }
  if (raw.caps !== undefined) next.caps = asRecord<boolean | undefined>(raw.caps);
  if (raw.i18n !== undefined) next.i18n = asRecord<string>(raw.i18n);
  if (raw.store !== undefined) {
    next.store = {
      ...raw.store,
      store_name: raw.store.store_name ?? '',
      address: Array.isArray(raw.store.address) ? raw.store.address : [],
      logo: raw.store.logo ?? '',
      header: raw.store.header ?? '',
      footer: raw.store.footer ?? '',
      phone: raw.store.phone ?? '',
      tax_number: raw.store.tax_number ?? '',
      show_sku: !!raw.store.show_sku,
      width: raw.store.width ?? '80',
    };
  }
  return next;
}
