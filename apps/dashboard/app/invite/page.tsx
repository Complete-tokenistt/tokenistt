"use client";

import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';

export default function AcceptInvitePage() {
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [complete, setComplete] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    setToken(window.location.hash.slice(1));
    setReady(true);
  }, []);

  async function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/auth/accept-invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message || 'Invitation could not be accepted.');
      window.history.replaceState(null, '', '/invite');
      setComplete(true);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Invitation could not be accepted.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen place-items-center p-4">
      <section className="card w-full max-w-md space-y-4 p-6">
        <h1 className="text-xl font-semibold">Join your team on Tokenistt</h1>
        {complete ? <p>Account created. <Link className="underline" href="/login">Sign in with your invited email.</Link></p>
          : ready && !token ? <p>Open the invitation link your organization sent you.</p>
          : ready && (
            <form className="grid gap-3" onSubmit={accept}>
              <label className="grid gap-1">
                Create a password
                <input className="mono dash-input" type="password" autoComplete="new-password" minLength={12} maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} required />
              </label>
              <p className="text-sm">Use 12–128 characters. Sign in with the email address your teammate invited.</p>
              <button className="btn btn-violet" type="submit" disabled={busy}>{busy ? 'Creating account…' : 'Accept invitation'}</button>
            </form>
          )}
        {message && <p role="alert">{message}</p>}
      </section>
    </main>
  );
}
