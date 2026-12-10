import { signal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import { api, config, type CreditNotePayload, type Order } from '../api';
import { listenForScans } from '../barcode';
import type { Receipt } from '../db';
import { kick, printReceipt as thermal, printer, type ThermalStoreInfo } from '../escpos';
import { t } from '../i18n';
import { decimals, money, round } from '../money';
import { sellCode } from '../selling';
import { boot, online, queue } from '../state';
import { shopDateTime } from '../time';
import { emailReceipt, retryQueued, synced } from '../sync';
import { Modal, Spinner } from '../ui';

const printing = signal<Receipt | null>(null);
let endPrint = () => {};
// A second tap while the first waits for the logo or a frame takes over, so one dialog opens.
let latest = {};

/** The thermal printer prints the same heading and footer as the paper one. */
const receiptStore = (): ThermalStoreInfo => {
  const s = boot.value?.store;
  return {
    name: s?.store_name || config.shopName,
    address: s?.address,
    phone: s?.phone || undefined,
    header: s?.header || undefined,
    tax_number: s?.tax_number || undefined,
    footer: s?.footer || undefined,
    show_sku: s?.show_sku,
    width: s?.width,
  };
};

/** Prints through the connected thermal printer when available, falling back to the browser dialog. */
export async function printOrThermal(r: Receipt) {
  if (printer.connected.value && (await thermal(r, receiptStore()))) return;
  await printReceipt(r);
}

export async function printReceipt(r: Receipt) {
  endPrint();
  const me = {};
  latest = me;
  // The receipt only renders for printing, too late for a logo that isn't loaded yet.
  const logo = boot.value?.store.logo;
  if (logo) await Promise.race([Object.assign(new Image(), { src: logo }).decode().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  if (latest !== me) return;
  printing.value = r;
  const page = document.createElement('style');
  // A roll printer's driver knows its paper length; only its margins are ours to set.
  page.textContent = boot.value?.store.width === 'a4' ? '@page { size: A4; margin: 15mm; }' : '@page { margin: 0; }';
  document.head.append(page);
  document.documentElement.classList.add('printing-receipt');
  // Put away once the dialog closes: print() returns at once on phones and tablets, before the page is taken.
  const done = () => {
    window.removeEventListener('afterprint', done);
    page.remove();
    if (endPrint !== done) return;
    printing.value = null;
    document.documentElement.classList.remove('printing-receipt');
    endPrint = () => {};
  };
  endPrint = done;
  window.addEventListener('afterprint', done);
  // Let Preact render the receipt before the print dialog snapshots the page.
  requestAnimationFrame(() => requestAnimationFrame(() => latest === me && window.print()));
}

/** A gift receipt for a server order, leaving out what has been refunded since. */
export function giftFromOrder(o: Order): Receipt {
  const r = receiptFromOrder(o);
  const lines = r.lines.map((l, i) => ({ ...l, qty: l.qty - o.items[i].qty_refunded })).filter((l) => l.qty > 0);
  return { ...r, lines, gift: true };
}

/** Receipt data from a server order, for reprints from order history. */
export function receiptFromOrder(o: Order): Receipt {
  const inclusive = o.prices_include_tax;
  return {
    client_id: o.client_id,
    number: o.number,
    date: (o.date ?? Date.now() / 1000) * 1000,
    lines: o.items.map((i) => {
      const total = inclusive ? i.total + i.total_tax : i.total;
      const before = inclusive ? i.subtotal + i.subtotal_tax : i.subtotal;
      return {
        name: i.name,
        qty: i.qty,
        unit: i.qty ? before / i.qty : 0,
        total,
        discount: Math.max(0, before - total),
        sku: i.sku,
        meta: i.meta.map((m) => `${m.key}: ${m.value}`).join(', '),
      };
    }),
    subtotal: inclusive ? o.items.reduce((s, i) => s + i.subtotal + i.subtotal_tax, 0) : o.subtotal,
    discount: inclusive ? o.discount_total + o.discount_tax : o.discount_total,
    coupons: o.coupons,
    taxes: o.taxes,
    tax: o.total_tax,
    total: o.total,
    fees: o.fees?.map((f) => ({ label: f.name, amount: round(f.total + (inclusive ? f.total_tax : 0)) })),
    prices_include_tax: inclusive,
    payments: o.payments.map((p) => ({ ...p, label: p.label ?? p.method })),
    customer: o.customer,
    email: o.email,
    note: o.note,
    fulfil: o.fulfil ? { how: o.fulfil, to: o.shipping_address } : undefined,
    delivery:
      o.shipping_total > 0
        ? { label: o.shipping_method || t('Delivery'), amount: inclusive ? o.shipping_total + o.shipping_tax : o.shipping_total }
        : undefined,
    register: o.register?.name ?? '',
    cashier: o.cashier_name ?? '',
    refunded: o.refunded,
    owed: o.owed,
    copy: true,
  };
}

/** Credit-note receipt built from a server refund/exchange credit note payload. */
export function creditNoteReceipt(order: Order, cn: CreditNotePayload): Receipt {
  const methods = boot.value?.payment_methods ?? {};
  const lines = [t('Credit note #{number} for Order #{order}', { number: cn.number, order: order.number }), cn.reason].filter(Boolean);
  return {
    client_id: `${order.client_id}:cn:${cn.refund_id}`,
    number: cn.number,
    date: (cn.created_at || Date.now() / 1000) * 1000,
    lines: [],
    subtotal: cn.total,
    discount: 0,
    coupons: [],
    taxes: cn.tax_total ? [{ label: t('Tax refunded'), amount: cn.tax_total }] : [],
    tax: cn.tax_total,
    total: cn.total,
    prices_include_tax: order.prices_include_tax,
    payments: cn.payments.map((p) => ({
      method: p.method,
      label: p.label ?? methods[p.method] ?? p.method,
      amount: p.amount,
    })),
    customer: order.customer,
    email: order.email,
    note: lines.join('\n'),
    register: order.register?.name ?? '',
    cashier: order.cashier_name ?? '',
    refunded: cn.total,
  };
}

export function CreditNoteModal({ order, creditNote, onClose }: { order: Order; creditNote: CreditNotePayload; onClose: () => void }) {
  const r = creditNoteReceipt(order, creditNote);
  return (
    <Modal
      title={t('Credit note #{number}', { number: creditNote.number })}
      onClose={onClose}
      footer={
        <>
          <button onClick={() => void printOrThermal(r)}>{printer.connected.value ? t('Print') : t('Print credit note')}</button>
          <button class="primary" onClick={onClose} autofocus>
            {t('Done')}
          </button>
        </>
      }
    >
      <div class="sale-done">
        <p class="change">
          {t('Refunded')} <strong>{money(creditNote.total)}</strong>
        </p>
        <p class="muted small">{t('Original order #{number}', { number: order.number })}</p>
        <div class="receipt-preview">
          <ReceiptView r={r} creditNote={creditNote} originalOrder={order.number} />
        </div>
      </div>
    </Modal>
  );
}

export function ReceiptView({ r, creditNote, originalOrder }: { r: Receipt; creditNote?: CreditNotePayload; originalOrder?: string }) {
  const store = boot.value?.store;
  const number = r.number ?? synced.value[r.client_id]?.number ?? null;
  return (
    <div class={`receipt w${store?.width ?? '80'}`}>
      {store?.logo && <img class="logo" src={store.logo} alt="" />}
      <h3>{store?.store_name ?? config.shopName}</h3>
      {creditNote ? <div class="copy">{t('Credit note')}</div> : r.gift ? <div class="copy">{t('Gift receipt')}</div> : r.copy && <div class="copy">{t('Copy')}</div>}
      {r.taxExempt && !r.gift && !creditNote && <div class="copy">{t('Tax exempt')}</div>}
      {store?.address.map((a) => <div key={a}>{a}</div>)}
      {store?.phone && <div>{store.phone}</div>}
      {store?.header && <div class="pre">{store.header}</div>}
      {store?.tax_number && <div>{t('Tax no. {number}', { number: store.tax_number })}</div>}
      <hr />
      <div class="row">
        <span>
          {creditNote
            ? t('Credit note #{number}', { number: creditNote.number })
            : number
              ? t('Order #{number}', { number })
              : t('Order pending sync')}
        </span>
        <span>{shopDateTime(r.date / 1000)}</span>
      </div>
      {creditNote && originalOrder && <div>{t('Original order #{number}', { number: originalOrder })}</div>}
      {r.register && <div>{t('Register: {name}', { name: r.register })}</div>}
      {r.cashier && <div>{t('Served by: {name}', { name: r.cashier })}</div>}
      {r.customer && !r.gift && <div>{t('Customer: {name}', { name: r.customer })}</div>}
      {r.fulfil && !r.gift && <div class="pre">{r.fulfil.how === 'collect' ? t('To collect') : [t('Deliver to'), ...r.fulfil.to].join('\n')}</div>}
      {r.lines.length > 0 && <hr />}
      {r.lines.map((l, i) => (
        <div class="item" key={i}>
          <div class="row">
            <span>
              {l.qty} × {l.name}
            </span>
            {!r.gift && <span>{money(l.total + l.discount)}</span>}
          </div>
          {(l.meta || (store?.show_sku && l.sku)) && <div class="sub">{[l.meta, store?.show_sku ? l.sku : ''].filter(Boolean).join(' · ')}</div>}
          {l.qty > 1 && !r.gift && <div class="sub">@ {money(l.unit)}</div>}
          {l.discount > 10 ** -(decimals() + 1) && !r.gift && <div class="sub">{t('Discount −{amount}', { amount: money(l.discount) })}</div>}
        </div>
      ))}
      {!r.gift && <Takings r={r} isCreditNote={!!creditNote} />}
      {store?.footer && (
        <>
          <hr />
          <div class="pre center">{store.footer}</div>
        </>
      )}
    </div>
  );
}

/** Everything on a receipt about money, which a gift receipt leaves out. */
function Takings({ r, isCreditNote = false }: { r: Receipt; isCreditNote?: boolean }) {
  return (
    <>
      <hr />
      <div class="row">
        <span>{t('Subtotal')}</span>
        <span>{money(r.subtotal)}</span>
      </div>
      {r.discount > 10 ** -(decimals() + 1) && (
        <div class="row">
          <span>
            {t('Discount')}
            {r.coupons.length ? ` (${r.coupons.map((c) => c.code).join(', ')})` : ''}
          </span>
          <span>−{money(r.discount)}</span>
        </div>
      )}
      {r.delivery && (
        <div class="row">
          <span>{r.delivery.label}</span>
          <span>{money(r.delivery.amount)}</span>
        </div>
      )}
      {r.fees?.map((f, i) => (
        <div class="row" key={i}>
          <span>{f.label}</span>
          <span>{money(f.amount)}</span>
        </div>
      ))}
      {!r.prices_include_tax &&
        r.taxes.map((tax, i) => (
          <div class="row" key={i}>
            <span>{tax.label}</span>
            <span>{money(tax.amount)}</span>
          </div>
        ))}
      <div class="row total">
        <span>{isCreditNote ? t('Credit total') : t('Total')}</span>
        <span>{money(r.total)}</span>
      </div>
      {r.prices_include_tax &&
        r.taxes.map((tax, i) => (
          <div class="row sub" key={i}>
            <span>{t('Includes {label}', { label: tax.label })}</span>
            <span>{money(tax.amount)}</span>
          </div>
        ))}
      {r.taxExempt && r.taxes.length === 0 && (
        <div class="row sub">
          <span>{t('Tax exempt')}</span>
          <span>{money(0)}</span>
        </div>
      )}
      <hr />
      {r.payments.map((p, i) => (
        <div key={i}>
          <div class="row">
            <span>{p.label}</span>
            <span>{money(p.tendered ?? p.amount)}</span>
          </div>
          {p.reference && <div class="sub">{t('Ref: {reference}', { reference: p.reference })}</div>}
          {p.change !== undefined && p.change > 0 && (
            <div class="row">
              <span>{t('Change')}</span>
              <span>{money(p.change)}</span>
            </div>
          )}
        </div>
      ))}
      {(r.owed ?? 0) > 0 && (
        <div class="row">
          <span>{t('To pay later')}</span>
          <span>{money(r.owed!)}</span>
        </div>
      )}
      {r.refunded > 0 && !isCreditNote && (
        <div class="row">
          <span>{t('Refunded')}</span>
          <span>−{money(r.refunded)}</span>
        </div>
      )}
      {r.note && <div class="pre note">{r.note}</div>}
    </>
  );
}

/** Rendered once at the app root; only visible to the printer. */
export function PrintRoot() {
  return <div id="print-root">{printing.value && <ReceiptView r={printing.value} />}</div>;
}

/** Emails a synced order's receipt, or with `clientId` a sale still waiting to sync, which goes once it does. */
export function EmailReceipt({ orderId, clientId, initial, onClose }: { orderId: number | null; clientId?: string; initial: string; onClose: () => void }) {
  const [email, setEmail] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [message, setMessage] = useState('');
  const send = async (e: Event) => {
    e.preventDefault();
    const to = email.trim();
    if (!orderId && !clientId) return;
    setBusy(true);
    setMessage('');
    try {
      if (orderId) await api.email(orderId, to);
      const now = orderId ? true : await emailReceipt(clientId!, to);
      setMessage(now ? t('Sent to {email}.', { email: to }) : t('It goes to {email} as soon as the sale reaches the shop.', { email: to }));
      setSent(true);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t('Email receipt')} onClose={onClose}>
      <form class="form" onSubmit={send}>
        <input type="email" value={email} onInput={(e) => setEmail(e.currentTarget.value)} placeholder="customer@example.com" required autofocus aria-label={t('Email')} />
        {orderId && !online.value && <p class="muted">{t('Emailing needs a connection.')}</p>}
        {message && <p>{message}</p>}
        {sent ? (
          <button type="button" class="primary" onClick={onClose}>
            {t('Done')}
          </button>
        ) : (
          <button class="primary" disabled={busy || (orderId ? !online.value : !clientId)}>
            {busy ? <Spinner /> : t('Send')}
          </button>
        )}
      </form>
    </Modal>
  );
}

function SaveStatus({ clientId }: { clientId: string }) {
  const saved = synced.value[clientId];
  const queued = queue.value.find((q) => q.client_id === clientId);
  if (saved) return <p class="muted">{t('Saved as order #{number}.', { number: saved.number })}</p>;
  if (queued?.status === 'failed') {
    return (
      <p class="error" role="alert">
        {t('The shop refused this sale: {error}', { error: queued.error ?? '' })}{' '}
        <button class="link" onClick={() => void retryQueued(clientId)}>
          {t('Try again')}
        </button>
      </p>
    );
  }
  if (queued && !online.value) return <p class="muted">{t('Offline. The sale is kept on this device and goes to the shop when the connection is back.')}</p>;
  if (queued?.error) return <p class="warn">{t('Not saved to the shop yet ({error}). The till keeps trying.', { error: queued.error })}</p>;
  if (queued) return <p class="muted">{t('Saving to the shop…')}</p>;
  return <p class="muted">{t('Saved.')}</p>;
}

/** Shown after a sale: change due, print, email, next sale. Scanning the next item starts the next sale. */
export function SaleDone({ receipt, change, onClose }: { receipt: Receipt; change: number; onClose: () => void }) {
  const [emailing, setEmailing] = useState(false);
  const orderId = synced.value[receipt.client_id]?.id ?? null;
  useEffect(
    () =>
      listenForScans((code) => {
        if (document.querySelectorAll('.modal').length > 1) return;
        onClose();
        sellCode(code);
      }),
    [],
  );
  return (
    <Modal
      title={t('Sale complete')}
      onClose={onClose}
      wide
      footer={
        <>
          <button onClick={() => void printOrThermal(receipt)}>{printer.connected.value ? t('Print') : t('Print receipt')}</button>
          <button onClick={() => void printOrThermal({ ...receipt, gift: true })}>{t('Gift receipt')}</button>
          <button onClick={() => setEmailing(true)}>{t('Email receipt')}</button>
          <button class="primary" onClick={onClose} autofocus>
            {t('New sale')}
          </button>
        </>
      }
    >
      <div class="sale-done">
        {change > 0 ? (
          <p class="change">
            {t('Change')} <strong>{money(change)}</strong>
          </p>
        ) : (receipt.owed ?? 0) > 0 ? (
          <p class="change">
            {t('To pay later')} <strong>{money(receipt.owed!)}</strong>
          </p>
        ) : (
          <p class="change">
            {t('Paid')} <strong>{money(receipt.total)}</strong>
          </p>
        )}
        <SaveStatus clientId={receipt.client_id} />
        <div class="receipt-preview">
          <ReceiptView r={receipt} />
        </div>
      </div>
      {emailing && <EmailReceipt orderId={orderId} clientId={receipt.client_id} initial={receipt.email} onClose={() => setEmailing(false)} />}
    </Modal>
  );
}
