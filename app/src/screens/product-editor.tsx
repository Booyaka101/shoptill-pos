import { useState } from 'preact/hooks';
import { api, ApiError, type CreateProductInput, type Product } from '../api';
import { t } from '../i18n';
import { formatDecimal, parseAmount, parseDecimal } from '../money';
import { boot, notify, products, productStock, reserved, stockHolder } from '../state';
import { pollStock, saveEdited } from '../sync';
import { Modal, Spinner } from '../ui';

/** Quick-creates a persistent WooCommerce simple product from the till for `can_edit` staff. */
export function QuickCreateProduct({
  initialCode = '',
  onCreated,
  onClose,
}: {
  initialCode?: string;
  onCreated?: (p: Product) => void;
  onClose: () => void;
}) {
  const classes = boot.value?.tax.classes ?? { '': 'Standard' };
  const cats = boot.value?.categories ?? [];
  const trimmed = initialCode.trim();
  const looksBarcode = /^\d{8,14}$/.test(trimmed);
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [sku, setSku] = useState(looksBarcode ? '' : trimmed);
  const [gtin, setGtin] = useState(looksBarcode ? trimmed : '');
  const [taxClass, setTaxClass] = useState('');
  const [manageStock, setManageStock] = useState(false);
  const [stock, setStock] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const create = async (e: Event) => {
    e.preventDefault();
    const p = parseAmount(price);
    const s = stock.trim() ? parseDecimal(stock) : 0;
    if (!name.trim()) return setError(t('Give the product a name.'));
    if (Number.isNaN(p) || p < 0 || !price.trim()) return setError(t('Give the product a price.'));
    if (manageStock && (Number.isNaN(s) || s < 0)) return setError(t('That is not a number.'));
    const body: CreateProductInput = {
      name: name.trim(),
      price: p,
      ...(sku.trim() ? { sku: sku.trim() } : {}),
      ...(gtin.trim() ? { gtin: gtin.trim() } : {}),
      ...(taxClass ? { tax_class: taxClass } : {}),
      manage_stock: manageStock,
      ...(manageStock ? { stock_quantity: Math.max(0, Math.floor(s)) } : {}),
      ...(categoryId ? { category_ids: [Number(categoryId)] } : {}),
    };
    setBusy(true);
    setError('');
    try {
      const created = await api.createProduct(body);
      await saveEdited(created);
      notify(t('{name} created.', { name: created.name }));
      onCreated?.(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('New product')}
      onClose={onClose}
      footer={
        <button class="primary" type="submit" form="quick-create-product" disabled={busy}>
          {busy ? <Spinner /> : t('Create product')}
        </button>
      }
    >
      <form id="quick-create-product" class="form" onSubmit={create}>
        <label>
          {t('Name')}
          <input value={name} onInput={(e) => setName(e.currentTarget.value)} autofocus required />
        </label>
        <div class="inline">
          <label>
            {t('Price')}
            <input inputMode="decimal" value={price} onInput={(e) => setPrice(e.currentTarget.value)} required />
          </label>
          <label>
            {t('SKU')}
            <input value={sku} onInput={(e) => setSku(e.currentTarget.value)} />
          </label>
        </div>
        <label>
          {t('Barcode / GTIN')}
          <input value={gtin} onInput={(e) => setGtin(e.currentTarget.value)} />
        </label>
        {cats.length > 0 && (
          <label>
            {t('Category')}
            <select value={categoryId} onChange={(e) => setCategoryId(e.currentTarget.value)}>
              <option value="">{t('None')}</option>
              {cats.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {boot.value?.tax.enabled && (
          <label>
            {t('Tax class')}
            <select value={taxClass} onChange={(e) => setTaxClass(e.currentTarget.value)}>
              {Object.entries(classes).map(([slug, label]) => (
                <option key={slug} value={slug}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label class="check">
          <input type="checkbox" checked={manageStock} onChange={(e) => setManageStock(e.currentTarget.checked)} />
          {t('Track stock quantity')}
        </label>
        {manageStock && (
          <label>
            {t('In stock')}
            <input inputMode="decimal" value={stock} onInput={(e) => setStock(e.currentTarget.value)} />
          </label>
        )}
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

/** Price and stock for one product, changed at the till by staff who may edit products. */
export function ProductEditor({ product, onClose }: { product: Product; onClose: () => void }) {
  const withCost = !!boot.value?.cogs && product.cost !== undefined;
  // What the fields opened with. A sync or stock poll can change the product under an open dialog,
  // and only what the cashier changed is sent.
  const [start, setStart] = useState(() => {
    const initialStock = productStock(product).stock_quantity;
    return {
      regular: product.regular_price === null ? '' : formatDecimal(product.regular_price),
      sale: product.on_sale && product.price !== null ? formatDecimal(product.price) : '',
      stock: initialStock === null ? '' : formatDecimal(initialStock),
      cost: product.cost === null || product.cost === undefined ? '' : formatDecimal(product.cost),
    };
  });
  const [regular, setRegular] = useState(start.regular);
  const [sale, setSale] = useState(start.sale);
  const [stock, setStock] = useState(start.stock);
  const [cost, setCost] = useState(start.cost);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // A count taken while this till still has sales of it to sync would have them taken off twice.
  const unsynced = reserved.value.get(stockHolder(product.id)) ?? 0;

  const save = async (e: Event) => {
    e.preventDefault();
    const body: Record<string, unknown> = {};
    if ([regular, sale, cost].map(parseAmount).some(Number.isNaN) || Number.isNaN(parseDecimal(stock))) return setError(t('That is not a number.'));
    // A blank price or stock keeps what was there rather than setting it to zero. A blank sale price ends the sale.
    if (regular.trim() && regular !== start.regular) body.regular_price = parseAmount(regular);
    if (sale !== start.sale) body.sale_price = sale.trim() ? parseAmount(sale) : '';
    if (withCost && cost !== start.cost) body.cost = cost.trim() ? parseAmount(cost) : '';
    if (product.manage_stock && !unsynced && stock.trim() && stock !== start.stock) {
      body.stock = Math.max(0, Math.floor(parseDecimal(stock)));
      body.stock_was = start.stock === '' ? null : parseDecimal(start.stock);
    }
    if (!Object.keys(body).length) return onClose();
    setBusy(true);
    setError('');
    try {
      await saveEdited(await api.updateProduct(product.id, body));
      notify(t('{name} updated.', { name: product.name }));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (err instanceof ApiError && err.code === 'shoptill_stock_changed') {
        await pollStock().catch(() => {});
        const current = products.value.get(product.id) ?? product;
        const qtyNow = productStock(current).stock_quantity;
        const now = qtyNow === null || qtyNow === undefined ? '' : formatDecimal(qtyNow);
        setStart((s) => ({ ...s, stock: now }));
        setStock(now);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('Edit {name}', { name: product.name })}
      onClose={onClose}
      footer={
        <button class="primary" type="submit" form="product-editor" disabled={busy}>
          {busy ? <Spinner /> : t('Save to shop')}
        </button>
      }
    >
      <form id="product-editor" class="form" onSubmit={save}>
        <label>
          {t('Regular price')}
          <input inputMode="decimal" value={regular} onInput={(e) => setRegular(e.currentTarget.value)} autofocus />
        </label>
        <label>
          {t('Sale price')}
          <input inputMode="decimal" value={sale} onInput={(e) => setSale(e.currentTarget.value)} placeholder={t('Not on sale')} />
        </label>
        {product.manage_stock && (
          <label>
            {t('In stock')}
            <input inputMode="decimal" value={stock} onInput={(e) => setStock(e.currentTarget.value)} disabled={unsynced > 0} />
          </label>
        )}
        {withCost && (
          <label>
            {t('Cost')}
            <input inputMode="decimal" value={cost} onInput={(e) => setCost(e.currentTarget.value)} placeholder={t('No cost set')} />
          </label>
        )}
        {unsynced > 0 && <p class="muted small">{t("This till has sales of it that haven't reached the shop. Count the stock once they sync, or once they're discarded under Orders.")}</p>}
        {error && <p class="error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}
