import { useEffect, useState } from 'preact/hooks';
import { api, type Address, type Customer, type CustomerProfile, type OrderSummary, type ShipTo } from '../api';
import { db } from '../db';
import { hasCjk, normalizeSearch, t, tn } from '../i18n';
import { money } from '../money';
import { boot, cart, online, queue } from '../state';
import { shopDate } from '../time';
import { pollToPack } from '../sync';
import { Modal, Spinner } from '../ui';
import { OrderDetail, STATUSES } from './orders';

const label = (c: Customer) => `${c.first_name} ${c.last_name}`.trim() || c.email;

export const noAddress = (): Address => ({ address_1: '', address_2: '', city: '', postcode: '', state: '', country: '' });

/** An address as printed, a line each, leaving out what is empty. */
export function addressLines(a: Partial<ShipTo>) {
  const country = a.country ? boot.value?.countries?.[a.country] ?? a.country : '';
  const town = [a.city, a.state, a.postcode].filter(Boolean).join(' ');
  return [`${a.first_name ?? ''} ${a.last_name ?? ''}`.trim(), a.company, a.address_1, a.address_2, town, country, a.phone].filter((l): l is string => !!l);
}

/** Customers used on this till before, so a regular can still be picked offline. */
async function searchCached(q: string) {
  const needle = normalizeSearch(q);
  const digits = q.replace(/[^\d+]/g, '');
  const all = await (await db()).getAll('customers');
  return all
    .filter((c) => {
      if ([label(c), c.company ?? '', c.tax_id ?? '', c.email].some((v) => normalizeSearch(v).includes(needle))) return true;
      if (digits.length >= 2 && c.phone.replace(/[^\d+]/g, '').includes(digits)) return true;
      return c.phone.toLowerCase().includes(q.trim().toLowerCase());
    })
    .slice(0, 20);
}

/** Where a delivery to a customer goes, until the cashier changes it. */
export function shipToFor(c: Customer | null): ShipTo {
  const address = c?.address?.address_1 ? c.address : noAddress();
  return {
    ...address,
    first_name: c?.first_name ?? '',
    last_name: c?.last_name ?? '',
    company: c?.company ?? '',
    phone: c?.phone ?? '',
    country: address.country || boot.value?.base_country || '',
  };
}

async function choose(c: Customer | null) {
  const { customer, fulfil, taxExempt } = cart.value;
  // A delivery filled in from the last customer's details, and not changed since, goes to this one.
  const moved = fulfil?.how === 'deliver' && JSON.stringify(fulfil.to) === JSON.stringify(shipToFor(customer));
  let nextExempt = taxExempt;
  if (c?.is_vat_exempt) {
    nextExempt = taxExempt?.exempt ? taxExempt : { exempt: true };
  } else if (customer?.is_vat_exempt && !taxExempt?.reason && !taxExempt?.certificate) {
    nextExempt = undefined;
  }
  cart.value = { ...cart.value, customer: c, fulfil: moved ? { how: 'deliver', to: shipToFor(c) } : fulfil, taxExempt: nextExempt };
  if (c) await (await db()).put('customers', c);
}

export function AddressFields({ value, onInput, countries, required = false }: { value: Address; onInput: (a: Address) => void; countries?: string[]; required?: boolean }) {
  const names = boot.value?.countries ?? {};
  const states = value.country ? boot.value?.states?.[value.country] : undefined;
  const stateEntries = states ? Object.entries(states) : [];
  const field = (k: keyof Address, title: string) => (
    <label>
      {title}
      <input value={value[k]} onInput={(e) => onInput({ ...value, [k]: e.currentTarget.value })} required={required && (k === 'address_1' || k === 'city')} />
    </label>
  );
  return (
    <>
      {field('address_1', 'Street')}
      {field('address_2', 'Street, line 2')}
      <div class="inline">
        {field('city', 'Town or city')}
        {field('postcode', 'Postcode')}
      </div>
      <div class="inline">
        {stateEntries.length > 0 ? (
          <label>
            County or state
            <select value={value.state} onChange={(e) => onInput({ ...value, state: e.currentTarget.value })}>
              <option value="">Choose</option>
              {value.state && !states?.[value.state] && <option value={value.state}>{value.state}</option>}
              {stateEntries.map(([code, title]) => (
                <option key={code} value={code}>
                  {title}
                </option>
              ))}
            </select>
          </label>
        ) : (
          field('state', 'County or state')
        )}
        <label>
          Country
          <select value={value.country} onChange={(e) => onInput({ ...value, country: e.currentTarget.value, state: '' })} required={required}>
            <option value="">Choose</option>
            {(countries ?? Object.keys(names)).map((code) => (
              <option key={code} value={code}>
                {names[code] ?? code}
              </option>
            ))}
          </select>
        </label>
      </div>
    </>
  );
}

