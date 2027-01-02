import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, type CreditNotePayload, type ExchangeRefundSummary, type Order, type OrderSummary, type Payment, type Product, type ShipTo } from '../api';
import { uid, type Cart, type CartLine } from '../cart';
import { db, type QueuedOrder } from '../db';
import { kick, printer } from '../escpos';
import { normalizeSearch, t, tn } from '../i18n';
import { decimals, money, parseAmount, round } from '../money';
import { boot, cart, failedCount, normSearch, notify, online, openToPack, products, queue, register, screen } from '../state';
import { shopDate, shopDateTime, shopDay, shopTime } from '../time';
import { discardQueued, exportQueueJson, flushQueue, pollStock, pollToPack, retryQueued, shopNow, storagePersisted } from '../sync';
import { calculate, refundTotal } from '../totals';
import { confirmAction, downloadFile, Modal, requestIds, Spinner, Stepper, StorageWarningBanner } from '../ui';
import { CreditNoteModal, EmailReceipt, giftFromOrder, printOrThermal, receiptFromOrder, updatePrintingFiscal } from './receipt';

/** A moment in the shop's clock, said the way a counter reads it: just now, minutes ago, the time today. */
const when = (ts: number | null) => {
  if (!ts) return '';
  const now = Date.now() / 1000;
  const diff = now - ts;
  if (diff < 45) return t('just now');
  if (diff < 45 * 60) {
    const mins = Math.max(1, Math.round(diff / 60));
    return t('{n} min ago', { n: mins });
  }
  if (shopDate(ts) === shopDate(now)) return shopTime(ts);
  return shopDateTime(ts);
};

interface RefundSplitDraft {
  id: string;
  method: string;
  amount: string;
}

function buildProratedRefundSplits(payments: Payment[], methods: [string, string][], target: number): RefundSplitDraft[] {
  const valid = payments.filter((p) => p.amount > 0 && methods.some(([k]) => k === p.method));
  if (valid.length <= 1 || target <= 0) {
    const first = valid[0]?.method ?? methods[0]?.[0] ?? '';
    return [{ id: uid(), method: first, amount: target > 0 ? String(target) : '' }];
  }
  const paidSum = valid.reduce((s, p) => s + p.amount, 0) || 1;
  let remaining = target;
  return valid.map((p, idx) => {
    const share = idx === valid.length - 1 ? round(remaining) : round((p.amount / paidSum) * target);
    remaining = round(remaining - share);
    return { id: uid(), method: p.method, amount: share > 0 ? String(share) : '' };
  });
}

/**
 * The same id for a retry of the same request, so a lost response doesn't apply it twice, and a new one
 * once the cashier changes it, so the change isn't taken for a retry.
 */
