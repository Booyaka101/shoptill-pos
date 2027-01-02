import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Product } from '../api';
import { cameraScanSupported, listenForScans, scanWithCamera } from '../barcode';
import { getLocale, normalizeSearch, t } from '../i18n';
import { IconBarcode } from '../icons';
import { money } from '../money';
import { available, canSell, inStock, onBackorder, sell, sellCode } from '../selling';
import { addedBuzz } from '../sound';
import { cartWidth } from '../prefs';
import { recent } from '../recent';
import { boot, cart, catalogue, lookupByCode, normSearch, notify, online, products } from '../state';
import { Modal } from '../ui';
import { CartPanel } from './cart-panel';
import { ProductEditor, QuickCreateProduct } from './product-editor';

function variationsOf(parent: Product, includeUnpriced = false) {
  const all = products.value;
  return (parent.variation_ids ?? []).map((id) => all.get(id)).filter((v): v is Product => !!v && (includeUnpriced || v.price !== null));
}

function priceLabel(p: Product) {
  if (p.type !== 'variable') return p.price === null ? '' : money(p.price);
  const prices = variationsOf(p).map((v) => v.price as number);
  if (!prices.length) return '';
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? money(lo) : `${money(lo)} - ${money(hi)}`;
}

function variableStockState(parent: Product, defaultLow: number): 'ok' | 'low' | 'out' | 'backorder' {
  const vars = variationsOf(parent);
  if (!vars.length) return 'out';
  let anyInStock = false;
  let anyBackorder = false;
  let anyAboveLow = false;
  for (const v of vars) {
    if (inStock(v)) {
      anyInStock = true;
      const left = available(v);
      const threshold = v.low_stock_amount ?? defaultLow;
      if (left === null || left > threshold) anyAboveLow = true;
    } else if (onBackorder(v)) {
      anyBackorder = true;
    }
  }
  if (!anyInStock) return anyBackorder ? 'backorder' : 'out';
  return anyAboveLow ? 'ok' : 'low';
}

function StockBadge({ p }: { p: Product }) {
  const defaultLow = Math.max(5, boot.value?.default_low_stock ?? 5);
  if (p.type === 'variable') {
    const state = variableStockState(p, defaultLow);
    if (state === 'out') return <span class="badge out">{t('Out')}</span>;
    if (state === 'backorder') return <span class="badge low">{t('Backorder')}</span>;
    if (state === 'low') return <span class="badge low">{t('Low')}</span>;
    return null;
  }
  if (!inStock(p)) return onBackorder(p) ? <span class="badge low">{t('Backorder')}</span> : <span class="badge out">{t('Out')}</span>;
  const left = available(p);
  const threshold = p.low_stock_amount ?? defaultLow;
  if (left !== null && left <= threshold) return <span class="badge low">{t('{count} left', { count: left })}</span>;
  return null;
}

function Tile({ p, onPick, inSale, canEdit, index }: { p: Product; onPick: (p: Product) => void; inSale: Map<number, number>; canEdit: boolean; index: number }) {
  const defaultLow = Math.max(5, boot.value?.default_low_stock ?? 5);
  const unavailable = p.type === 'variable' ? variableStockState(p, defaultLow) === 'out' : p.price === null || !canSell(p);
  const restockable = unavailable && canEdit;
  const disabled = unavailable && !restockable;
  // A variable parent counts what its variations put on the sale.
  const count = p.type === 'variable' ? (p.variation_ids ?? []).reduce((n, id) => n + (inSale.get(id) ?? 0), 0) : inSale.get(p.id) ?? 0;
  return (
    <button
      data-tile-index={index}
      class={`${p.image ? 'tile' : 'tile text'}${restockable ? ' restock' : ''}`}
      disabled={disabled}
      onClick={() => onPick(p)}
      title={restockable ? `${p.name} (out of stock, tap to edit)` : p.sku ? `${p.name} (${p.sku})` : p.name}
    >
      {p.image && <img src={p.image} alt="" loading="lazy" />}
      <span class="name">{p.name}</span>
      <span class="price">{priceLabel(p)}</span>
      {count > 0 && <span class="badge in-sale">×{count}</span>}
      <StockBadge p={p} />
    </button>
  );
}

