"use client";

import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { memberRoles, type MemberRole } from '@/lib/invitation-roles';
import { can, type Role } from '@/lib/rbac';
import Section from './Section';

export default function InviteTeammate() {
  const [role, setRole] = useState<Role | null>(null);
  const [memberRole, setMemberRole] = useState<MemberRole>('viewer');
  const [email, setEmail] = useState('');
  const [link, setLink] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch('/api/auth/me').then((response) => response.ok ? response.json() : null)
      .then((session) => { if (session && !session.open) setRole(session.user.role); })
      .catch(() => {});
  }, []);

  if (!role || !can(role, 'users:write')) return null;

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setStatus('');
    setLink('');
    try {
      const response = await fetch('/api/invitations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, role: memberRole }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message || 'Invitation could not be created.');
      setLink(`${window.location.origin}/invite#${result.token}`);
      setStatus('Invitation created. Share this one-time link privately with your teammate. It expires in 24 hours.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Invitation could not be created.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Invite a teammate" description="Create a one-time link for a teammate to join this organization.">
      <form onSubmit={invite} className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1">
          Work email
          <input className="mono dash-input" type="email" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} />
        </label>
        <label className="grid gap-1">
          <span id="invited-member-role">Role</span>
          <select aria-labelledby="invited-member-role" className="mono dash-input" value={memberRole} onChange={(event) => setMemberRole(event.target.value as MemberRole)}>
            {memberRoles.filter((value) => value !== 'admin' || role === 'owner').map((value) => (
              <option key={value} value={value}>{value}</option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn btn-violet" disabled={busy}>{busy ? 'Creating…' : 'Create invitation'}</button>
      </form>
      {status && <p className="mt-3 text-sm" role="status">{status}</p>}
      {link && (
        <label className="mt-3 grid gap-1">
          Invitation link
          <input className="mono dash-input" readOnly value={link} onFocus={(event) => event.target.select()} />
        </label>
      )}
    </Section>
  );
}