function Refund({ order, onDone, onClose }: { order: Order; onDone: (o: Order) => void; onClose: () => void }) {
  const methods = Object.entries(boot.value?.payment_methods ?? {});
  // A split payment defaults to whatever took the most; a method switched off since falls back to the first.
  const largest = [...order.payments].sort((a, b) => b.amount - a.amount)[0]?.method;
  const original = methods.some(([k]) => k === largest) ? largest! : methods[0]?.[0] ?? '';
  const [qty, setQty] = useState<Record<number, number>>({});
  const [byAmount, setByAmount] = useState(false);
  const [amount, setAmount] = useState('');
  const [restock, setRestock] = useState(true);
  const [method, setMethod] = useState(original);
  const [splitMode, setSplitMode] = useState(false);
  const [splits, setSplits] = useState<RefundSplitDraft[]>([]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requests = requestIds(`refund ${order.id}`);

  const refundable = order.items.map((i) => ({ item: i, left: i.qty - i.qty_refunded })).filter((x) => x.left > 0);
  const lineTotal = refundTotal(order.items, qty, decimals());
  // Items still come back after an amount refund has paid out what they were worth.
  const total = byAmount ? round(parseAmount(amount)) : Math.min(lineTotal, order.remaining_refund);
  const picked = Object.values(qty).some((q) => q > 0);
  // Goods not paid for yet come off what is owed before any money goes back.
  const offOwed = Math.min(total, order.owed);
  const back = round(total - offOwed);
  const payoutTarget = back > 0 ? back : total;
  const tol = 10 ** -(decimals() + 1);
  const parsedSplits = splits.map((s) => ({ method: s.method, amount: round(parseAmount(s.amount)) }));
  const splitSum = round(parsedSplits.reduce((acc, s) => acc + (Number.isNaN(s.amount) ? 0 : s.amount), 0));
  const splitValid =
    !splitMode ||
    (parsedSplits.length > 0 &&
      parsedSplits.every((s) => s.method && !Number.isNaN(s.amount) && s.amount > 0) &&
      Math.abs(splitSum - payoutTarget) <= tol);
  const ready = (byAmount ? total > 0 && total <= order.remaining_refund + tol : picked) && (!(back > 0 || !order.owed) || splitValid);

  const toggleSplit = (enable: boolean) => {
    setSplitMode(enable);
    if (enable) setSplits(buildProratedRefundSplits(order.payments, methods, payoutTarget > 0 ? payoutTarget : 0));
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    try {
      const paymentPayload = splitMode && (back > 0 || !order.owed) ? { payments: parsedSplits } : { method };
      const body = byAmount
        ? { amount: total, ...paymentPayload, reason, register_id: register.value?.id }
        : {
            lines: Object.entries(qty)
              .filter(([, q]) => q > 0)
              .map(([id, q]) => ({ item_id: Number(id), qty: q })),
            restock,
            ...paymentPayload,
            reason,
            register_id: register.value?.id,
          };
      const id = requests.id(body);
      const refunded = await api.refund(order.id, { ...body, request_id: id });
      requests.answered(id);
      const hasCash = splitMode ? parsedSplits.some((s) => s.method === 'cash' && s.amount > 0) : method === 'cash';
      if (printer.connected.value && hasCash && (back > 0 || !order.owed)) void kick();
      // Goods back on the shelf can be sold again straight away.
      if (!byAmount && restock) void pollStock().catch(() => {});
      onDone(refunded);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('Refund order #{number}', { number: order.number })}
      onClose={onClose}
      wide
      footer={
        <button class="danger" type="submit" form={`refund-${order.id}`} disabled={busy || !ready}>
          {busy ? <Spinner /> : t('Refund {amount}', { amount: money(total || 0) })}
        </button>
      }
    >
      <div class="toggle">
        <button type="button" class={byAmount ? '' : 'active'} aria-pressed={!byAmount} onClick={() => setByAmount(false)}>
          {t('Items')}
        </button>
        <button type="button" class={byAmount ? 'active' : ''} aria-pressed={byAmount} onClick={() => setByAmount(true)}>
          {t('Amount')}
        </button>
      </div>
      <form id={`refund-${order.id}`} onSubmit={submit}>
        {byAmount ? (
          <label class="form">
            {t('Amount (up to {amount})', { amount: money(order.remaining_refund) })}
            <input inputMode="decimal" value={amount} onInput={(e) => setAmount(e.currentTarget.value)} autofocus />
            {amount.trim() && Number.isNaN(parseAmount(amount)) && <span class="error" role="alert">{t('That is not a number.')}</span>}
          </label>
        ) : (
          <>
            {refundable.length > 1 && (
              <div class="row-actions">
                {/* The whole-order return is the common one; one tap picks everything. */}
                <button
                  type="button"
                  onClick={() => {
                    const all: Record<number, number> = {};
                    for (const { item, left } of refundable) all[item.id] = left;
                    setQty(all);
                  }}
                >
                  {t('All items')}
                </button>
              </div>
            )}
            <table class="refund-lines">
              <tbody>
                {refundable.map(({ item, left }) => (
                  <tr key={item.id}>
                    <td>{item.name}</td>
                    <td class="muted">{t('{n} refundable', { n: left })}</td>
                    <td>
                      <Stepper
                        value={qty[item.id] ?? 0}
                        onChange={(n) => setQty({ ...qty, [item.id]: n })}
                        max={left}
                        less={t('Fewer {name}', { name: item.name })}
                        more={t('More {name}', { name: item.name })}
                      >
                        <span>{qty[item.id] ?? 0}</span>
                      </Stepper>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {refundable.length === 0 && <p class="muted">{t('Every item has been refunded. Use Amount for anything else.')}</p>}
            <label class="check">
              <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.currentTarget.checked)} /> {t('Put items back in stock')}
            </label>
          </>
        )}
        <div class="form">
          {order.payments.length > 0 && (
            <p class="muted small">
              {t('Paid with')}: {order.payments.map((p) => `${p.label ?? p.method} ${money(p.amount)}`).join(', ')}
            </p>
          )}
          {(back > 0 || !order.owed) && (
            <>
              <label class="check">
                <input type="checkbox" checked={splitMode} onChange={(e) => toggleSplit(e.currentTarget.checked)} /> {t('Split refund across methods')}
              </label>
              {!splitMode ? (
                <label>
                  {t('Refund with')}
                  <select value={method} onChange={(e) => setMethod(e.currentTarget.value)}>
                    {methods.map(([k, l]) => (
                      <option key={k} value={k}>
                        {l}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div class="refund-splits">
                  {splits.map((s) => (
                    <div class="row-actions" key={s.id}>
                      <select
                        value={s.method}
                        onChange={(e) => setSplits(splits.map((x) => (x.id === s.id ? { ...x, method: e.currentTarget.value } : x)))}
                        aria-label={t('Refund method')}
                      >
                        {methods.map(([k, l]) => (
                          <option key={k} value={k}>
                            {l}
                          </option>
                        ))}
                      </select>
                      <input
                        inputMode="decimal"
                        value={s.amount}
                        onInput={(e) => setSplits(splits.map((x) => (x.id === s.id ? { ...x, amount: e.currentTarget.value } : x)))}
                        placeholder={money(0)}
                        aria-label={t('Split refund amount')}
                      />
                      {splits.length > 1 && (
                        <button type="button" onClick={() => setSplits(splits.filter((x) => x.id !== s.id))}>
                          {t('Remove')}
                        </button>
                      )}
                    </div>
                  ))}
                  <div class="row-actions">
                    <button type="button" onClick={() => setSplits([...splits, { id: uid(), method: methods[0]?.[0] ?? '', amount: '' }])}>
                      {t('+ Add method')}
                    </button>
                    <span class="muted small">
                      {t('{entered} of {target}', { entered: money(splitSum), target: money(payoutTarget) })}
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
          <label>
            {t('Reason')}
            <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
          </label>
        </div>
        {order.owed > 0 && offOwed > 0 ? (
          <p class="muted small">
            {money(offOwed)} comes off what is still owed{back > 0 ? `. Pay ${money(back)} back through the method chosen.` : '. No money goes back.'}
          </p>
        ) : (
          <p class="muted small">{t('This records the refund in WooCommerce. Pay the money back through the method chosen.')}</p>
        )}
        {!byAmount && lineTotal > order.remaining_refund + tol && (
          <p class="warn small">{t('Only {amount} can be paid out; an amount refund already took the rest.', { amount: money(order.remaining_refund) })}</p>
        )}
        {error && <p class="error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

function ExchangeModal({
  order,
  onDone,
  onClose,
}: {
  order: Order;
  onDone: (nextOrder: Order, creditNote?: CreditNotePayload | null, refundOrder?: ExchangeRefundSummary | null) => void;
  onClose: () => void;
}) {
  const methods = Object.entries(boot.value?.payment_methods ?? {});
  const [returnQty, setReturnQty] = useState<Record<number, number>>({});
  const [restock, setRestock] = useState(true);
  const [search, setSearch] = useState('');
  const [newItems, setNewItems] = useState<{ product: Product; qty: number }[]>([]);
  const [method, setMethod] = useState(methods[0]?.[0] ?? 'cash');
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requests = requestIds(`exchange ${order.id}`);

  const refundable = order.items.map((i) => ({ item: i, left: i.qty - i.qty_refunded })).filter((x) => x.left > 0);
  const matches = useMemo(() => {
    const q = normalizeSearch(search.trim());
    if (!q) return [];
    const results: Product[] = [];
    for (const p of products.value.values()) {
      if (p.type === 'variable' || p.price === null) continue;
      const key = normSearch.value.get(p.id) ?? normalizeSearch(`${p.name} ${p.sku}`);
      if (key.includes(q)) {
        results.push(p);
        if (results.length >= 12) break;
      }
    }
    return results;
  }, [search, products.value]);

  const returnTotal = Math.min(refundTotal(order.items, returnQty, decimals()), order.remaining_refund);
  const taxCfg = boot.value?.tax;
  const exchangeExempt = order.customer_tax_exempt ?? false;
  const calcLines = newItems
    .filter((x) => x.qty > 0)
    .map((x) => ({
      price: x.product.price ?? 0,
      qty: x.qty,
      taxable: x.product.tax_status === 'taxable',
      taxClass: x.product.tax_class,
      discount: 0,
      couponDiscount: 0,
    }));
  const newTotals = taxCfg && calcLines.length ? calculate(calcLines, taxCfg, 0, exchangeExempt) : null;
  const newTotal = newTotals ? newTotals.total : round(calcLines.reduce((sum, l) => sum + l.price * l.qty, 0));
  const netDue = round(newTotal - returnTotal);
  const tol = 10 ** -(decimals() + 1);
  const hasReturns = Object.values(returnQty).some((q) => q > 0);
  const hasNew = newItems.some((x) => x.qty > 0);
  const ready = hasReturns && hasNew;

  const addProduct = (product: Product) => {
    const idx = newItems.findIndex((x) => x.product.id === product.id);
    if (idx >= 0) {
      setNewItems(newItems.map((x, i) => (i === idx ? { ...x, qty: x.qty + 1 } : x)));
    } else {
      setNewItems([...newItems, { product, qty: 1 }]);
    }
    setSearch('');
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    try {
      const return_items = Object.entries(returnQty)
        .filter(([, q]) => q > 0)
        .map(([id, q]) => ({ item_id: Number(id), qty: q, restock }));
      const new_lines = newItems
        .filter((x) => x.qty > 0)
        .map((x) => ({
          product_id: x.product.id,
          name: x.product.name,
          qty: x.qty,
          price: x.product.price,
          taxable: x.product.tax_status === 'taxable',
          tax_class: x.product.tax_class,
        }));
      const body = {
        return_items,
        new_lines,
        ...(netDue > tol ? { payments: [{ method, amount: netDue, ...(reference.trim() ? { reference: reference.trim() } : {}) }] } : {}),
        ...(netDue < -tol ? { refund_method: method } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        register_id: register.value?.id,
      };
      const reqId = requests.id(body);
      const res = await api.exchange(order.id, { ...body, client_id: reqId });
      requests.answered(reqId);
      if (printer.connected.value && method === 'cash' && Math.abs(netDue) > tol) void kick();
      void pollStock().catch(() => {});
      onDone(res.order, res.credit_note, res.refund);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('Exchange items on #{number}', { number: order.number })}
      onClose={onClose}
      wide
      footer={
        <button class="primary" type="submit" form={`exchange-${order.id}`} disabled={busy || !ready}>
          {busy ? <Spinner /> : netDue > tol ? t('Collect {amount}', { amount: money(netDue) }) : netDue < -tol ? t('Refund {amount}', { amount: money(-netDue) }) : t('Complete exchange')}
        </button>
      }
    >
      <form id={`exchange-${order.id}`} class="form" onSubmit={submit}>
        <h3>{t('Returning')}</h3>
        <table class="refund-lines">
          <tbody>
            {refundable.map(({ item, left }) => (
              <tr key={item.id}>
                <td>{item.name}</td>
                <td class="muted">{t('{n} refundable', { n: left })}</td>
                <td>
                  <Stepper
                    value={returnQty[item.id] ?? 0}
                    onChange={(n) => setReturnQty({ ...returnQty, [item.id]: n })}
                    max={left}
                    less={t('Fewer {name}', { name: item.name })}
                    more={t('More {name}', { name: item.name })}
                  >
                    <span>{returnQty[item.id] ?? 0}</span>
                  </Stepper>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <label class="check">
          <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.currentTarget.checked)} /> {t('Put items back in stock')}
        </label>
        <h3>{t('Replacement items')}</h3>
        <input type="search" value={search} onInput={(e) => setSearch(e.currentTarget.value)} placeholder={t('Search replacement product')} aria-label={t('Search replacement product')} />
        {matches.length > 0 && (
          <ul class="order-list">
            {matches.map((p) => (
              <li key={p.id}>
                <button type="button" class="row-button grow" onClick={() => addProduct(p)}>
                  <span>{p.name}</span>
                  <span class="muted">{p.sku}</span>
                  <strong class="num">{money(p.price ?? 0)}</strong>
                </button>
              </li>
            ))}
          </ul>
        )}
        {newItems.length > 0 && (
          <table class="refund-lines">
            <tbody>
              {newItems.map(({ product, qty: q }) => (
                <tr key={product.id}>
                  <td>{product.name}</td>
                  <td class="num">{money((product.price ?? 0) * q)}</td>
                  <td>
                    <Stepper
                      value={q}
                      onChange={(n) =>
                        setNewItems(n <= 0 ? newItems.filter((x) => x.product.id !== product.id) : newItems.map((x) => (x.product.id === product.id ? { ...x, qty: n } : x)))
                      }
                      max={999}
                      less={t('Fewer {name}', { name: product.name })}
                      more={t('More {name}', { name: product.name })}
                    >
                      <span>{q}</span>
                    </Stepper>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div class="row">
          <span>{t('Returned credit')}</span>
          <strong>{money(returnTotal)}</strong>
        </div>
        {newTotals && newTotals.tax > 0 && (
          <div class="row muted">
            <span>{taxCfg?.prices_include_tax ? t('Includes tax') : t('Tax')}</span>
            <span>{money(newTotals.tax)}</span>
          </div>
        )}
        <div class="row">
          <span>{t('Replacement total')}</span>
          <strong>{money(newTotal)}</strong>
        </div>
        <div class="row">
          <span>{netDue >= 0 ? t('Balance due') : t('Balance to refund')}</span>
          <strong>{money(Math.abs(netDue))}</strong>
        </div>
        {Math.abs(netDue) > tol && (
          <>
            <label>
              {netDue > 0 ? t('Pay balance with') : t('Refund balance with')}
              <select value={method} onChange={(e) => setMethod(e.currentTarget.value)}>
                {methods.map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            {netDue > 0 && method !== 'cash' && (
              <label>
                {t('Payment reference')}
                <input value={reference} onInput={(e) => setReference(e.currentTarget.value)} />
              </label>
            )}
          </>
        )}
        <label>
          {t('Reason')}
          <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
        </label>
        {error && <p class="error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

function TakePayment({ order, onDone, onClose }: { order: Order; onDone: (o: Order) => void; onClose: () => void }) {
  const methods = Object.entries(boot.value?.payment_methods ?? {});
  const [method, setMethod] = useState(methods[0]?.[0] ?? 'cash');
  const [amount, setAmount] = useState(String(order.owed));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requests = requestIds(`pay ${order.id}`);
  const value = round(parseAmount(amount));

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { payments: [{ method, amount: value }], register_id: register.value?.id };
      const id = requests.id(body);
      const paid = await api.pay(order.id, { ...body, request_id: id });
      requests.answered(id);
      onDone(paid);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('Take payment on #{number}', { number: order.number })} onClose={onClose}>
      <form class="form" onSubmit={submit}>
        <label>
          {t('Amount (owed {amount})', { amount: money(order.owed) })}
          <input inputMode="decimal" value={amount} onInput={(e) => setAmount(e.currentTarget.value)} onFocus={(e) => e.currentTarget.select()} autofocus />
        </label>
        <label>
          {t('Paid with')}
          <select value={method} onChange={(e) => setMethod(e.currentTarget.value)}>
            {methods.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </label>
        {error && <p class="error" role="alert">{error}</p>}
        <button class="primary" disabled={busy || !(value > 0 && value <= order.owed + 10 ** -(decimals() + 1))}>
          {busy ? <Spinner /> : t('Take {amount}', { amount: money(value || 0) })}
        </button>
      </form>
    </Modal>
  );
}

const FULFIL: Record<string, string> = { processing: 'Processing', 'on-hold': 'On hold', completed: 'Completed' };
export const STATUSES: Record<string, string> = { ...FULFIL, pending: 'Pending payment', refunded: 'Refunded', cancelled: 'Cancelled' };

/** Where an order goes and how far along it is, for packing it or handing it over at the counter. */
function Fulfilment({ order, onChange }: { order: Order; onChange: (o: Order) => void }) {
  // A till sale on hold is waiting for its money, which only a payment moves on.
  const options = Object.entries(FULFIL).filter(([k]) => !order.pos || k !== 'on-hold');
  // Applied with a button, because arrowing through the list fires a change, and a customer email, per step.
  const [status, setStatus] = useState(order.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const move = async (status: string) => {
    setBusy(true);
    setError('');
    try {
      onChange(await api.setStatus(order.id, status));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const contact = [order.phone, order.email].filter(Boolean);
  return (
    <div class="fulfilment">
      {order.fulfil === 'collect' && (
        <p>
          <strong>{t('To collect')}</strong>
        </p>
      )}
      {order.shipping_address.length > 0 && (
        <p>
          <strong>
            {order.pos ? t('Deliver to') : t('Ship to')}
            {order.shipping_method && ` · ${order.shipping_method}`}
          </strong>
          {'\n' + order.shipping_address.join('\n')}
        </p>
      )}
      {!order.shipping_address.length && order.shipping_method && (
        <p>
          <strong>{order.shipping_method}</strong>
        </p>
      )}
      {(order.billing_address.length > 0 || contact.length > 0) && (
        <p>
          <strong>{t('Customer')}</strong>
          {'\n' + [...order.billing_address, ...contact].join('\n')}
        </p>
      )}
      {(order.pos || boot.value?.user.can_manage_orders) && options.some(([k]) => k === order.status) && (
        <div class="search-bar">
          <label>
            {t('Status')}
            <select value={status} disabled={busy} onChange={(e) => setStatus(e.currentTarget.value)}>
              {options.map(([k, l]) => (
                <option key={k} value={k}>
                  {t(l)}
                </option>
              ))}
            </select>
          </label>
          <button disabled={busy || status === order.status} onClick={() => void move(status)}>
            {busy ? <Spinner /> : t('Set status')}
          </button>
        </div>
      )}
      {error && <p class="error" role="alert">{error}</p>}
    </div>
  );
}

function AddNote({ order, onDone, onClose }: { order: Order; onDone: (o: Order) => void; onClose: () => void }) {
  const [note, setNote] = useState('');
  const [toCustomer, setToCustomer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requests = requestIds(`note ${order.id}`);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { note: note.trim(), customer: toCustomer };
      const id = requests.id(body);
      const saved = await api.addNote(order.id, { ...body, request_id: id });
      requests.answered(id);
      onDone(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('Note on #{number}', { number: order.number })} onClose={onClose}>
      <form class="form" onSubmit={submit}>
        <textarea rows={4} maxLength={1000} value={note} onInput={(e) => setNote(e.currentTarget.value)} autofocus aria-label={t('Note')} />
        <label class="check">
          <input type="checkbox" checked={toCustomer} disabled={!order.email} onChange={(e) => setToCustomer(e.currentTarget.checked)} /> {t('Send to the customer')}
        </label>
        {toCustomer && <p class="muted small">{t('Emailed to {email} if the shop sends customer emails from the till.', { email: order.email })}</p>}
        {error && <p class="error" role="alert">{error}</p>}
        <button class="primary" disabled={busy || !note.trim()}>
          {busy ? <Spinner /> : t('Add note')}
        </button>
      </form>
    </Modal>
  );
}

export function OrderDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<'refund' | 'exchange' | 'email' | 'pay' | 'note' | null>(null);
  const [creditView, setCreditView] = useState<{ order: Order; creditNote: CreditNotePayload } | null>(null);
  const lastReprintAt = useRef(0);
  const reprinting = useRef(false);
  useEffect(() => {
    api.order(id).then(setOrder, (e) => setError(e.message));
  }, [id]);

  const reprint = async (o: Order) => {
    const now = Date.now();
    if (reprinting.current || now - lastReprintAt.current < 500) return;
    lastReprintAt.current = now;
    reprinting.current = true;
    let printable = o;
    try {
      const res = await api.reprintOrder(o.id);
      const nextFiscal = {
        ...(o.fiscal ?? { doc_number: res.doc_number, entry_hash: res.entry_hash }),
        doc_number: res.doc_number,
        entry_hash: res.entry_hash,
        copy_number: res.copy_number,
      };
      printable = { ...o, fiscal: nextFiscal };
      setOrder((cur) => (cur && cur.id === o.id ? { ...cur, fiscal: nextFiscal } : cur));
      updatePrintingFiscal(o.client_id, nextFiscal);
    } catch {
      // Offline or reprint counter unavailable; print the order snapshot already loaded.
    } finally {
      reprinting.current = false;
    }
    await printOrThermal(receiptFromOrder(printable));
  };

  return (
    <Modal
      title={order ? t('Order #{number}', { number: order.number }) : t('Order')}
      onClose={onClose}
      wide
      footer={
        order && (
          <>
            <button onClick={() => void reprint(order)}>{t('Reprint')}</button>
            {order.items.some((i) => i.qty > i.qty_refunded) && <button onClick={() => void printOrThermal(giftFromOrder(order))}>{t('Gift receipt')}</button>}
            <button onClick={() => setDialog('email')}>{t('Email')}</button>
            {order.owed > 0 && (
              <button class="primary" onClick={() => setDialog('pay')}>
                {t('Take payment')}
              </button>
            )}
            {boot.value?.user.can_refund && order.items.some((i) => i.qty > i.qty_refunded) && (
              <button onClick={() => setDialog('exchange')}>
                {t('Exchange')}
              </button>
            )}
            {boot.value?.user.can_refund && (order.remaining_refund > 0 || order.items.some((i) => i.qty > i.qty_refunded)) && (
              <button class="danger" onClick={() => setDialog('refund')}>
                {t('Refund')}
              </button>
            )}
          </>
        )
      }
    >
      {error && <p class="error" role="alert">{error}</p>}
      {!order && !error && <Spinner />}
      {order && (
        <div class="order-detail">
          <p class="muted">
            {when(order.date)} · {order.status}
            {order.register && ` · ${order.register.name}`}
            {order.customer && ` · ${order.customer}`}
            {order.tax_exempt && ` · ${t('Tax exempt')}`}
            {order.fiscal?.doc_number && ` · ${order.fiscal.doc_number}`}
          </p>
          {(!order.pos || order.fulfil) && <Fulfilment key={order.status} order={order} onChange={setOrder} />}
          <table>
            <tbody>
              {order.items.map((i) => (
                <tr key={i.id}>
                  <td>
                    {i.qty} × {i.name}
                    {i.qty_refunded > 0 && <span class="badge out">{t('{n} refunded', { n: i.qty_refunded })}</span>}
                    {i.meta.length > 0 && <small>{i.meta.map((m) => `${m.key}: ${m.value}`).join(', ')}</small>}
                  </td>
                  <td class="num">{money(order.prices_include_tax ? i.subtotal + i.subtotal_tax : i.subtotal)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              {order.discount_total > 0 && (
                <tr>
                  <td>{t('Discount')} {order.coupons.map((c) => c.code).join(', ')}</td>
                  <td class="num">−{money(order.prices_include_tax ? order.discount_total + order.discount_tax : order.discount_total)}</td>
                </tr>
              )}
              {order.taxes.map((tax) => (
                <tr key={tax.label} class="muted">
                  <td>{order.prices_include_tax ? t('Includes {label}', { label: tax.label }) : tax.label}</td>
                  <td class="num">{money(tax.amount)}</td>
                </tr>
              ))}
              <tr class="grand">
                <td>{t('Total')}</td>
                <td class="num">{money(order.total)}</td>
              </tr>
              {order.owed > 0 && (
                <tr class="warn">
                  <td>{t('Still owed')}</td>
                  <td class="num">{money(order.owed)}</td>
                </tr>
              )}
              {order.payments.map((p, i) => (
                <tr key={i}>
                  <td>
                    {p.label ?? p.method}
                    {p.change ? ` (${t('tendered {tendered}, change {change}', { tendered: money(p.tendered ?? 0), change: money(p.change) })})` : ''}
                  </td>
                  <td class="num">{money(p.amount)}</td>
                </tr>
              ))}
              {order.refunds.map((r) => (
                <tr key={r.id} class="refund">
                  <td>
                    {t('Refund')} {when(r.date)}
                    {r.reason && ` · ${r.reason}`}
                    {r.credit_note && (
                      <>
                        {' '}
                        <button type="button" class="link" onClick={() => setCreditView({ order, creditNote: r.credit_note! })}>
                          {t('Credit note #{number}', { number: r.credit_note.number })}
                        </button>
                      </>
                    )}
                  </td>
                  <td class="num">−{money(r.amount)}</td>
                </tr>
              ))}
            </tfoot>
          </table>
          {order.note && <p>{t('Note')}: {order.note}</p>}
          <details class="notes">
            <summary>{t('Notes ({n})', { n: order.notes.length })}</summary>
            <ul>
              {order.notes.map((n) => (
                <li key={n.id}>
                  {n.content}
                  <small>
                    {when(n.date)}
                    {n.by && ` · ${n.by}`}
                    {n.customer && ` · ${t('to the customer')}`}
                  </small>
                </li>
              ))}
            </ul>
            <button onClick={() => setDialog('note')}>{t('Add note')}</button>
          </details>
        </div>
      )}
      {order && dialog === 'refund' && (
        <Refund
          order={order}
          onClose={() => setDialog(null)}
          onDone={(o) => {
            setOrder(o);
            setDialog(null);
            const cn = o.credit_note ?? o.refunds[o.refunds.length - 1]?.credit_note;
            if (cn) notify(t('Credit note #{number} issued.', { number: cn.number }));
          }}
        />
      )}
      {order && dialog === 'exchange' && (
        <ExchangeModal
          order={order}
          onClose={() => setDialog(null)}
          onDone={(nextOrder, cn) => {
            setOrder(nextOrder);
            setDialog(null);
            notify(
              cn
                ? t('Exchange completed as order #{number} (credit note #{creditNote}).', { number: nextOrder.number, creditNote: cn.number })
                : t('Exchange completed as order #{number}.', { number: nextOrder.number }),
            );
          }}
        />
      )}
      {order && dialog === 'pay' && (
        <TakePayment
          order={order}
          onClose={() => setDialog(null)}
          onDone={(o) => {
            setOrder(o);
            setDialog(null);
          }}
        />
      )}
      {order && dialog === 'note' && (
        <AddNote
          order={order}
          onClose={() => setDialog(null)}
          onDone={(o) => {
            setOrder(o);
            setDialog(null);
          }}
        />
      )}
      {order && dialog === 'email' && <EmailReceipt orderId={order.id} initial={order.email} onClose={() => setDialog(null)} />}
      {creditView && <CreditNoteModal order={creditView.order} creditNote={creditView.creditNote} onClose={() => setCreditView(null)} />}
    </Modal>
  );
}

async function editQueuedInCart(q: QueuedOrder) {
  if (
    cart.value.lines.length &&
    !(await confirmAction('Replace the current sale in the cart with this failed order?', {
      title: 'Edit in cart',
      confirmLabel: 'Replace cart',
      danger: true,
    }))
  ) {
    return;
  }
  const rawLines = Array.isArray(q.payload.lines) ? (q.payload.lines as Record<string, unknown>[]) : [];
  const lines: CartLine[] = rawLines.map((l, i) => {
    const productId = typeof l.product_id === 'number' ? l.product_id : null;
    const prod = productId ? products.value.get(productId) : undefined;
    const rec = q.receipt.lines[i];
    return {
      key: uid(),
      productId,
      name: typeof l.name === 'string' ? l.name : rec?.name ?? prod?.name ?? '',
      sku: prod?.sku ?? rec?.sku ?? '',
      price: typeof l.price === 'number' ? l.price : rec?.unit ?? prod?.price ?? 0,
      listPrice: prod ? prod.price : null,
      qty: typeof l.qty === 'number' ? l.qty : rec?.qty ?? 1,
      taxable: typeof l.taxable === 'boolean' ? l.taxable : prod ? prod.tax_status === 'taxable' : true,
      taxClass: typeof l.tax_class === 'string' ? l.tax_class : prod?.tax_class ?? '',
      cost: typeof l.cost === 'number' ? l.cost : prod?.cost ?? undefined,
      discount: typeof l.discount === 'number' ? l.discount : 0,
      meta: rec?.meta ?? (prod?.attributes ? Object.entries(prod.attributes).map(([k, v]) => `${k}: ${v}`).join(', ') : ''),
    };
  });
  const customerId = typeof q.payload.customer_id === 'number' ? q.payload.customer_id : 0;
  let customer: Cart['customer'] = null;
  if (customerId > 0) {
    customer = (await (await db()).get('customers', customerId)) ?? null;
    if (!customer && online.value) customer = await api.customer(customerId).catch(() => null);
    if (!customer) {
      customer = { id: customerId, first_name: q.receipt.customer || '', last_name: '', email: q.receipt.email || '', phone: '' };
    }
  }
  const fulfilHow = q.payload.fulfil;
  const fulfil: Cart['fulfil'] =
    fulfilHow === 'collect'
      ? { how: 'collect' }
      : fulfilHow === 'deliver' && q.payload.ship_to
        ? {
            how: 'deliver',
            to: q.payload.ship_to as ShipTo,
            ...(typeof q.payload.delivery_charge === 'number' && q.payload.delivery_charge > 0 ? { charge: q.payload.delivery_charge } : {}),
          }
        : undefined;
  const rawExempt = q.payload.tax_exempt;
  const taxExempt =
    typeof rawExempt === 'object' && rawExempt && (rawExempt as { exempt?: boolean }).exempt
      ? (rawExempt as Cart['taxExempt'])
      : rawExempt === true || q.receipt.taxExempt
        ? { exempt: true }
        : undefined;
  const restoredPayments = Array.isArray(q.payload.payments) ? (q.payload.payments as Payment[]) : [];
  const restoredTip = typeof q.payload.tip === 'number' && q.payload.tip > 0 ? q.payload.tip : undefined;
  cart.value = {
    lines,
    customer,
    coupons: Array.isArray(q.payload.coupons) ? [...(q.payload.coupons as string[])] : [],
    couponDiscounts: {},
    cartDiscount: null,
    note: typeof q.payload.note === 'string' ? q.payload.note : '',
    notePrivate: q.payload.note_private ? true : undefined,
    fulfil,
    taxExempt,
    recovery: {
      replacingClientId: q.client_id,
      ...(restoredTip !== undefined ? { tip: restoredTip } : {}),
      ...(restoredPayments.length ? { payments: restoredPayments } : {}),
    },
  };
  screen.value = 'sell';
  notify('Failed sale loaded into cart.');
}

function Queued() {
  if (!queue.value.length) return <p class="muted">{t('Every sale has been saved to the shop.')}</p>;
  return (
    <>
      <StorageWarningBanner show={storagePersisted.value === false} />
      <div class="row-actions">
        <button
          type="button"
          onClick={() => void exportQueueJson().then((json) => downloadFile(`shoptill-unsynced-queue-${shopDay(shopNow())}.json`, [json], 'application/json'))}
        >
          {t('Export unsynced queue (JSON)')}
        </button>
      </div>
      <ul class="order-list">
        {queue.value.map((q) => {
          const stopped = q.status === 'failed' || !!q.dead_letter;
          return (
            <li key={q.client_id} class={stopped ? 'failed' : q.status}>
              <div class="grow">
                <strong>{money(q.receipt.total)}</strong> <span class="muted">{shopDateTime(q.created_at / 1000)}</span>
                {q.dead_letter && <span class="badge out">{t('Sync stopped ({n} tries)', { n: q.attempts })}</span>}
                <div class="small">{q.receipt.lines.map((l) => `${l.qty} × ${l.name}`).join(', ')}</div>
                <div class="small">
                  {stopped ? (
                    <span class="error" role="alert">
                      {q.error || t('Sync failed.')}
                    </span>
                  ) : q.error ? (
                    t('Waiting to sync ({error})', { error: q.error })
                  ) : (
                    t('Waiting to sync')
                  )}
                  {q.email_to && <span class="muted">. {t('Receipt goes to {email}.', { email: q.email_to })}</span>}
                </div>
              </div>
              <button onClick={() => void printOrThermal({ ...q.receipt, copy: true })}>{t('Reprint')}</button>
              <button onClick={() => void printOrThermal({ ...q.receipt, gift: true })}>{t('Gift receipt')}</button>
              {stopped && (
                <>
                  <button onClick={() => void editQueuedInCart(q)}>{t('Edit in cart')}</button>
                  <button onClick={() => void retryQueued(q.client_id)}>{t('Retry')}</button>
                  <button
                    class="danger"
                    onClick={async () => {
                      if (await confirmAction(t('Discard this sale? It will not reach WooCommerce.'), { title: t('Discard failed sale'), confirmLabel: t('Discard'), danger: true })) {
                        void discardQueued(q.client_id);
                      }
                    }}
                  >
                    {t('Discard')}
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function Orders() {
  const [tab, setTab] = useState<'shop' | 'queue'>(queue.value.length ? 'queue' : 'shop');
  const [search, setSearch] = useState('');
  const [source, setSource] = useState<'pos' | 'web' | 'all' | 'later'>('pos');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<{ orders: OrderSummary[]; total_pages: number } | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<number | null>(null);

  const latest = useRef(0);
  const load = () => {
    const request = ++latest.current;
    setError('');
    api.orders(search.trim(), page, source, status).then(
      (r) => request === latest.current && setResult(r),
      (e) => request === latest.current && setError(e.message),
    );
  };
  useEffect(() => {
    const to = openToPack.value;
    if (!to) return;
    openToPack.value = null;
    setTab('shop');
    setSource(to);
    setStatus('processing');
    setSearch('');
    setPage(1);
  }, [openToPack.value]);
  useEffect(() => {
    const onOpen = () => setTab('queue');
    window.addEventListener('shoptill-open-queue', onOpen);
    return () => window.removeEventListener('shoptill-open-queue', onOpen);
  }, []);
  useEffect(() => {
    if (tab !== 'shop' || !online.value) return;
    const timer = setTimeout(load, 250);
    return () => clearTimeout(timer);
  }, [tab, search, source, status, page, online.value, queue.value.length]);

  return (
    <main class="orders">
      <div class="tabs">
        <button class={tab === 'shop' ? 'active' : ''} aria-pressed={tab === 'shop'} onClick={() => setTab('shop')}>
          {t('Orders')}
        </button>
        <button class={tab === 'queue' ? 'active' : ''} aria-pressed={tab === 'queue'} onClick={() => setTab('queue')}>
          {t('Not yet synced')} {queue.value.length > 0 && <span class={failedCount.value ? 'badge out' : 'badge'}>{queue.value.length}</span>}
        </button>
        {tab === 'queue' && queue.value.length > 0 && <button onClick={() => void flushQueue()}>{t('Sync now')}</button>}
      </div>
      {tab === 'queue' ? (
        <Queued />
      ) : !online.value ? (
        <p class="muted">{t('Order history needs a connection. Sales taken offline are under "Not yet synced".')}</p>
      ) : (
        <>
          <div class="search-bar">
            <input
              type="search"
              placeholder={t('Order number, name or email')}
              value={search}
              onInput={(e) => {
                setSearch(e.currentTarget.value);
                setPage(1);
              }}
              aria-label={t('Search orders')}
            />
            <select value={source} onChange={(e) => (setSource(e.currentTarget.value as typeof source), setPage(1))} aria-label={t('Source')}>
              <option value="pos">{t('Till sales')}</option>
              <option value="later">{t('Collect or deliver')}</option>
              <option value="web">{t('Web orders')}</option>
              <option value="all">{t('All orders')}</option>
            </select>
            <select value={status} onChange={(e) => (setStatus(e.currentTarget.value), setPage(1))} aria-label={t('Status')}>
              <option value="">{t('Any status')}</option>
              {Object.entries(STATUSES).map(([k, l]) => (
                <option key={k} value={k}>
                  {t(l)}
                </option>
              ))}
            </select>
          </div>
          {error && <p class="error" role="alert">{error}</p>}
          {!result && !error && <Spinner />}
          <ul class="order-list">
            {result?.orders.map((o) => (
              <li key={o.id} class={`order-item status-${o.status}`}>
                <button class="row-button grow" onClick={() => setOpen(o.id)}>
                  <strong class="mono">#{o.number}</strong>
                  <span class="muted mono">{when(o.date)}</span>
                  <span>{o.customer || t('Walk-in')}</span>
                  <span class="muted">
                    {tn('{n} item', '{n} items', o.item_count)} · {o.payment}
                    {!o.pos && o.shipping_method && ` · ${o.shipping_method}`}
                    {o.fulfil && ` · ${o.fulfil === 'collect' ? t('To collect') : t('To deliver')}`}
                  </span>
                  <span class={`status ${o.status}`}>{t(STATUSES[o.status] ?? o.status)}</span>
                  <strong class="num mono">
                    {money(o.total)}
                    {o.refunded > 0 && <small class="error"> −{money(o.refunded)}</small>}
                  </strong>
                </button>
              </li>
            ))}
            {result && result.orders.length === 0 && <li class="muted">{t('No orders found.')}</li>}
          </ul>
          {result && result.total_pages > 1 && (
            <div class="pager">
              <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
                {t('Newer')}
              </button>
              <span>
                {t('Page {page} of {total}', { page, total: result.total_pages })}
              </span>
              <button disabled={page >= result.total_pages} onClick={() => setPage(page + 1)}>
                {t('Older')}
              </button>
            </div>
          )}
        </>
      )}
      {open !== null && <OrderDetail id={open} onClose={() => (setOpen(null), load(), void pollToPack().catch(() => {}))} />}
    </main>
  );
}