type CustomerFields = Omit<Customer, 'id' | 'address'> & { address: Address };

function CustomerForm({ initial, action, onSave, lockEmail = false }: { initial: CustomerFields; action: string; onSave: (f: CustomerFields) => Promise<void>; lockEmail?: boolean }) {
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const maySetExempt = !!(boot.value?.caps?.exempt_tax || boot.value?.user.can_edit_users);
  const field = (k: 'first_name' | 'last_name' | 'company' | 'email' | 'phone' | 'tax_id', title: string, type = 'text') => (
    <label>
      {title}
      <input
        type={type}
        value={form[k] ?? ''}
        onInput={(e) => setForm({ ...form, [k]: e.currentTarget.value })}
        required={k === 'email'}
        readOnly={k === 'email' && lockEmail}
        title={k === 'email' && lockEmail ? "Only staff who can edit users can change a customer's email" : undefined}
        autofocus={k === 'first_name'}
      />
    </label>
  );
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSave(form);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="form" onSubmit={submit}>
      <div class="inline">
        {field('first_name', 'First name')}
        {field('last_name', 'Last name')}
      </div>
      {field('company', 'Company')}
      {field('email', 'Email', 'email')}
      {field('phone', 'Phone', 'tel')}
      {field('tax_id', 'Tax ID')}
      {maySetExempt ? (
        <label class="check">
          <input type="checkbox" checked={!!form.is_vat_exempt} onChange={(e) => setForm({ ...form, is_vat_exempt: e.currentTarget.checked })} />
          Tax exempt
        </label>
      ) : (
        form.is_vat_exempt && <p class="muted small"><span class="badge">Tax exempt</span></p>
      )}
      <details open={!!initial.address.address_1}>
        <summary>Address</summary>
        <AddressFields value={form.address} onInput={(address) => setForm({ ...form, address })} />
      </details>
      {error && <p class="error" role="alert">{error}</p>}
      <button class="primary" disabled={busy}>
        {busy ? <Spinner /> : action}
      </button>
    </form>
  );
}

function CreateCustomer({ initial, onDone }: { initial: string; onDone: () => void }) {
  // Whatever was searched for is most likely the new customer's name, email or phone.
  const [first = '', ...rest] = /[@\d]/.test(initial) ? [] : initial.trim().split(/\s+/);
  const fields: CustomerFields = {
    first_name: first,
    last_name: rest.join(' '),
    company: '',
    email: initial.includes('@') ? initial : '',
    phone: /^\+?[\d\s().-]+$/.test(initial) ? initial : '',
    tax_id: '',
    is_vat_exempt: false,
    address: noAddress(),
  };
  return (
    <CustomerForm
      initial={fields}
      action="Create customer"
      onSave={async (f) => {
        await choose(await api.createCustomer(f));
        onDone();
      }}
    />
  );
}

