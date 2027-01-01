import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../api';
import { emptyCart, uid, wireLines } from '../cart';
import { clearCheckoutSession, saveCheckoutSession, type Receipt } from '../db';
import { kick, printer, type ThermalReceipt } from '../escpos';
import { t, tn } from '../i18n';
import { applyCashRounding, decimals, money, parseAmount, quickCash, round } from '../money';
import { createQrPollingAdapter, listPaymentAdapters, type ClientPaymentAdapter, type PaymentIntentResult, type PaymentIntentState } from '../payments';
import { autoPrint } from '../prefs';
import { qrToSvg } from '../qr';
import { boot, cart, cartTotals, checkingOut, heldCart, notify, online, publishCustomerDisplay, register, acquireCheckoutLock, releaseCheckoutLock } from '../state';
import { saleChime } from '../sound';
import { enqueue, shopNow } from '../sync';
import { phpRound } from '../totals';
import { amountToCents, centsToAmount, confirmAction, Keypad, Modal, Spinner } from '../ui';
import { addressLines } from './customer';
import { printOrThermal, SaleDone } from './receipt';

export interface Tender {
  method: string;
  label: string;
  amount: number;
  tendered?: number;
  change?: number;
  reference?: string;
  adapter_id?: string;
  intent_id?: string;
  terminal_tip?: number;
  surcharge?: number;
}

/** Sums terminal tips, surcharges, and paid amounts so due balances stay exact on split tenders. */
export function sumTenderFees(list: Pick<Tender, 'amount' | 'terminal_tip' | 'surcharge'>[]): { terminalTips: number; surcharges: number; paid: number } {
  const terminalTips = round(list.reduce((s, p) => s + (p.terminal_tip ?? 0), 0));
  const surcharges = round(list.reduce((s, p) => s + (p.surcharge ?? 0), 0));
  const paid = round(list.reduce((s, p) => s + p.amount, 0));
  return { terminalTips, surcharges, paid };
}

/** Computes remaining balance including added terminal tips, surcharges, and cash rounding delta. */
export function remainingBalance(baseDue: number, list: Pick<Tender, 'amount' | 'terminal_tip' | 'surcharge'>[], cashRoundingDelta = 0): number {
  const { terminalTips, surcharges, paid } = sumTenderFees(list);
  return round(baseDue + terminalTips + surcharges + cashRoundingDelta - paid);
}

/** Builds a terminal tender whose amount covers applied base plus terminal tip and surcharge. */
export function buildAdapterTender(
  adapter: Pick<ClientPaymentAdapter, 'id' | 'label'>,
  res: PaymentIntentResult,
  requested: number,
  remaining: number,
): Tender {
  const applied = Math.min(round(res.amount || requested), remaining);
  const terminalTip = res.terminal_tip && res.terminal_tip > 0 ? round(res.terminal_tip) : 0;
  const surcharge = res.surcharge && res.surcharge > 0 ? round(res.surcharge) : 0;
  return {
    method: adapter.id,
    label: adapter.label,
    amount: round(applied + terminalTip + surcharge),
    reference: res.reference || res.intent_id,
    adapter_id: adapter.id,
    intent_id: res.intent_id,
    ...(terminalTip ? { terminal_tip: terminalTip } : {}),
    ...(surcharge ? { surcharge } : {}),
  };
}

