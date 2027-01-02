import { useEffect, useRef, useState } from 'preact/hooks';
import { config } from '../api';
import { getKv, setKv } from '../db';
import { t } from '../i18n';
import { BrandMark } from '../icons';
import { signIn } from '../sync';
import { Spinner } from '../ui';

export function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const usernameEdited = useRef(false);

  // The device knows who was last here; typing a username is the slowest part
  // of starting a shift, and it is almost always the same person.
  useEffect(() => {
    let active = true;
    void getKv<string>('lastUser').then((u) => {
      if (active && !usernameEdited.current && u) setUsername(u);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await signIn(username.trim(), password);
      void setKv('lastUser', username.trim()).catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main class="login">
      <form onSubmit={submit}>
        <div class="login-brand">
          <BrandMark size={18} />
          <span class="brand-name">ShopTill</span>
          <span class="brand-ver">{config.version}</span>
        </div>
        <h1>{config.shopName}</h1>
        <p class="muted">{t('Sign in with your shop account.')}</p>
        <label>
          {t('Username or email')}
          <input value={username} onInput={(e) => { usernameEdited.current = true; setUsername(e.currentTarget.value); }} autocomplete="username" autofocus required />
        </label>
        <div class="field">
          <label for="login-password">{t('Password')}</label>
          <div class="password-field">
            <input
              id="login-password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onInput={(e) => setPassword(e.currentTarget.value)}
              autocomplete="current-password"
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? t('Hide characters') : t('Show characters')}
              aria-pressed={showPassword}
            >
              {showPassword ? t('Hide') : t('Show')}
            </button>
          </div>
        </div>
        {error && <p class="error" role="alert">{error}</p>}
        <button class="primary big" disabled={busy}>
          {busy ? <Spinner /> : t('Sign in')}
        </button>
      </form>
    </main>
  );
}