/** What the shop knows of a customer: their details, what they have bought, and sales on this till still to sync. */
function CustomerDetail({ customer, onClose }: { customer: Customer; onClose: () => void }) {
  const [profile, setProfile] = useState<CustomerProfile | null>(null);
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const unsynced = queue.value.filter((q) => q.payload.customer_id === customer.id);
  const load = () => {
    setError('');
    Promise.all([api.customer(customer.id), api.orders('', 1, 'all', '', customer.id)]).then(
      ([p, o]) => (setProfile(p), setOrders(o.orders.slice(0, 5))),
      (e) => setError(e.message),
    );
  };
  useEffect(() => {
    if (online.value) load();
  }, [customer.id, online.value]);
  const shown = profile ?? customer;

  if (editing) {
    const { first_name, last_name, company, email, phone, tax_id, is_vat_exempt } = shown;
    return (
      <Modal key="edit" title={`Edit ${label(shown)}`} onClose={() => setEditing(false)}>
        <CustomerForm
          initial={{ first_name, last_name, company: company ?? '', email, phone, tax_id: tax_id ?? '', is_vat_exempt: !!is_vat_exempt, address: shown.address ?? noAddress() }}
          action="Save"
          lockEmail={!boot.value?.user.can_edit_users}
          onSave={async (f) => {
            const saved = await api.updateCustomer(shown.id, f);
            setProfile(saved);
            const { order_count, total_spent, ...details } = saved;
            if (cart.value.customer?.id === saved.id) await choose(details);
            setEditing(false);
          }}
        />
      </Modal>
    );
  }

  return (
    <Modal
      title={label(shown)}
      onClose={onClose}
      footer={
        <button disabled={!profile} onClick={() => setEditing(true)}>
          Edit
        </button>
      }
    >
      <div class="fulfilment">
        <p>{[shown.email, shown.tax_id ? `Tax ID: ${shown.tax_id}` : '', ...addressLines({ ...shown.address, company: shown.company, phone: shown.phone })].filter(Boolean).join('\n')}</p>
        {shown.is_vat_exempt && <span class="badge">Tax exempt</span>}
      </div>
      {error && <p class="error" role="alert">{error}</p>}
      {!online.value ? (
        <p class="muted">Order history and changes need a connection.</p>
      ) : (
        !profile && !error && <Spinner />
      )}
      {profile && (
        <p>
          {tn('{count} order', '{count} orders', profile.order_count)}, {t('{amount} spent in all.', { amount: money(profile.total_spent) })}
        </p>
      )}
      <ul class="order-list">
        {orders.map((o) => (
          <li key={o.id}>
            <button class="row-button grow" onClick={() => setOpen(o.id)}>
              <strong>#{o.number}</strong>
              <span class="muted">{o.date ? shopDate(o.date) : ''}</span>
              <span class={`status ${o.status}`}>{STATUSES[o.status] ?? o.status}</span>
              <strong class="num">{money(o.total)}</strong>
            </button>
          </li>
        ))}
      </ul>
      {unsynced.length > 0 && (
        <p class="muted small">
          {tn('{count} sale on this till still to sync', '{count} sales on this till still to sync', unsynced.length)}, {t('{amount} in all.', { amount: money(unsynced.reduce((s, q) => s + q.receipt.total, 0)) })}
        </p>
      )}
      {open !== null && <OrderDetail id={open} onClose={() => (setOpen(null), load(), void pollToPack().catch(() => {}))} />}
    </Modal>
  );
}

export function CustomerPicker({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Customer[]>([]);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState(false);
  const current = cart.value.customer;
  const minLen = hasCjk(q.trim()) ? 1 : 2;

  useEffect(() => {
    if (q.trim().length < minLen) {
      setResults([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setBusy(true);
      try {
        const found = online.value ? await api.customers(q.trim()).catch(() => searchCached(q.trim())) : await searchCached(q.trim());
        if (!cancelled) setResults(found);
      } finally {
        if (!cancelled) setBusy(false);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setBusy(false);
    };
  }, [q, minLen]);

  if (creating) {
    return (
      <Modal key="new" title={t('New customer')} onClose={onClose}>
        {online.value ? <CreateCustomer initial={q} onDone={onClose} /> : <p class="muted">{t('Creating a customer needs a connection.')}</p>}
      </Modal>
    );
  }
  if (viewing && current) return <CustomerDetail key="detail" customer={current} onClose={() => setViewing(false)} />;

  return (
    <Modal title={t('Customer')} onClose={onClose}>
      {current && (
        <div class="row-button">
          <span class="grow">
            <strong>{label(current)}</strong> <span class="muted">{current.email}</span>
            {current.is_vat_exempt && <span class="badge">{t('Tax exempt')}</span>}
          </span>
          <button class="link" onClick={() => setViewing(true)}>
            {t('Details')}
          </button>
          <button
            class="link"
            onClick={() => {
              void choose(null);
              onClose();
            }}
          >
            {t('Remove')}
          </button>
        </div>
      )}
      <div class="search-bar">
        <input type="search" value={q} onInput={(e) => setQ(e.currentTarget.value)} placeholder={t('Name, email or phone')} autofocus aria-label={t('Search customers')} data-scan />
        {busy && <Spinner />}
      </div>
      {!online.value && <p class="muted small">{t('Offline: searching customers used on this till.')}</p>}
      <div class="variation-list">
        {results.map((c) => (
          <button
            key={c.id}
            class="row-button customer-row"
            onClick={() => {
              void choose(c);
              onClose();
            }}
          >
            <strong>
              {label(c)}
              {c.is_vat_exempt && <span class="badge">{t('Tax exempt')}</span>}
            </strong>
            <span class="muted small">{[c.company, c.email, c.phone, c.tax_id].filter(Boolean).join(' · ')}</span>
          </button>
        ))}
        {q.trim().length >= minLen && !busy && results.length === 0 && <p class="muted">{t('No customers found.')}</p>}
      </div>
      <button onClick={() => setCreating(true)}>{t('+ New customer')}</button>
    </Modal>
  );
}