export function Checkout({ onClose }: { onClose: () => void }) {
  const tot = cartTotals.value!;
  const methods = Object.entries(boot.value?.payment_methods ?? {});
  const dp = decimals();
  const rec = cart.value.recovery;
  const [payments, setPayments] = useState<Tender[]>(() =>
    (rec?.payments ?? []).map((p) => ({
      method: p.method,
      label: p.label ?? boot.value?.payment_methods[p.method] ?? p.method,
      amount: p.amount,
      tendered: p.tendered,
      change: p.change,
      reference: p.reference,
      adapter_id: p.adapter_id,
      intent_id: p.intent_id,
      terminal_tip: p.terminal_tip,
      surcharge: p.surcharge,
    })),
  );
  const [method, setMethod] = useState(methods[0]?.[0] ?? 'cash');
  const [reference, setReference] = useState('');
  const [tip, setTip] = useState(() => rec?.tip ?? 0);
  const [customTipOpen, setCustomTipOpen] = useState(false);
  const [customTipInput, setCustomTipInput] = useState('');
  const showTips = !!boot.value?.tips && payments.length === 0;
  const tipTotal = round(tot.total + tip);
  const { terminalTips, surcharges, paid } = sumTenderFees(payments);
  const totalDue = round(tipTotal + terminalTips + surcharges);
  const remaining = round(totalDue - paid);
  const { cashDue, roundingDiff } = applyCashRounding(remaining, boot.value?.cash_rounding);
  const [adapters, setAdapters] = useState<ClientPaymentAdapter[]>(() => listPaymentAdapters());
  const [selectedAdapter, setSelectedAdapter] = useState<ClientPaymentAdapter | null>(null);
  const [adapterRun, setAdapterRun] = useState<{ state: PaymentIntentState; intentId?: string; qrData?: string; error?: string; busy: boolean } | null>(null);
  const adapterAbort = useRef<AbortController | null>(null);
  const activeDue = !selectedAdapter && method === 'cash' && remaining > 0 ? cashDue : remaining;
  const [cents, setCents] = useState(amountToCents(activeDue, dp));
  useEffect(() => {
    if (!payments.length) setCents(amountToCents(activeDue, dp));
  }, [tipTotal, method, selectedAdapter?.id, boot.value?.cash_rounding]);
  useEffect(() => {
    if (!online.value) return;
    api
      .paymentAdapters()
      .then(({ adapters: server }) => {
        if (!server?.length) return;
        setAdapters((prev) => {
          const known = new Set(prev.map((a) => a.id));
          const next = [...prev];
          for (const info of server) {
            if (!known.has(info.id)) next.push(createQrPollingAdapter(info));
          }
          return next;
        });
      })
      .catch(() => {});
  }, [online.value]);
  const [done, setDone] = useState<{ receipt: ThermalReceipt; change: number } | null>(null);
  useEffect(() => {
    checkingOut.value = true;
    return () => {
      adapterAbort.current?.abort();
      checkingOut.value = false;
      releaseCheckoutLock();
    };
  }, []);
  // One id for the whole checkout, and one save: a second tap or a retry can never ring the sale up twice.
  const [clientId] = useState(uid);
  const finishing = useRef(false);
  const lastTake = useRef({ at: 0, method: '' });
  const [saving, setSaving] = useState(false);

  // Persist in-progress split payments / tips so a tab crash or reload can resume them.
  useEffect(() => {
    if (done) return;
    if (payments.length > 0 || tip > 0) {
      void saveCheckoutSession({
        client_id: clientId,
        cart: cart.value,
        payments,
        tip,
        updated_at: Date.now(),
        user_id: boot.value?.user.id,
      });
    }
  }, [payments, tip, done]);

  // Keep customer-facing 2nd display updated during checkout.
  useEffect(() => {
    if (!boot.value || done) return;
    publishCustomerDisplay({
      type: 'checkout',
      storeName: boot.value.store.store_name,
      currency: boot.value.currency,
      lines: cart.value.lines.map((l, i) => ({
        name: l.name,
        qty: l.qty,
        price: l.price,
        total: tot.lines[i]?.display ?? l.price * l.qty,
        discount: l.discount,
      })),
      subtotal: tot.displaySubtotal,
      discount: tot.displayDiscount,
      tax: tot.tax,
      total: totalDue,
      due: activeDue,
    });
  }, [totalDue, activeDue, done]);

  if (done) {
    return <SaleDone receipt={done.receipt} change={done.change} onClose={onClose} />;
  }

  const close = async () => {
    if (finishing.current) return;
    if (
      payments.length &&
      !(await confirmAction(t('Close without finishing the sale? The payments taken so far will be dropped, so refund any card payment on the terminal.'), {
        title: t('Discard payments?'),
        confirmLabel: t('Close checkout'),
        danger: true,
      }))
    ) {
      return;
    }
    await clearCheckoutSession().catch(() => {});
    onClose();
  };

  const suggest = (amount: number) => setCents(amountToCents(amount, dp));

  const finish = async (all: Tender[], payLater = false, cashRoundingDelta = 0) => {
    const c = cart.value;
    if (finishing.current || !c.lines.length) return;
    finishing.current = true;
    let locked = false;
    try {
      locked = await acquireCheckoutLock();
      if (!locked) {
        const refund = all.length ? ' Give back the payments taken for it, and refund any card payment on the terminal.' : '';
        notify(`Another tab is already finishing this sale, so it was not saved here.${refund}`, 'error');
        finishing.current = false;
        onClose();
        return;
      }
      // Another tab may have charged this sale already.
      if (heldCart.value) {
        const refund = all.length ? ' Give back the payments taken for it, and refund any card payment on the terminal.' : '';
        notify(`This sale was changed or finished on another tab, so it was not saved here.${refund} Check it before taking payment again.`, 'error');
        finishing.current = false;
        onClose();
        return;
      }
      setSaving(true);
      const b = boot.value!;
      const lines = wireLines(c, dp);
      const couponTotal = phpRound(Object.values(c.couponDiscounts).reduce((s, d) => s + d, 0), dp);
      const isExempt = !!(c.taxExempt?.exempt || c.customer?.is_vat_exempt);
      const allTerminalTips = round(all.reduce((s, p) => s + (p.terminal_tip ?? 0), 0));
      const allSurcharges = round(all.reduce((s, p) => s + (p.surcharge ?? 0), 0));
      const receiptTotal = round(tipTotal + cashRoundingDelta + allTerminalTips + allSurcharges);
      const fees: { label: string; amount: number }[] = [];
      if (tip > 0) fees.push({ label: t('Tip'), amount: tip });
      if (allTerminalTips > 0) fees.push({ label: t('Terminal tip'), amount: allTerminalTips });
      if (allSurcharges > 0) fees.push({ label: t('Surcharge'), amount: allSurcharges });
      if (cashRoundingDelta !== 0) fees.push({ label: t('Cash rounding'), amount: cashRoundingDelta });
      const receipt: Receipt = {
        client_id: clientId,
        number: null,
        date: Date.now(),
        lines: c.lines.map((l, i) => ({
          name: l.name,
          qty: l.qty,
          unit: l.price,
          total: tot.lines[i].display,
          discount: round(tot.lines[i].displaySubtotal - tot.lines[i].display),
          sku: l.sku,
          meta: l.meta,
        })),
        subtotal: tot.displaySubtotal,
        discount: tot.displayDiscount,
        coupons: c.coupons.map((code, i) => ({ code, discount: c.coupons.length === 1 ? couponTotal : i === 0 ? couponTotal : 0 })),
        taxes: tot.taxLines.map((x) => ({ label: x.label, amount: x.amount })),
        tax: tot.tax,
        total: receiptTotal,
        fees: fees.length ? fees : undefined,
        prices_include_tax: b.tax.prices_include_tax,
        cashRoundingDiff: cashRoundingDelta || undefined,
        taxExempt: isExempt || undefined,
        payments: all.map(({ method, label, amount, tendered, change, reference }) => ({ method, label, amount, tendered, change, ...(reference ? { reference } : {}) })),
        customer: c.customer ? `${c.customer.first_name} ${c.customer.last_name}`.trim() || c.customer.email : '',
        email: c.customer?.email ?? '',
        note: c.notePrivate ? '' : c.note,
        fulfil: c.fulfil && { how: c.fulfil.how, to: c.fulfil.how === 'deliver' ? addressLines(c.fulfil.to) : [] },
        delivery: c.fulfil?.how === 'deliver' && c.fulfil.charge ? { label: 'Delivery', amount: c.fulfil.charge } : undefined,
        register: register.value?.name ?? '',
        cashier: b.user.name,
        refunded: 0,
        owed: payLater ? round(receiptTotal - all.reduce((s, p) => s + p.amount, 0)) : 0,
      };
      await enqueue(
        {
          client_id: clientId,
          status: 'pending',
          attempts: 0,
          created_at: Date.now(),
          receipt,
          payload: {
            client_id: clientId,
            register_id: register.value?.id,
            cashier_id: b.user.id,
            lines,
            coupons: c.coupons,
            customer_id: c.customer?.id ?? 0,
            note: c.note,
            note_private: c.notePrivate || undefined,
            fulfil: c.fulfil?.how,
            ship_to: c.fulfil?.how === 'deliver' ? c.fulfil.to : undefined,
            delivery_charge: c.fulfil?.how === 'deliver' && c.fulfil.charge ? c.fulfil.charge : undefined,
            payments: all.map(({ method, amount, tendered, reference, adapter_id, intent_id, terminal_tip, surcharge }) => ({
              method,
              amount,
              tendered,
              reference,
              ...(adapter_id ? { adapter_id } : {}),
              ...(intent_id ? { intent_id } : {}),
              ...(terminal_tip ? { terminal_tip } : {}),
              ...(surcharge ? { surcharge } : {}),
            })),
            created_at: shopNow(),
            offline: !online.value,
            expected_total: receiptTotal,
            pay_later: payLater || undefined,
            tip: tip > 0 ? tip : undefined,
            tax_exempt: c.taxExempt?.exempt ? c.taxExempt : c.customer?.is_vat_exempt ? { exempt: true } : undefined,
          },
        },
        { clearCart: true, replaceClientId: c.recovery?.replacingClientId },
      );
      await clearCheckoutSession().catch(() => {});
      heldCart.value = null;
      cart.value = emptyCart();
      checkingOut.value = false;
      const totalChange = all.reduce((s, p) => s + (p.change ?? 0), 0);
      const thermalReceipt: ThermalReceipt = {
        ...receipt,
        taxBreakdown: tot.taxBreakdown.map((row) => ({
          rate_id: row.id,
          label: row.label,
          rate: row.rate,
          net: row.net,
          tax: row.tax,
          gross: row.gross,
        })),
      };
      // Cash went into the drawer, so the drawer opens: the one POS sound every
      // shop knows. Only when a thermal printer is connected (the kick rides USB).
      if (printer.connected.value && all.some((p) => p.method === 'cash')) void kick();
      if (autoPrint.value && printer.connected.value) void printOrThermal(thermalReceipt);
      publishCustomerDisplay({
        type: 'receipt',
        storeName: b.store.store_name,
        currency: b.currency,
        total: receiptTotal,
        change: totalChange,
        receipt,
      });
      saleChime();
      setDone({ receipt: thermalReceipt, change: totalChange });
    } catch (e) {
      finishing.current = false;
      setSaving(false);
      notify(`This device could not store the sale, so nothing was saved: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      if (locked) releaseCheckoutLock();
    }
  };

  const take = (amount: number) => {
    if (finishing.current || remaining <= 0 || amount <= 0) return;
    // A double tap would land on the button already relabelled with what is left, and take it on the same method.
    if (lastTake.current.method === method && Date.now() - lastTake.current.at < 400) return;
    lastTake.current = { at: Date.now(), method };
    const label = boot.value?.payment_methods[method] ?? method;
    let tender: Tender;
    let cashRoundingDelta = 0;
    if (method === 'cash') {
      const targetDue = boot.value?.cash_rounding === '5c' ? cashDue : remaining;
      const settlesCash = amount >= targetDue;
      const applied = Math.min(amount, targetDue);
      if (settlesCash && boot.value?.cash_rounding === '5c') cashRoundingDelta = roundingDiff;
      tender = { method, label, amount: applied, tendered: amount, change: round(amount - applied) };
    } else {
      tender = { method, label, amount: Math.min(amount, remaining), reference: reference.trim() || undefined };
    }
    const next = tender.amount > 0 ? [...payments, tender] : payments;
    const left = remainingBalance(tipTotal, next, cashRoundingDelta);
    setPayments(next);
    setReference('');
    if (left <= 0) void finish(next, false, cashRoundingDelta);
    else suggest(left);
  };

  const removePayment = (i: number) => {
    const next = payments.filter((_, j) => j !== i);
    setPayments(next);
    const nextRem = remainingBalance(tipTotal, next);
    const nextDue = !selectedAdapter && method === 'cash' ? applyCashRounding(nextRem, boot.value?.cash_rounding).cashDue : nextRem;
    suggest(nextDue);
  };

  const authorizeWithAdapter = async (adapter: ClientPaymentAdapter) => {
    if (finishing.current || remaining <= 0 || adapterRun?.busy) return;
    const requested = entered > 0 ? Math.min(entered, remaining) : remaining;
    if (requested <= 0) return;
    adapterAbort.current?.abort();
    const abort = new AbortController();
    adapterAbort.current = abort;
    setAdapterRun({ state: 'pending', busy: true });
    try {
      let res: PaymentIntentResult = await adapter.authorize(
        {
          amount: requested,
          currency: boot.value?.currency.code ?? 'USD',
          registerId: register.value?.id,
          clientId,
        },
        {
          signal: abort.signal,
          onStateChange: (state, info) => {
            setAdapterRun((cur) => ({
              state,
              intentId: info?.intent_id ?? cur?.intentId,
              qrData: info?.qr_data ?? cur?.qrData,
              error: info?.error,
              busy: state === 'pending' || state === 'awaiting_customer',
            }));
          },
        },
      );
      if (res.state === 'authorized' && adapter.capture) {
        res = await adapter.capture(res.intent_id);
      }
      if (res.state === 'authorized' || res.state === 'captured') {
        const tender = buildAdapterTender(adapter, res, requested, remaining);
        const next = [...payments, tender];
        const left = remainingBalance(tipTotal, next);
        setPayments(next);
        setAdapterRun(null);
        setSelectedAdapter(null);
        if (left <= 0) void finish(next);
        else suggest(left);
        return;
      }
      setAdapterRun({
        state: res.state,
        intentId: res.intent_id,
        qrData: res.qr_data,
        error: res.error || (res.state === 'cancelled' ? t('Payment cancelled.') : t('Payment failed.')),
        busy: false,
      });
    } catch (err) {
      setAdapterRun({
        state: 'failed',
        error: err instanceof Error ? err.message : String(err),
        busy: false,
      });
    }
  };

  const cancelAdapterRun = async () => {
    const cur = adapterRun;
    adapterAbort.current?.abort();
    if (cur?.intentId && selectedAdapter?.cancel) {
      await selectedAdapter.cancel(cur.intentId).catch(() => {});
    }
    setAdapterRun(null);
  };

  const entered = centsToAmount(cents, dp);
  const overpayNonCash = method !== 'cash' && entered > remaining;

  if (saving) {
    return (
      <Modal title={`Charge ${money(totalDue)}`} onClose={() => {}} wide>
        <p class="saving">
          <Spinner /> Saving the sale…
        </p>
      </Modal>
    );
  }

  const c = cart.value;
  const itemCount = c.lines.reduce((n, l) => n + l.qty, 0);
  const customerLabel = c.customer ? `${c.customer.first_name} ${c.customer.last_name}`.trim() || c.customer.email : '';

  return (
    <Modal title={t('Charge {amount}', { amount: money(totalDue) })} onClose={() => void close()} wide>
      <div class="checkout">
        <div class="checkout-left">
          <details class="checkout-summary">
            <summary>
              <span>
                {t('Order summary')} ({tn('{count} item', '{count} items', itemCount)}){customerLabel ? ` · ${customerLabel}` : ''}
              </span>
              <span>{money(tot.total)}</span>
            </summary>
            <ul>
              {c.lines.map((l, i) => (
                <li key={l.key}>
                  <span>
                    {l.qty} × {l.name}
                  </span>
                  <span class="num">{money(tot.lines[i].display)}</span>
                </li>
              ))}
              {tot.displayDiscount > 0 && (
                <li class="muted">
                  <span>{t('Discounts')}</span>
                  <span class="num">−{money(tot.displayDiscount)}</span>
                </li>
              )}
              {tot.shipping && (
                <li class="muted">
                  <span>{t('Delivery')}</span>
                  <span class="num">{money(tot.shipping.display)}</span>
                </li>
              )}
              {(c.taxExempt?.exempt || c.customer?.is_vat_exempt) ? (
                <li class="muted">
                  <span>{t('Tax')}</span>
                  <span class="num">{t('Tax exempt')}</span>
                </li>
              ) : (
                tot.tax > 0 && (
                  <li class="muted">
                    <span>{boot.value?.tax.prices_include_tax ? t('Includes tax') : t('Tax')}</span>
                    <span class="num">{money(tot.tax)}</span>
                  </li>
                )
              )}
              {tip > 0 && (
                <li class="muted">
                  <span>{t('Tip')}</span>
                  <span class="num">{money(tip)}</span>
                </li>
              )}
              {terminalTips > 0 && (
                <li class="muted">
                  <span>{t('Terminal tip')}</span>
                  <span class="num">{money(terminalTips)}</span>
                </li>
              )}
              {surcharges > 0 && (
                <li class="muted">
                  <span>{t('Surcharge')}</span>
                  <span class="num">{money(surcharges)}</span>
                </li>
              )}
            </ul>
          </details>
          {showTips && (
            <div class="tips">
              <p class="muted small">{t('Add a tip?')}</p>
              <div class="quick">
                <button class={!customTipOpen && tip === 0 ? 'active' : ''} aria-pressed={!customTipOpen && tip === 0} onClick={() => (setCustomTipOpen(false), setTip(0))}>{t('No tip')}</button>
                <button class={tip === round(tot.total * 0.1) ? 'active' : ''} aria-pressed={tip === round(tot.total * 0.1)} onClick={() => (setCustomTipOpen(false), setTip(round(tot.total * 0.1)))}>10%</button>
                <button class={tip === round(tot.total * 0.15) ? 'active' : ''} aria-pressed={tip === round(tot.total * 0.15)} onClick={() => (setCustomTipOpen(false), setTip(round(tot.total * 0.15)))}>15%</button>
                <button class={tip === round(tot.total * 0.2) ? 'active' : ''} aria-pressed={tip === round(tot.total * 0.2)} onClick={() => (setCustomTipOpen(false), setTip(round(tot.total * 0.2)))}>20%</button>
                <button type="button" class={customTipOpen ? 'active' : ''} aria-pressed={customTipOpen} onClick={() => setCustomTipOpen((v) => !v)}>
                  {t('Custom')}
                </button>
              </div>
              {customTipOpen && (
                <form
                  class="inline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const v = parseAmount(customTipInput);
                    if (Number.isNaN(v) || v < 0) return notify(t('That is not a number.'), 'error');
                    setTip(round(v));
                    setCustomTipOpen(false);
                  }}
                >
                  <input
                    inputMode="decimal"
                    value={customTipInput}
                    onInput={(e) => setCustomTipInput(e.currentTarget.value)}
                    placeholder={t('Custom tip')}
                    aria-label={t('Custom tip')}
                  />
                  <button type="submit">{t('Apply')}</button>
                </form>
              )}
            </div>
          )}
          <div class="methods">
            {methods.map(([key, label]) => (
              <button
                key={key}
                class={!selectedAdapter && method === key ? 'method active' : 'method'}
                aria-pressed={!selectedAdapter && method === key}
                onClick={() => {
                  adapterAbort.current?.abort();
                  setSelectedAdapter(null);
                  setAdapterRun(null);
                  setMethod(key);
                }}
              >
                {label}
              </button>
            ))}
            {adapters.map((a) => (
              <button
                key={`adapter:${a.id}`}
                type="button"
                class={selectedAdapter?.id === a.id ? 'method active' : 'method'}
                aria-pressed={selectedAdapter?.id === a.id}
                onClick={() => {
                  adapterAbort.current?.abort();
                  setAdapterRun(null);
                  setSelectedAdapter(a);
                }}
              >
                {a.label}
              </button>
            ))}
          </div>
          <div class="due">
            <span>{payments.length ? t('Left to pay') : t('To pay')}</span>
            <strong>{money(activeDue)}</strong>
          </div>
          {!selectedAdapter && method === 'cash' && Math.abs(roundingDiff) > 0 && remaining > 0 && (
            <p class="muted small cash-rounding-note">
              {t('Cash rounding: {diff}', { diff: `${roundingDiff > 0 ? '+' : '−'}${money(Math.abs(roundingDiff))}` })}
            </p>
          )}
          {payments.length > 0 && (
            <ul class="tenders">
              {payments.map((p, i) => (
                <li key={i}>
                  <span>{p.label}</span>
                  <span>{money(p.amount)}</span>
                  <button class="link small" onClick={() => removePayment(i)} aria-label={`Remove ${p.label} payment of ${money(p.amount)}`}>
                    remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          {remaining <= 0 || selectedAdapter ? null : method === 'cash' ? (
            <div class="quick">
              {quickCash(activeDue).map((v) => (
                <button key={v} onClick={() => take(v)}>
                  {v === activeDue ? t('Exact') : money(v)}
                </button>
              ))}
            </div>
          ) : (
            <input
              value={reference}
              onInput={(e) => setReference(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (entered > 0 && remaining > 0) take(entered);
                }
              }}
              placeholder={t('Reference (optional)')}
              aria-label={t('Payment reference')}
            />
          )}
          {remaining <= 0 && (
            <p class="muted">{t('Nothing left to pay.')}</p>
          )}
          {boot.value?.pay_later && cart.value.customer && remaining > 0 && (
            <button
              onClick={async () => {
                const ok = await confirmAction(
                  `Put ${money(remaining)} on ${cart.value.customer!.first_name || cart.value.customer!.email}'s account?`,
                  { title: t('Pay later'), confirmLabel: t('Put on account') },
                );
                if (ok) void finish(payments, true);
              }}
            >
              {t('Pay later')}
            </button>
          )}
          {remaining <= 0 && (
            <button class="primary big" onClick={() => void finish(payments)}>
              {t('Complete sale')}
            </button>
          )}
        </div>
        <div class="checkout-right">
          {selectedAdapter ? (
            <div class="adapter-panel">
              <strong>{selectedAdapter.label}</strong>
              {adapterRun ? (
                <>
                  <p class="muted small">{t('Status: {state}', { state: adapterRun.state })}</p>
                  {adapterRun.qrData && <div class="adapter-qr" dangerouslySetInnerHTML={{ __html: qrToSvg(adapterRun.qrData, 160) }} />}
                  {adapterRun.error && <p class="error" role="alert">{adapterRun.error}</p>}
                  <div class="row-actions">
                    {adapterRun.busy ? (
                      <button type="button" class="danger" onClick={() => void cancelAdapterRun()}>
                        {t('Cancel payment')}
                      </button>
                    ) : (
                      <button type="button" class="primary" disabled={remaining <= 0} onClick={() => void authorizeWithAdapter(selectedAdapter)}>
                        {t('Retry authorization')}
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <button
                  type="button"
                  class="primary big"
                  disabled={remaining <= 0}
                  onClick={() => void authorizeWithAdapter(selectedAdapter)}
                >
                  {t('Authorize {amount}', { amount: money(entered > 0 ? Math.min(entered, remaining) : remaining) })}
                </button>
              )}
            </div>
          ) : (
            <>
              <div class="entry" aria-live="polite">
                {money(entered)}
              </div>
              <Keypad cents={cents} suggestion={`${totalDue}:${payments.length}:${method}`} onChange={setCents} onEnter={(typed) => take(centsToAmount(typed, dp))} />
              {overpayNonCash && <p class="warn small">Only {money(remaining)} can go on {boot.value?.payment_methods[method]}.</p>}
              <button class="primary big" disabled={entered <= 0 || remaining <= 0} onClick={() => take(entered)}>
                {method === 'cash' && entered > activeDue
                  ? `Take ${money(entered)}, change ${money(entered - activeDue)}`
                  : entered < activeDue
                    ? `Take ${money(entered)} (split)`
                    : `Take ${money(Math.min(entered, activeDue))}`}
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