function AgeVerifyModal({
  minAge,
  productName,
  onConfirm,
  onCancel,
}: {
  minAge: number;
  productName: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - minAge);
  const dob = cutoff.toISOString().slice(0, 10);
  return (
    <Modal
      title={t('Age verification ({age}+)', { age: minAge })}
      onClose={onCancel}
      footer={
        <>
          <button type="button" onClick={onCancel}>
            {t('Cancel')}
          </button>
          <button type="button" class="primary" onClick={onConfirm} autofocus>
            {t('ID checked and confirmed')}
          </button>
        </>
      }
    >
      <p>
        {t('{name} requires customer ID verification ({age}+).', { name: productName, age: minAge })}
      </p>
      <p>
        <strong>{t('Born on or before {date}', { date: dob })}</strong>
      </p>
    </Modal>
  );
}

function VariationPicker({ parent, canEdit, onSell, onEdit, onClose }: { parent: Product; canEdit: boolean; onSell: (v: Product) => void; onEdit: (v: Product) => void; onClose: () => void }) {
  const variations = variationsOf(parent, canEdit);
  const [filterText, setFilterText] = useState('');
  const [selectedAxes, setSelectedAxes] = useState<Record<string, string>>({});
  const axes = useMemo(() => {
    const keys: string[] = [];
    for (const v of variations) {
      for (const k of Object.keys(v.attributes ?? {})) {
        if (!keys.includes(k)) keys.push(k);
      }
    }
    return keys;
  }, [variations]);
  const faceted = variations.length > 8;
  const filtered = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return variations.filter((v) => {
      for (const [axis, val] of Object.entries(selectedAxes)) {
        if (!val) continue;
        const vVal = v.attributes?.[axis] ?? '';
        if (vVal && vVal !== val && vVal !== 'Any') return false;
      }
      if (!q) return true;
      const attrs = Object.values(v.attributes ?? {}).join(' ').toLowerCase();
      return attrs.includes(q) || v.name.toLowerCase().includes(q) || v.sku.toLowerCase().includes(q) || v.gtin.toLowerCase().includes(q);
    });
  }, [variations, selectedAxes, filterText]);

  return (
    <Modal title={parent.name} onClose={onClose} wide={faceted}>
      {variations.length === 0 && <p class="muted">No variations have a price yet.</p>}
      {faceted && (
        <div class="variation-filters">
          <input
            type="search"
            value={filterText}
            onInput={(e) => setFilterText(e.currentTarget.value)}
            placeholder="Filter options, SKU or barcode"
            aria-label="Filter variations"
          />
          {axes.map((axis) => {
            const values = [...new Set(variations.map((v) => v.attributes?.[axis]).filter((x): x is string => !!x))];
            if (values.length <= 1) return null;
            return (
              <div class="axis-row" key={axis}>
                <span class="axis-label">{axis}</span>
                {values.map((val) => {
                  const active = selectedAxes[axis] === val;
                  return (
                    <button
                      type="button"
                      key={val}
                      class={`chip${active ? ' active' : ''}`}
                      aria-pressed={active}
                      onClick={() => setSelectedAxes({ ...selectedAxes, [axis]: active ? '' : val })}
                    >
                      {val}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
      <div class="variation-list">
        {filtered.map((v) => {
          const sellable = v.price !== null && canSell(v);
          const left = available(v);
          return (
            <button
              key={v.id}
              class="row-button"
              disabled={!sellable && !canEdit}
              onClick={() => {
                if (sellable) {
                  onClose();
                  onSell(v);
                } else if (canEdit) {
                  onClose();
                  onEdit(v);
                }
              }}
            >
              <span class="grow">
                {Object.values(v.attributes ?? {}).join(' / ') || v.name}
                {v.sku && <small class="muted"> ({v.sku})</small>}
                {left !== null && left > 5 && <small class="muted"> · {left} in stock</small>}
              </span>
              <StockBadge p={v} />
              <strong>{v.price === null ? 'No price' : money(v.price)}</strong>
            </button>
          );
        })}
        {variations.length > 0 && filtered.length === 0 && <p class="muted">No matching variations.</p>}
      </div>
    </Modal>
  );
}

function CameraScan({ onCode, onClose }: { onCode: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState('');
  const [manual, setManual] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    scanWithCamera(video.current!, abort.signal)
      .then((code) => code && onCode(code))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
    return () => abort.abort();
  }, []);
  return (
    <Modal title={t('Scan a barcode')} onClose={onClose}>
      <div class="form">
        {error ? (
          <div class="banner error" role="alert">
            <strong>{error}</strong>
            <span>{t('Enter the barcode or SKU manually below, or use a USB/Bluetooth barcode scanner.')}</span>
          </div>
        ) : (
          <video ref={video} class="camera" muted playsInline />
        )}
        <form
          class="inline"
          onSubmit={(e) => {
            e.preventDefault();
            const code = manual.trim();
            if (!code) return;
            onCode(code);
          }}
        >
          <input
            value={manual}
            onInput={(e) => setManual(e.currentTarget.value)}
            placeholder={t('Type barcode or SKU')}
            aria-label={t('Barcode or SKU')}
            autofocus={!!error}
          />
          <button type="submit" class="primary" disabled={!manual.trim()}>
            {t('Add')}
          </button>
        </form>
      </div>
    </Modal>
  );
}

/**
 * The handle between the products and the sale. Dragged (or arrow-keyed) wider or narrower;
 * the product grid is auto-fill, so it gives the panel room a column at a time. The width is
 * the device's, remembered like the other per-device choices; a double-click or Home takes
 * it back to the default. While it is being dragged the width is written to the style alone,
 * so a hundred pointer moves cost no saves: the one width is kept when the drag lets go.
 */
function Divider() {
  const dragging = useRef<{ x: number; w: number } | null>(null);
  const last = useRef(400);
  const [active, setActive] = useState(false);
  const most = () => Math.min(window.innerWidth * 0.6, window.innerWidth - 340);

  const apply = (w: number) => {
    const px = Math.round(Math.min(most(), Math.max(320, w)));
    document.documentElement.style.setProperty('--cart-w', `${px}px`);
    last.current = px;
    return px;
  };

  const end = () => {
    dragging.current = null;
    setActive(false);
    document.body.classList.remove('dragging-cart');
    cartWidth.value = last.current;
  };

  return (
    <div
      class={`divider${active ? ' active' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sale panel"
      aria-valuemin={320}
      aria-valuemax={Math.round(most())}
      aria-valuenow={cartWidth.value ?? 400}
      title="Drag to resize the sale panel - double-click to reset"
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        dragging.current = { x: e.clientX, w: document.getElementById('cart')?.offsetWidth ?? cartWidth.value ?? 400 };
        e.currentTarget.setPointerCapture(e.pointerId);
        setActive(true);
        document.body.classList.add('dragging-cart');
      }}
      onPointerMove={(e) => {
        const d = dragging.current;
        if (!d) return;
        const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
        apply(d.w + (rtl ? e.clientX - d.x : d.x - e.clientX));
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDblClick={() => (cartWidth.value = null)}
      onKeyDown={(e) => {
        const now = cartWidth.value ?? 400;
        const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          cartWidth.value = apply(now + (rtl ? -24 : 24));
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          cartWidth.value = apply(now + (rtl ? 24 : -24));
        } else if (e.key === 'Home') {
          e.preventDefault();
          cartWidth.value = null;
        }
      }}
    />
  );
}

export function Sell() {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  // Undefined until the cashier picks one.
  const [chosen, setCategory] = useState<number | null | 'pinned' | 'recent'>();
  const [picking, setPicking] = useState<Product | null>(null);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [creatingCode, setCreatingCode] = useState<string | null>(null);
  const [agePrompt, setAgePrompt] = useState<{ minAge: number; productName: string; proceed: () => void } | null>(null);
  const [verifiedAge, setVerifiedAge] = useState(0);
  const [camera, setCamera] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const sizerRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const canEdit = !!boot.value?.user.can_edit && online.value;
  const [gridLayout, setGridLayout] = useState({ cols: 4, rowHeight: 165, viewHeight: 600 });
  const [scrollTop, setScrollTop] = useState(0);

  useEffect(() => {
    if (cart.value.lines.length === 0 && verifiedAge > 0) setVerifiedAge(0);
  }, [cart.value.lines.length]);

  const gateAge = (p: Product, action: () => void) => {
    const reqAge = p.min_age ?? (p.age_restricted ? 18 : 0);
    if (reqAge > verifiedAge) {
      setAgePrompt({
        minAge: reqAge,
        productName: p.name,
        proceed: () => {
          setVerifiedAge(reqAge);
          setAgePrompt(null);
          action();
        },
      });
      return;
    }
    action();
  };

  useEffect(() => {
    if (!search) {
      setQuery('');
      return;
    }
    const timer = setTimeout(() => setQuery(search), 150);
    return () => clearTimeout(timer);
  }, [search]);

  const pick = (p: Product) => {
    if (p.type === 'variable') return setPicking(p);
    if (p.price !== null && canSell(p)) {
      gateAge(p, () => {
        sell(p);
        addedBuzz();
      });
    } else if (canEdit) {
      setEditingProduct(p);
    }
  };

  const scanned = (code: string) => {
    const hit = lookupByCode(code);
    if (hit && hit.type === 'variable') {
      setPicking(hit);
      setSearch('');
      return true;
    }
    if (hit) {
      gateAge(hit, () => {
        if (sellCode(code)) {
          addedBuzz();
          setSearch('');
        }
      });
      return true;
    }
    return sellCode(code) && (addedBuzz(), setSearch(''));
  };

  // Scans only add to the sale when no dialog (checkout, refund, a form) is open.
  useEffect(() => listenForScans((code) => (document.querySelector('.overlay') ? notify('Close the dialog to add scanned items.', 'error') : scanned(code))), []);

  // '/' goes to the search, for tills driven from a keyboard as much as a touchscreen.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = document.activeElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return;
      if (document.querySelector('.modal')) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pinned = catalogue.value.some((p) => p.pinned);
  // A shop that pins its everyday items gets them as the first screen, whenever the catalogue arrives.
  const category = chosen === undefined || (chosen === 'pinned' && !pinned) ? (pinned ? 'pinned' : null) : chosen;

  const variationTerms = useMemo(() => {
    const map = new Map<number, string>();
    const norm = normSearch.value;
    for (const p of products.value.values()) {
      if (p.type === 'variation' && p.parent_id) {
        const part = norm.get(p.id) ?? `${p.sku}\0${p.gtin}`.toLowerCase();
        map.set(p.parent_id, (map.get(p.parent_id) ?? '') + '\0' + part);
      }
    }
    return map;
  }, [products.value, normSearch.value]);

  const filterProducts = (raw: string) => {
    const q = normalizeSearch(raw, getLocale());
    const norm = normSearch.value;
    return catalogue.value.filter((p) => {
      // A search looks past the pinned and recent few.
      if (category === 'pinned' ? !q && !p.pinned : category === 'recent' ? !q && !recent.value.includes(p.id) : category !== null && !p.category_ids.includes(category)) return false;
      if (!q) return true;
      if ((norm.get(p.id) ?? '').includes(q)) return true;
      return p.type === 'variable' && (variationTerms.get(p.id)?.includes(q) ?? false);
    });
  };

  const visible = useMemo(() => filterProducts(query), [catalogue.value, query, category, variationTerms]);

  // The chip itself is this device's own selling order, freshest first.
  const ordered = useMemo(
    () => (category === 'recent' ? [...visible].sort((a, b) => recent.value.indexOf(a.id) - recent.value.indexOf(b.id)) : visible),
    [visible, category, recent.value],
  );

  // Measure grid columns and row height for 50k-SKU windowing without changing CSS Grid behavior.
  useEffect(() => {
    const scroller = scrollRef.current;
    const grid = gridRef.current;
    if (!scroller || !grid) return;
    const measure = () => {
      const style = getComputedStyle(grid);
      const cols = Math.max(1, style.gridTemplateColumns.split(' ').filter(Boolean).length);
      const firstTile = grid.querySelector<HTMLElement>('button.tile');
      const gap = parseFloat(style.rowGap) || 11;
      const rowHeight = firstTile ? firstTile.offsetHeight + gap : 165;
      setGridLayout({ cols, rowHeight, viewHeight: scroller.clientHeight || 600 });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, [ordered.length]);

  const virtualize = ordered.length > 80;
  const totalRows = Math.ceil(ordered.length / gridLayout.cols);
  const startRow = virtualize ? Math.max(0, Math.floor(scrollTop / gridLayout.rowHeight) - 2) : 0;
  const visibleRows = virtualize ? Math.ceil(gridLayout.viewHeight / gridLayout.rowHeight) + 4 : totalRows;
  const endRow = virtualize ? Math.min(totalRows, startRow + visibleRows) : totalRows;
  const startIdx = startRow * gridLayout.cols;
  const endIdx = virtualize ? Math.min(ordered.length, endRow * gridLayout.cols) : ordered.length;
  const rendered = virtualize ? ordered.slice(startIdx, endIdx) : ordered;
  const offsetTop = virtualize ? startRow * gridLayout.rowHeight : 0;
  const totalHeight = virtualize ? totalRows * gridLayout.rowHeight : 0;

  useLayoutEffect(() => {
    const sizer = sizerRef.current;
    const grid = gridRef.current;
    if (sizer) {
      if (virtualize) sizer.style.setProperty('--grid-h', `${totalHeight}px`);
      else sizer.style.removeProperty('--grid-h');
    }
    if (grid) {
      if (virtualize) grid.style.setProperty('--grid-y', `${offsetTop}px`);
      else grid.style.removeProperty('--grid-y');
    }
  }, [virtualize, totalHeight, offsetTop]);

  // Quantities already on the sale, so a glance at the grid says what's rung up.
  const inSale = useMemo(() => {
    const map = new Map<number, number>();
    for (const l of cart.value.lines) if (l.productId) map.set(l.productId, (map.get(l.productId) ?? 0) + l.qty);
    return map;
  }, [cart.value.lines]);

  const categories = (boot.value?.categories ?? []).filter((c) => catalogue.value.some((p) => p.category_ids.includes(c.id)));

  const onSearchKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    // The grid is reachable from the keys: down goes to the first tile, and the arrows walk it.
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (query !== search) setQuery(search);
      gridRef.current?.querySelector<HTMLElement>('button.tile:not([disabled])')?.focus();
      return;
    }
    if (e.key !== 'Enter') return;
    const exact = lookupByCode(search);
    if (exact) {
      scanned(search);
    } else {
      const matches = query === search ? visible : filterProducts(search);
      if (matches.length === 1) {
        pick(matches[0]);
        setSearch('');
      }
    }
  };

  // Arrows walk the grid a column at a time; Enter on a tile is its own tap; Esc climbs back to the search.
  const onGridKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    const el = e.target instanceof HTMLButtonElement ? e.target : null;
    if (!el || !el.matches('button.tile')) return;
    const grid = gridRef.current!;
    const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length || 1;
    const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
    if (virtualize) {
      const idx = Number(el.dataset.tileIndex ?? -1);
      if (idx < 0) return;
      const moveIdx = (step: number) => {
        e.preventDefault();
        const next = idx + step;
        if (next < 0 || next >= ordered.length) return;
        const targetRow = Math.floor(next / cols);
        scrollRef.current?.scrollTo({ top: Math.max(0, targetRow * gridLayout.rowHeight - gridLayout.rowHeight) });
        requestAnimationFrame(() => grid.querySelector<HTMLButtonElement>(`button.tile[data-tile-index="${next}"]:not([disabled])`)?.focus());
      };
      if (e.key === 'ArrowRight') moveIdx(rtl ? -1 : 1);
      else if (e.key === 'ArrowLeft') moveIdx(rtl ? 1 : -1);
      else if (e.key === 'ArrowDown') moveIdx(cols);
      else if (e.key === 'ArrowUp') {
        if (idx - cols < 0) {
          e.preventDefault();
          searchRef.current?.focus();
        } else {
          moveIdx(-cols);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        searchRef.current?.focus();
      }
      return;
    }
    const tiles = [...grid.querySelectorAll<HTMLButtonElement>('button.tile')];
    const i = tiles.indexOf(el);
    if (i < 0) return;
    const move = (step: number) => {
      e.preventDefault();
      for (let j = i + step; j >= 0 && j < tiles.length; j += step) {
        if (!tiles[j].disabled) return tiles[j].focus();
      }
      if (Math.abs(step) > 1) {
        const dir = step > 0 ? 1 : -1;
        for (let j = i + step; j >= 0 && j < tiles.length; j += dir) {
          if (!tiles[j].disabled) return tiles[j].focus();
        }
      }
    };
    if (e.key === 'ArrowRight') move(rtl ? -1 : 1);
    else if (e.key === 'ArrowLeft') move(rtl ? 1 : -1);
    else if (e.key === 'ArrowDown') move(cols);
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      let moved = false;
      for (let j = i - cols; j >= 0; j -= cols) {
        if (!tiles[j].disabled) {
          tiles[j].focus();
          moved = true;
          break;
        }
      }
      if (!moved) searchRef.current?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      searchRef.current?.focus();
    }
  };

  return (
    <div class="sell">
      <section class="products">
        <div class="search-bar">
          <input
            ref={searchRef}
            type="search"
            placeholder={t('Search name, SKU or barcode')}
            value={search}
            onInput={(e) => setSearch(e.currentTarget.value)}
            onKeyDown={onSearchKey}
            aria-label={t('Search products')}
          />
          {cameraScanSupported() && (
            <button class="icon" onClick={() => setCamera(true)} aria-label={t('Scan with camera')} title={t('Scan with camera')}>
              <IconBarcode />
            </button>
          )}
          {canEdit && (
            <button type="button" onClick={() => setCreatingCode(search.trim())}>
              {t('New product')}
            </button>
          )}
        </div>
        {(categories.length > 0 || pinned || recent.value.length > 0) && (
          <div class="chips">
            {pinned && (
              <button class={category === 'pinned' ? 'chip active' : 'chip'} aria-pressed={category === 'pinned'} onClick={() => setCategory('pinned')}>
                {t('Pinned')}
              </button>
            )}
            {recent.value.length > 0 && (
              <button class={category === 'recent' ? 'chip active' : 'chip'} aria-pressed={category === 'recent'} onClick={() => setCategory('recent')}>
                {t('Recent')}
              </button>
            )}
            <button class={category === null ? 'chip active' : 'chip'} aria-pressed={category === null} onClick={() => setCategory(null)}>
              {t('All')}
            </button>
            {categories.map((c) => (
              <button key={c.id} class={category === c.id ? 'chip active' : 'chip'} aria-pressed={category === c.id} onClick={() => setCategory(c.id)}>
                {c.name}
              </button>
            ))}
          </div>
        )}
        <div class="grid-scroll" ref={scrollRef} onScroll={(e) => virtualize && setScrollTop(e.currentTarget.scrollTop)}>
          <div ref={sizerRef} class={virtualize ? 'grid-sizer is-virtual' : 'grid-sizer'}>
            <div
              class={virtualize ? 'grid is-virtual' : 'grid'}
              ref={gridRef}
              onKeyDown={onGridKey}
            >
              {rendered.map((p, idx) => (
                <Tile key={p.id} p={p} index={startIdx + idx} onPick={pick} inSale={inSale} canEdit={canEdit} />
              ))}
              {visible.length === 0 && (
                <div class="muted empty">
                  <p>{products.value.size ? (query.trim() ? t('No products match "{query}".', { query: query.trim() }) : t('No products in this category.')) : t('No products synced yet.')}</p>
                  {canEdit && query.trim() && (
                    <button type="button" onClick={() => setCreatingCode(query.trim())}>
                      {t('Create product')}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
      <Divider />
      <CartPanel />
      {picking && (
        <VariationPicker
          parent={picking}
          canEdit={canEdit}
          onSell={(v) =>
            gateAge(v, () => {
              sell(v);
              addedBuzz();
            })
          }
          onEdit={(v) => setEditingProduct(v)}
          onClose={() => setPicking(null)}
        />
      )}
      {editingProduct && <ProductEditor product={editingProduct} onClose={() => setEditingProduct(null)} />}
      {creatingCode !== null && <QuickCreateProduct initialCode={creatingCode} onClose={() => setCreatingCode(null)} />}
      {agePrompt && (
        <AgeVerifyModal
          minAge={agePrompt.minAge}
          productName={agePrompt.productName}
          onConfirm={agePrompt.proceed}
          onCancel={() => setAgePrompt(null)}
        />
      )}
      {camera && (
        <CameraScan
          onClose={() => setCamera(false)}
          onCode={(code) => {
            setCamera(false);
            scanned(code);
          }}
        />
      )}
    </div>
  );
}
