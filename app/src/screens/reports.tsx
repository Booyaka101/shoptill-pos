import { useEffect, useState } from 'preact/hooks';
import { api, NetworkError, type CashMove, type DrawerClose, type ShiftRecord, type Summary } from '../api';
import { toCsv } from '../csv';
import { t, tn } from '../i18n';
import { decimals, money, parseAmount, round } from '../money';
import { activeShift, boot, failedCount, online, pendingCount, register } from '../state';
import { shopDateTime, shopDay, shopTime } from '../time';
import { shopNow } from '../sync';
import { downloadFile, requestIds, Spinner } from '../ui';

const today = () => shopDay(shopNow());

function download(d: Summary, scope: string) {
  const tot = d.totals;
  const rows: (string | number)[][] = [
    ['ShopTill report', d.date, scope],
    [],
    ['Transactions', tot.orders],
    ['Items', tot.items],
    ['Gross', tot.gross],
    ['Refunds', tot.refunds],
    ['Net', tot.net],
    ['Tax collected', tot.tax],
    ['Discounts given', tot.discounts],
    ['Still owed', tot.owed],
    ['Paid off earlier sales', tot.repaid],
    ['Refunds on web orders', tot.web_refunds],
    ['Delivery charges', tot.shipping],
    ['Tips', tot.tips ?? 0],
    ['Cash paid in', tot.paid_in],
    ['Cash paid out', tot.paid_out],
  ];
  // Costs and profit are for staff only; a cashier's report has none of them.
  if (tot.cost !== undefined) {
    rows.push(['Cost of goods', tot.cost], ['Profit', tot.profit!], ['Margin (%)', tot.margin ?? 0], ['Sold without a cost', tot.uncosted!]);
  }
  rows.push(
    [],
    ['Payment method', 'Sales', 'Refunds', 'Net'],
    ...d.by_method.map((m) => [m.label, m.sales, m.refunds, round(m.sales - m.refunds)]),
  );
  if (d.by_tax?.length) {
    rows.push([], ['Tax rate', 'Rate (%)', 'Net', 'Tax', 'Gross'], ...d.by_tax.map((x) => [x.label, x.rate, x.net, x.tax, x.gross]));
  }
  rows.push(
    [],
    d.by_product.some((p) => p.cost !== undefined)
      ? ['Product', 'SKU', 'Sold', 'Returned', 'Sales', 'Cost']
      : ['Product', 'SKU', 'Sold', 'Sales'],
    ...d.by_product.map((p) => {
      if (p.cost === undefined) return [p.name, p.sku, p.qty, p.sales];
      // The row's cost is net of returns, like the day's totals; its sales stay gross like its sold count.
      const known = (p.cost ?? 0) > 0 || !p.uncosted;
      return [p.name, p.sku, p.qty, p.refunded, p.sales, known ? (p.cost ?? 0) : ''];
    }),
    [],
    ['Cashier', 'Transactions', 'Sales'],
    ...d.by_cashier.map((c) => [c.name, c.orders, c.sales]),
    [],
    ['Cash in or out', 'Amount', 'Register', 'By', 'At', 'Note'],
    ...d.cash_moves.map((m) => [m.reason, m.amount, registerName(m.register_id), m.cashier_name, time(m.at), m.after_close ? 'After the drawer was counted' : '']),
    [],
    ['Drawer closed', 'Counted', 'Expected', 'Float', 'Difference', 'By', 'At'],
    ...d.closes.map((c) => [registerName(c.register_id), c.counted, c.expected, c.float, c.difference, c.cashier_name, time(c.at)]),
  );
  const slug = scope.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'register';
  downloadFile(`shoptill-${d.date}-${slug}.csv`, ['\uFEFF', toCsv(rows)], 'text/csv');
}

