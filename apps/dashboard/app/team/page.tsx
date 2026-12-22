"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import Section from "@/components/Section";
import StatCard from "@/components/StatCard";
import TeamMemberTable from "@/components/TeamMemberTable";
import InviteTeammate from "@/components/InviteTeammate";
import Badge from "@/components/Badge";
import { fmtNumber, fmtUsd, MODEL_COLORS, MODEL_LABELS, TIER_TONE, TIER_LABEL } from "@/lib/format";
import type { TeamView } from "@/lib/types";

const PAGE_SIZE = 50;

export default function TeamPage() {
  const [team, setTeam] = useState<TeamView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setError(null);
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ search, offset: String(offset), limit: String(PAGE_SIZE) });
        const response = await fetch(`/api/team?${params}`, { cache: "no-store", signal: request.signal });
        if (!response.ok) throw new Error("Couldn't load team usage.");
        const data = await response.json() as TeamView;
        if (!request.signal.aborted) setTeam(data);
      } catch (failure) {
        if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : "Couldn't load team usage.");
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    }, 200);
    return () => { clearTimeout(timer); request.abort(); };
  }, [search, offset, refresh]);

  return (
    <div className="space-y-6">
      <InviteTeammate />
      {team && <>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard label="Organization spend (MTD)" value={fmtUsd(team.teamSpendUsd)} sub={team.period} accent="brand" />
          <StatCard label="Tokens (MTD)" value={fmtNumber(team.teamTokens)} sub={`${fmtNumber(team.teamCalls)} successful requests`} accent="brand" />
          <StatCard label="Daily spend" value={fmtUsd(team.dailySpendUsd)} sub="All organization usage today" accent="emerald" />
          <StatCard label="Registered members" value={fmtNumber(team.registeredMembers)} sub="Organization accounts" accent="brand" />
        </div>
        <div className="dash-setup-actions">
          <Link className="btn btn-ghost btn-sm" href="/budgets">Manage budgets</Link>
          <Link className="btn btn-ghost btn-sm" href="/alerts">View alerts</Link>
        </div>
      </>}
      <Section title="Member and application usage" description="Monthly tokens and recorded costs by employee or application actor." action={<button className="btn btn-ghost btn-sm" type="button" onClick={() => setRefresh(value => value + 1)} disabled={loading}>Refresh</button>}>
        <label className="dash-setup-field">Search name or email
          <input className="dash-input" type="search" value={search} onChange={event => { setSearch(event.target.value); setOffset(0); }} />
        </label>
        {loading && <p role="status">Loading usage…</p>}
        {error && <p role="alert">{error}</p>}
        {!loading && !error && team && <>
          <TeamMemberTable data={team.members} />
          <div className="dash-setup-actions">
            <span>{team.totalMembers ? `${fmtNumber(team.offset + 1)}–${fmtNumber(team.offset + team.members.length)} of ${fmtNumber(team.totalMembers)}` : "No matching members"}</span>
            <button type="button" className="btn btn-ghost btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Previous</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={offset + PAGE_SIZE >= team.totalMembers} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</button>
          </div>
        </>}
      </Section>
      {team && <Section title="Model usage breakdown" description="Recorded costs across the whole organization this month.">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {team.modelUsage.length === 0 && <p>No model usage recorded this month.</p>}
          {team.modelUsage.map(model => (
            <div key={model.model} className="card p-3" style={{ background: "var(--bg-2)", borderColor: "var(--line-soft)", borderLeft: `4px solid ${MODEL_COLORS[model.model] || "var(--violet)"}` }}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{MODEL_LABELS[model.model] ?? model.label}</span>
                <Badge tone={TIER_TONE[model.tier] || "neutral"}>{TIER_LABEL[model.tier] || model.tier}</Badge>
              </div>
              <div className="mt-1 text-lg font-semibold mono tabular-nums">{fmtUsd(model.spendUsd)}</div>
              <div className="text-xs mono">{model.sharePct.toFixed(1)}% of spend</div>
            </div>
          ))}
        </div>
      </Section>}
    </div>
  );
}
