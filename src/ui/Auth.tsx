/**
 * Sign-in screen (issue #33). Shown when Firebase Auth is configured and
 * no account is signed in. Email/password and Google (redirect flow) are
 * offered, plus "Continue without an account" for local-only mode.
 *
 * A successful sign-in hands off to the account session, which opens that
 * account's collection; this screen never touches decks itself.
 */
import { useEffect, useState } from 'preact/hooks';
import { session } from './session';
import { useSession } from './state';
import { isValidEmail, passwordError } from '../core/accounts';
import { friendlyAuthError } from '../core/auth';
import { NavBar } from './components';

export function AuthScreen() {
  const snap = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [error, setError] = useState<string | null>(snap.authError);
  const [busy, setBusy] = useState(false);
  const [known, setKnown] = useState<{ uid: string; email: string | null }[]>([]);

  useEffect(() => {
    void session.getKnownAccounts().then(setKnown);
  }, []);

  async function submit(e: Event) {
    e.preventDefault();
    if (!isValidEmail(email)) {
      setError('Enter a valid email address.');
      return;
    }
    const pwErr = passwordError(password);
    if (pwErr) {
      setError(pwErr);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (mode === 'signin') await session.signInWithEmail(email, password);
      else await session.signUpWithEmail(email, password);
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  async function google() {
    setBusy(true);
    setError(null);
    try {
      // On success the page navigates to Google and back; busy stays set until then.
      await session.signInWithGoogle();
    } catch (err) {
      setError(friendlyAuthError(err));
      setBusy(false);
    }
  }

  const knownWithEmail = known.filter((a) => a.email);
  return (
    <div class="screen">
      <NavBar title="Sign in" add={false} />
      <div class="content">
        <p class="muted" style="font-size:15px;line-height:1.5">
          Sign in to keep your collection under your account. Your decks stay on this device until sync
          arrives; signing in just separates them per account.
        </p>
        <form
          onSubmit={submit}
          style="display:flex;flex-direction:column;gap:12px;margin:16px 0"
        >
          <label class="field">
            <span>Email</span>
            <input
              type="email"
              autoComplete="email"
              value={email}
              disabled={busy}
              onInput={(e) => {
                setEmail((e.target as HTMLInputElement).value);
                setError(null);
              }}
            />
          </label>
          <label class="field">
            <span>Password</span>
            <input
              type="password"
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
              value={password}
              disabled={busy}
              onInput={(e) => {
                setPassword((e.target as HTMLInputElement).value);
                setError(null);
              }}
            />
          </label>
          {error && (
            <p role="alert" style="color:var(--danger);font-size:14px;margin:0">
              {error}
            </p>
          )}
          <button type="submit" class="btn primary block" disabled={busy}>
            {busy ? 'Please wait…' : mode === 'signin' ? 'Sign in' : 'Create account'}
          </button>
          <button
            type="button"
            class="btn block"
            disabled={busy}
            onClick={() => setMode(mode === 'signin' ? 'signup' : 'signin')}
          >
            {mode === 'signin' ? 'No account yet? Create one' : 'Already have an account? Sign in'}
          </button>
          <button type="button" class="btn block" disabled={busy} onClick={() => void google()}>
            Continue with Google
          </button>
        </form>
        {knownWithEmail.length > 0 && (
          <>
            <div class="group-title">Previously signed in on this device</div>
            <div class="group">
              {knownWithEmail.map((a) => (
                <button
                  key={a.uid}
                  class="row"
                  type="button"
                  onClick={() => {
                    setEmail(a.email!);
                    setMode('signin');
                  }}
                >
                  <div class="grow">{a.email}</div>
                </button>
              ))}
            </div>
          </>
        )}
        <button type="button" class="text-btn" disabled={busy} onClick={() => void session.continueLocally()}>
          Continue without an account
        </button>
        <p class="hint-text">
          Without an account your decks stay only in this browser. If you signed in before on this
          device, your decks are in that account — sign in to see them.
        </p>
      </div>
    </div>
  );
}