/** A table of names against a count and sales, left out when there is nothing in it. */
function Breakdown({
  head,
  rows,
  withCost = false,
}: {
  head: [string, string];
  rows: { key: string | number; name: string; count: number; refunded?: number; sales: number; cost?: number | null; uncosted?: boolean }[];
  withCost?: boolean;
}) {
  if (!rows.length) return null;
  return (
    <table>
      <thead>
        <tr>
          <th>{head[0]}</th>
          <th class="num">{head[1]}</th>
          <th class="num">{t('Sales')}</th>
          {withCost && <th class="num">{t('Cost')}</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          // A dash when nothing the shop sold of it ever had a cost; a number, even if other lines didn't.
          const known = (r.cost ?? 0) > 0 || !r.uncosted;
          return (
            <tr key={r.key}>
              <td>{r.name}</td>
              <td class="num">{r.refunded ? `${r.count} (−${r.refunded})` : r.count}</td>
              <td class="num">{money(r.sales)}</td>
              {withCost && <td class="num">{known ? money(r.cost ?? 0) : '-'}</td>}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const registerName = (id: string) => boot.value?.registers.find((r) => r.id === id)?.name ?? id;
const time = (at: number) => shopTime(at);

function CloseLine({ c, blind = false }: { c: DrawerClose; blind?: boolean }) {
  const halfUnit = 0.5 * 10 ** -decimals();
  const off = Math.abs(c.difference) >= halfUnit;
  if (blind) {
    return (
      <p>
        {t('{register}: {counted} counted, {float} of it float, by {cashier} at {time}.', {
          register: registerName(c.register_id),
          counted: money(c.counted),
          float: money(c.float),
          cashier: c.cashier_name,
          time: time(c.at),
        })}
      </p>
    );
  }
  return (
    <p>
      {t('{register}: {counted} counted against {expected} expected, {float} of it float, by {cashier} at {time}.', {
        register: registerName(c.register_id),
        counted: money(c.counted),
        expected: money(c.expected),
        float: money(c.float),
        cashier: c.cashier_name,
        time: time(c.at),
      })}{' '}
      <strong class={off ? 'error' : ''}>
        {!off
          ? t('Balanced.')
          : c.difference > 0
            ? t('Over by {amount}.', { amount: money(c.difference) })
            : t('Short by {amount}.', { amount: money(-c.difference) })}
      </strong>
    </p>
  );
}

function MoveLine({ m }: { m: CashMove }) {
  return (
    <p>
      {registerName(m.register_id)}:{' '}
      {m.amount < 0
        ? t('{amount} paid out for {reason}, by {cashier} at {time}', { amount: money(-m.amount), reason: m.reason, cashier: m.cashier_name, time: time(m.at) })
        : t('{amount} paid in for {reason}, by {cashier} at {time}', { amount: money(m.amount), reason: m.reason, cashier: m.cashier_name, time: time(m.at) })}
      {m.after_close && <span class="warn"> - {t('after the drawer was counted, so count again to include it')}</span>}.
    </p>
  );
}

/** Sends something recorded against the drawer, once however often it is retried. */
function useDrawerEntry<B extends { request_id: string }>(scope: string, post: (body: B) => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requests = requestIds(scope);
  const send = async (body: Omit<B, 'request_id'>) => {
    setBusy(true);
    setError('');
    try {
      const id = requests.id(body);
      await post({ ...body, request_id: id } as B);
      requests.answered(id);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, send };
}

/** Counting the drawer at close. The shop works out what should be in it from the day's cash. */
function DrawerCount(props: { date: string; float: string; setFloat: (v: string) => void; counted: string; setCounted: (v: string) => void; onSaved: () => void }) {
  const { date, float, setFloat, counted, setCounted, onSaved } = props;
  const entry = useDrawerEntry(`close ${date}`, api.closeDrawer);
  const value = parseAmount(counted);
  const save = async (e: Event) => {
    e.preventDefault();
    const amounts = { float: parseAmount(float), counted: value };
    if (Number.isNaN(amounts.float + amounts.counted)) return entry.setError(t('That is not a number.'));
    if (await entry.send({ date, register_id: register.value!.id, ...amounts })) {
      setCounted('');
      onSaved();
    }
  };
  return (
    <form class="search-bar drawer-count" onSubmit={save}>
      <input inputMode="decimal" value={float} onInput={(e) => setFloat(e.currentTarget.value)} placeholder={t('Opening float')} aria-label={t('Opening float')} />
      <input inputMode="decimal" value={counted} onInput={(e) => setCounted(e.currentTarget.value)} placeholder={t('Cash counted')} aria-label={t('Cash counted')} required />
      <button class="primary" disabled={entry.busy || !counted.trim()}>
        {entry.busy ? <Spinner /> : Number.isNaN(value) || !counted.trim() ? t('Close drawer') : t('Close drawer with {amount}', { amount: money(value) })}
      </button>
      {entry.error && <span class="error" role="alert">{entry.error}</span>}
    </form>
  );
}

/** Cash put in or taken out of the drawer outside a sale, so the count at close still balances. */
function CashMoveForm({ date, onSaved }: { date: string; onSaved: () => void }) {
  const [out, setOut] = useState(true);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const entry = useDrawerEntry(`cash ${register.value!.id}`, api.moveCash);
  const value = round(parseAmount(amount));
  const save = async (e: Event) => {
    e.preventDefault();
    if (!(value > 0)) return entry.setError(t('Enter the cash as an amount.'));
    if (await entry.send({ date, register_id: register.value!.id, amount: out ? -value : value, reason: reason.trim() })) {
      setAmount('');
      setReason('');
      onSaved();
    }
  };
  return (
    <form class="search-bar drawer-count" onSubmit={save}>
      <select value={out ? 'out' : 'in'} onChange={(e) => setOut(e.currentTarget.value === 'out')} aria-label={t('Cash in or out')}>
        <option value="out">{t('Paid out')}</option>
        <option value="in">{t('Paid in')}</option>
      </select>
      <input inputMode="decimal" value={amount} onInput={(e) => setAmount(e.currentTarget.value)} placeholder={t('Amount')} aria-label={t('Cash amount')} required />
      <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} placeholder={t('What for')} aria-label={t('What the cash was for')} required />
      <button disabled={entry.busy || !amount.trim() || !reason.trim()}>{entry.busy ? <Spinner /> : value > 0 ? t('Record {amount}', { amount: money(value) }) : t('Record')}</button>
      {entry.error && <span class="error" role="alert">{entry.error}</span>}
    </form>
  );
}

function ShiftPanel({ registerId, onChanged }: { registerId: string; onChanged: () => void }) {
  const [shift, setShift] = useState<ShiftRecord | null>(activeShift.value ?? null);
  const [history, setHistory] = useState<ShiftRecord[]>([]);
  const [lastClosed, setLastClosed] = useState<ShiftRecord | null>(null);
  const [openingFloat, setOpeningFloat] = useState('');
  const [moveType, setMoveType] = useState<'in' | 'out'>('out');
  const [moveAmount, setMoveAmount] = useState('');
  const [moveNote, setMoveNote] = useState('');
  const [countedCash, setCountedCash] = useState('');
  const [varianceNote, setVarianceNote] = useState('');
  const [blindClose, setBlindClose] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadShifts = () => {
    if (!registerId || !online.value) return;
    api
      .currentShift(registerId)
      .then((res) => {
        setShift(res.shift);
        activeShift.value = res.shift;
      })
      .catch(() => {});
    api
      .shifts(registerId, 10)
      .then((res) => setHistory(res.shifts))
      .catch(() => {});
  };

  useEffect(() => {
    loadShifts();
  }, [registerId, online.value]);

  const openNewShift = async (e: Event) => {
    e.preventDefault();
    const val = parseAmount(openingFloat || '0');
    if (Number.isNaN(val) || val < 0) return setError(t('Enter a valid opening float.'));
    setBusy(true);
    setError('');
    try {
      const res = await api.openShift({ register_id: registerId, opening_float: round(val) });
      setShift(res.shift);
      activeShift.value = res.shift;
      setLastClosed(null);
      setOpeningFloat('');
      loadShifts();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const addMove = async (e: Event) => {
    e.preventDefault();
    if (!shift) return;
    const val = round(parseAmount(moveAmount));
    if (!(val > 0)) return setError(t('Enter a cash amount above zero.'));
    setBusy(true);
    setError('');
    try {
      const res = await api.shiftCashMove(shift.id, { type: moveType, amount: val, ...(moveNote.trim() ? { note: moveNote.trim() } : {}) });
      setShift(res.shift);
      activeShift.value = res.shift;
      setMoveAmount('');
      setMoveNote('');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const closeCurrent = async (e: Event) => {
    e.preventDefault();
    if (!shift) return;
    const val = parseAmount(countedCash);
    if (Number.isNaN(val) || val < 0) return setError(t('Enter the counted cash amount.'));
    setBusy(true);
    setError('');
    try {
      const res = await api.closeShift(shift.id, {
        counted_cash: round(val),
        ...(varianceNote.trim() ? { variance_note: varianceNote.trim() } : {}),
        blind: blindClose,
      });
      setLastClosed(res.shift);
      setShift(null);
      activeShift.value = null;
      setCountedCash('');
      setVarianceNote('');
      loadShifts();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const shiftExt = shift as (ShiftRecord & { paid_in?: number; paid_out?: number }) | null;
  const paidIn = shiftExt?.paid_in ?? shift?.cash_in ?? 0;
  const paidOut = shiftExt?.paid_out ?? shift?.cash_out ?? 0;

  return (
    <section class="shift-bar">
      <h3>{t('Register shift')}</h3>
      {lastClosed && (
        <div class="banner" role="status">
          <strong>
            {t('Shift #{id} closed', { id: lastClosed.id })} · {t('Counted {amount}', { amount: money(lastClosed.counted_cash ?? 0) })}
          </strong>
          {lastClosed.expected_cash !== null && lastClosed.expected_cash !== undefined && (
            <span>
              {t('Expected {expected}', { expected: money(lastClosed.expected_cash) })} ·{' '}
              {t('Variance {variance}', { variance: money(lastClosed.variance ?? 0) })}
            </span>
          )}
        </div>
      )}
      {!shift ? (
        <form class="search-bar" onSubmit={openNewShift}>
          <input
            inputMode="decimal"
            value={openingFloat}
            onInput={(e) => setOpeningFloat(e.currentTarget.value)}
            placeholder={t('Starting till float')}
            aria-label={t('Starting till float')}
          />
          <button type="submit" class="primary" disabled={busy}>
            {busy ? <Spinner /> : t('Open shift')}
          </button>
        </form>
      ) : (
        <>
          <p class="muted small">
            {t('Shift #{id} open', { id: shift.id })} · {t('Started {time}', { time: shopDateTime(shift.opened_at) })} ·{' '}
            {t('Float {amount}', { amount: money(shift.opening_float) })}
            {paidIn > 0 && ` · ${t('Paid in {amount}', { amount: money(paidIn) })}`}
            {paidOut > 0 && ` · ${t('Paid out {amount}', { amount: money(paidOut) })}`}
            {!blindClose && shift.expected_cash !== null && shift.expected_cash !== undefined && ` · ${t('Expected {expected}', { expected: money(shift.expected_cash) })}`}
          </p>
          <form class="search-bar" onSubmit={addMove}>
            <select value={moveType} onChange={(e) => setMoveType(e.currentTarget.value as 'in' | 'out')} aria-label={t('Shift cash direction')}>
              <option value="out">{t('Shift cash out')}</option>
              <option value="in">{t('Shift cash in')}</option>
            </select>
            <input
              inputMode="decimal"
              value={moveAmount}
              onInput={(e) => setMoveAmount(e.currentTarget.value)}
              placeholder={t('Movement amount')}
              aria-label={t('Movement amount')}
            />
            <input
              value={moveNote}
              onInput={(e) => setMoveNote(e.currentTarget.value)}
              placeholder={t('Shift cash note')}
              aria-label={t('Shift cash note')}
            />
            <button type="submit" disabled={busy || !moveAmount.trim()}>
              {t('Record shift move')}
            </button>
          </form>
          <form class="search-bar" onSubmit={closeCurrent}>
            <input
              inputMode="decimal"
              value={countedCash}
              onInput={(e) => setCountedCash(e.currentTarget.value)}
              placeholder={t('Shift counted cash')}
              aria-label={t('Shift counted cash')}
              required
            />
            <input
              value={varianceNote}
              onInput={(e) => setVarianceNote(e.currentTarget.value)}
              placeholder={t('Variance note (optional)')}
              aria-label={t('Variance note')}
            />
            <label class="check">
              <input type="checkbox" checked={blindClose} onChange={(e) => setBlindClose(e.currentTarget.checked)} /> {t('Blind')}
            </label>
            <button type="submit" class="primary" disabled={busy || !countedCash.trim()}>
              {busy ? <Spinner /> : t('Close shift')}
            </button>
          </form>
        </>
      )}
      {error && <p class="error" role="alert">{error}</p>}
      {history.length > 0 && (
        <details>
          <summary>{t('Recent shifts ({n})', { n: history.length })}</summary>
          <table>
            <thead>
              <tr>
                <th>{t('Shift')}</th>
                <th>{t('Opened')}</th>
                <th class="num">{t('Float')}</th>
                <th class="num">{t('Counted')}</th>
                <th class="num">{t('Variance')}</th>
              </tr>
            </thead>
            <tbody>
              {history.map((s) => (
                <tr key={s.id}>
                  <td>#{s.id}</td>
                  <td>{shopDateTime(s.opened_at)}</td>
                  <td class="num">{money(s.opening_float)}</td>
                  <td class="num">{s.counted_cash !== null && s.counted_cash !== undefined ? money(s.counted_cash) : '-'}</td>
                  <td class="num">{s.variance !== null && s.variance !== undefined ? money(s.variance) : '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}

/** End-of-day takings, the numbers a cashier counts the drawer against. */
export function Reports() {
  const [date, setDate] = useState(today());
  const [scope, setScope] = useState<'register' | 'all'>('register');
  const [data, setData] = useState<Summary | null>(null);
  // Here rather than in the count form, which unmounts while a recount reloads the numbers or the connection drops.
  const [float, setFloat] = useState('');
  const [counted, setCounted] = useState('');
  const [blind, setBlind] = useState(false);
  const [closedThisView, setClosedThisView] = useState(false);
  // Refused sales are missing from the numbers too, until someone retries or discards them.
  const unsent = pendingCount.value + failedCount.value;
  const [error, setError] = useState('');
  const [loads, setLoads] = useState(0);

  // A reload after a count keeps the old numbers up, so the forms and what was typed in them stay.
  useEffect(() => {
    setData(null);
    setClosedThisView(false);
  }, [date, scope]);
  useEffect(() => {
    if (!online.value) return;
    let current = true;
    setError('');
    api.summary(date, scope === 'register' ? (register.value?.id ?? '') : '').then(
      (d) => current && setData(d),
      (e) => current && setError(e instanceof NetworkError ? t('Reports need a connection.') : e.message),
    );
    return () => {
      current = false;
    };
  }, [date, scope, online.value, loads]);

  if (!online.value) return <main class="reports"><p class="muted">{t('Reports need a connection.')}</p></main>;

  const cash = data?.by_method.find((m) => m.method === 'cash');
  const moved = data ? data.totals.paid_in - data.totals.paid_out : 0;
  const scopeName = scope === 'register' ? (register.value?.name ?? '') : t('All registers');

  return (
    <main class="reports">
      <div class="search-bar">
        <input
          type="date"
          value={date}
          max={today()}
          onInput={(e) => {
            // max only marks a typed date invalid, and a drawer can't be closed for a day to come.
            const picked = e.currentTarget.value;
            setDate(picked > today() ? today() : picked);
            setFloat('');
            setCounted('');
          }}
          aria-label={t('Report date')}
        />
        <div class="toggle">
          <button class={scope === 'register' ? 'active' : ''} aria-pressed={scope === 'register'} onClick={() => setScope('register')}>
            {register.value?.name ?? t('This register')}
          </button>
          <button class={scope === 'all' ? 'active' : ''} aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
            {t('All registers')}
          </button>
        </div>
        <button onClick={() => window.print()} disabled={!data}>
          {t('Print')}
        </button>
        <button onClick={() => data && download(data, scopeName)} disabled={!data}>
          {t('Download CSV')}
        </button>
      </div>
      {scope === 'register' && register.value?.id && <ShiftPanel registerId={register.value.id} onChanged={() => setLoads((n) => n + 1)} />}
      {unsent > 0 && (
        <p class="warn">
          {tn("{n} sale on this device hasn't reached the shop yet, so it isn't in these numbers.", "{n} sales on this device haven't reached the shop yet, so they aren't in these numbers.", unsent)}
        </p>
      )}
      {error && <p class="error" role="alert">{error}</p>}
      {!data && !error && <Spinner />}
      {data && (
        <div class="report printable">
          <h2>
            {boot.value?.store.store_name} · {data.date}
          </h2>
          <p class="muted">{scopeName}</p>
          <div class="stats">
            <div>
              <span>{t('Transactions')}</span>
              <strong>{data.totals.orders}</strong>
            </div>
            <div>
              <span>{t('Items')}</span>
              <strong>{data.totals.items}</strong>
            </div>
            <div>
              <span>{t('Gross')}</span>
              <strong>{money(data.totals.gross)}</strong>
            </div>
            <div>
              <span>{t('Refunds')}</span>
              <strong>{money(data.totals.refunds)}</strong>
            </div>
            <div>
              <span>{t('Net')}</span>
              <strong>{money(data.totals.net)}</strong>
            </div>
            {data.totals.owed > 0 && (
              <div>
                <span>{t('Still owed')}</span>
                <strong>{money(data.totals.owed)}</strong>
              </div>
            )}
            {data.totals.repaid > 0 && (
              <div>
                <span>{t('Paid off earlier sales')}</span>
                <strong>{money(data.totals.repaid)}</strong>
              </div>
            )}
            {data.totals.web_refunds > 0 && (
              <div>
                <span>{t('Refunds on web orders')}</span>
                <strong>{money(data.totals.web_refunds)}</strong>
              </div>
            )}
            {data.totals.shipping > 0 && (
              <div>
                <span>{t('Delivery charges')}</span>
                <strong>{money(data.totals.shipping)}</strong>
              </div>
            )}
            {(data.totals.tips ?? 0) > 0 && (
              <div>
                <span>{t('Tips')}</span>
                <strong>{money(data.totals.tips!)}</strong>
              </div>
            )}
            {data.totals.cost !== undefined && (
              <>
                <div>
                  <span>{t('Cost of goods')}</span>
                  <strong>{money(data.totals.cost)}</strong>
                </div>
                <div>
                  <span>
                    {t('Profit')}
                    {data.totals.margin !== undefined
                      ? ` (${data.totals.margin.toFixed(1)}%)`
                      : data.totals.net > 0
                        ? ` (${Math.round((data.totals.profit! / data.totals.net) * 100)}%)`
                        : ''}
                  </span>
                  <strong>{money(data.totals.profit!)}</strong>
                </div>
                {data.totals.uncosted! > 0.5 * 10 ** -decimals() && (
                  <div>
                    <span>{t('Sold without a cost')}</span>
                    <strong>{money(data.totals.uncosted!)}</strong>
                  </div>
                )}
              </>
            )}
            {data.totals.paid_in > 0 && (
              <div>
                <span>{t('Cash paid in')}</span>
                <strong>{money(data.totals.paid_in)}</strong>
              </div>
            )}
            {data.totals.paid_out > 0 && (
              <div>
                <span>{t('Cash paid out')}</span>
                <strong>{money(data.totals.paid_out)}</strong>
              </div>
            )}
          </div>
          <table>
            <thead>
              <tr>
                <th>{t('Payment method')}</th>
                <th class="num">{t('Sales')}</th>
                <th class="num">{t('Refunds')}</th>
                <th class="num">{t('Net')}</th>
              </tr>
            </thead>
            <tbody>
              {data.by_method.map((m) => (
                <tr key={m.method}>
                  <td>{m.label}</td>
                  <td class="num">{money(m.sales)}</td>
                  <td class="num">{money(m.refunds)}</td>
                  <td class="num">{money(m.sales - m.refunds)}</td>
                </tr>
              ))}
              {data.by_method.length === 0 && (
                <tr>
                  <td colSpan={4} class="muted">
                    {t('No sales on this day.')}
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr>
                <td>{t('Tax collected')}</td>
                <td class="num">{money(data.totals.tax)}</td>
                <td />
                <td />
              </tr>
              <tr>
                <td>{t('Discounts given')}</td>
                <td class="num">{money(data.totals.discounts)}</td>
                <td />
                <td />
              </tr>
            </tfoot>
          </table>
          {data.by_tax && data.by_tax.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>{t('Tax rate')}</th>
                  <th class="num">{t('Rate')}</th>
                  <th class="num">{t('Net')}</th>
                  <th class="num">{t('Tax')}</th>
                  <th class="num">{t('Gross')}</th>
                </tr>
              </thead>
              <tbody>
                {data.by_tax.map((row) => (
                  <tr key={row.rate_id}>
                    <td>{row.label}</td>
                    <td class="num">{row.rate}%</td>
                    <td class="num">{money(row.net)}</td>
                    <td class="num">{money(row.tax)}</td>
                    <td class="num">{money(row.gross)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Breakdown head={[t('Product'), t('Sold')]} withCost={data.by_product.some((p) => p.cost !== undefined)} rows={data.by_product.map((p) => ({ key: p.key, name: p.name, count: p.qty, refunded: p.refunded, sales: p.sales, cost: p.cost, uncosted: p.uncosted }))} />
          <Breakdown head={[t('Cashier'), t('Transactions')]} rows={data.by_cashier.map((c) => ({ key: c.id, name: c.name, count: c.orders, sales: c.sales }))} />
          {(cash || data.cash_moves.length > 0) && (!blind || closedThisView) && (
            <p>
              {data.cash_moves.length > 0
                ? t('Cash expected in the drawer from sales and cash paid in and out:')
                : t('Cash expected in the drawer from sales:')}{' '}
              <strong>{money((cash ? cash.sales - cash.refunds : 0) + moved)}</strong> ({t('plus your opening float')}).
            </p>
          )}
          {data.cash_moves.map((m, i) => (
            <MoveLine key={i} m={m} />
          ))}
          {data.closes.map((c, i) => (
            <CloseLine key={i} c={c} blind={blind && !closedThisView} />
          ))}
          {scope === 'register' && data.date === today() && <CashMoveForm date={data.date} onSaved={() => setLoads((n) => n + 1)} />}
          {scope === 'register' && (
            <>
              <label class="check">
                <input
                  type="checkbox"
                  checked={blind}
                  onChange={(e) => {
                    setBlind(e.currentTarget.checked);
                    setClosedThisView(false);
                  }}
                />
                {t('Blind close (hide expected cash until counted)')}
              </label>
              <DrawerCount
                date={data.date}
                float={float}
                setFloat={setFloat}
                counted={counted}
                setCounted={setCounted}
                onSaved={() => {
                  setClosedThisView(true);
                  setLoads((n) => n + 1);
                }}
              />
            </>
          )}
        </div>
      )}
    </main>
  );
}
