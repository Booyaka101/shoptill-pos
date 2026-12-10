import { useEffect, useState } from 'preact/hooks';
import { config } from '../api';
import { t } from '../i18n';
import { money, setCurrency } from '../money';
import { subscribeCustomerDisplay, type CustomerDisplayPayload } from '../state';

/** Read-only customer-facing 2nd display rendered when `?display=customer` is in the URL. */
export function CustomerDisplay() {
  const [state, setState] = useState<CustomerDisplayPayload>({ type: 'idle', storeName: config.shopName });

  useEffect(() => {
    return subscribeCustomerDisplay((payload) => {
      if (payload.currency) setCurrency(payload.currency);
      setState(payload);
    });
  }, []);

  const lines = state.lines ?? [];
  const storeName = state.storeName || config.shopName;

  return (
    <main class="customer-display" dir={document.documentElement.dir === 'rtl' ? 'rtl' : 'ltr'}>
      <section class="customer-display-panel">
        <h1>{storeName}</h1>
        {lines.length === 0 ? (
          <p class="muted">{t('Welcome! Ready for the next customer.')}</p>
        ) : (
          <ul class="lines">
            {lines.map((l, i) => (
              <li key={i} class="line">
                <span class="qty">{l.qty}×</span>
                <span class="desc">
                  {l.name}
                  {l.discount > 0 && <small class="saving">−{money(l.discount)}</small>}
                </span>
                <span class="amount">{money(l.total)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section class="customer-display-panel">
        <dl class="totals">
          <dt>{t('Subtotal')}</dt>
          <dd>{money(state.subtotal ?? 0)}</dd>
          {(state.discount ?? 0) > 0 && (
            <>
              <dt>{t('Discounts')}</dt>
              <dd>−{money(state.discount ?? 0)}</dd>
            </>
          )}
          {(state.tax ?? 0) > 0 && (
            <>
              <dt>{t('Tax')}</dt>
              <dd>{money(state.tax ?? 0)}</dd>
            </>
          )}
        </dl>
        <div class="due">
          <span>{state.type === 'checkout' ? t('Due') : t('Total')}</span>
          <strong class="customer-display-total">{money(state.due ?? state.total ?? 0)}</strong>
        </div>
        {state.type === 'receipt' && (
          <div class="change">
            {(state.change ?? 0) > 0 ? (
              <p>
                {t('Change')} <strong>{money(state.change ?? 0)}</strong>
              </p>
            ) : (
              <p>
                <strong>{t('Thank you!')}</strong>
              </p>
            )}
          </div>
        )}
      </section>
    </main>
  );
}
