"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import Section from "@/components/Section";
import Badge from "@/components/Badge";
import { Kpi } from "@/components/Kpi";
import { fmtTime } from "@/components/SimpleTable";
import { StateNote, gatewayFetch } from "@/lib/useGateway";

type Status = "flagged" | "open" | "resumed" | "killed" | "expired";
type Trip = {
  id: string; run_id: string; rule: string; scope: "run" | "key"; status: Status; reason: string;
  evidence: Record<string, unknown>; snapshot: { requests: number; tokens: number; costUsd: number; costComplete: boolean };
  hit_count: number; tripped_at: string; decided_by: string | null; decided_at: string | null;
  mode: "alert_only" | "enforce"; expected_behavior: boolean | null;
};
type Session = { agent: string; branch: string | null; state: string; changed_files: unknown; counts: unknown; repository: string; repository_id: string; session_id: string };
type Detail = Trip & { session: Session | null };
type Mode = "off" | "alert_only" | "enforce";

const REFRESH_MS = 3000;
const RULES: Record<string, string> = {
  tool_loop: "Tool loop", repeat_request: "Repeated request", velocity: "Too many requests", token_burn: "Token burn",
  run_cost: "Run cost", run_length: "Run length", error_storm: "Error storm",
};
const MODES: Array<{ value: Mode; label: string; help: string }> = [
  { value: "off", label: "Off", help: "Runs are not watched." },
  { value: "alert_only", label: "Alert only", help: "Runaway runs are flagged. Nothing is blocked." },
  { value: "enforce", label: "Enforce", help: "Runaway runs are stopped until someone resumes or kills them." },
];
const small = { fontSize: 12, color: "var(--fg-3)" } as const;
const th = { padding: "8px 12px", textAlign: "left", fontWeight: 400, color: "var(--fg-4)", fontSize: 11.5, textTransform: "uppercase" } as const;
const td = { padding: "10px 12px", color: "var(--fg-2)", verticalAlign: "top" } as const;

const cost = (s: Trip["snapshot"]) => `$${(s.costUsd ?? 0).toFixed(4)}${s.costComplete === false ? " (incomplete)" : ""}`;

export default function AgentRunsPage() {
  const [trips, setTrips] = useState<Trip[] | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  // Local state instead of useGateway: a background refresh must not flash "Loading" or close the open row.
  const reload = useCallback(async () => {
    try {
      const [list, settings] = await Promise.all([
        gatewayFetch<Trip[]>("breaker/trips"),
        gatewayFetch<{ mode: Mode }>("breaker/settings"),
      ]);
      setTrips(list);
      setMode(settings.mode);
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    setOpenId(new URLSearchParams(window.location.search).get("trip"));
    reload();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);

  useEffect(() => {
    setDetail(null);
    if (!openId) return;
    let live = true;
    gatewayFetch<Detail>(`breaker/trips/${openId}`).then((d) => live && setDetail(d)).catch((e) => live && setActionError(e.message));
    return () => { live = false; };
  }, [openId]);

  async function act(run: () => Promise<unknown>, message?: string) {
    setBusy(true);
    setActionError(null);
    setFeedback("");
    try {
      await run();
      if (message) setFeedback(message);
    } catch (e: any) {
      setActionError(e.message);
    } finally {
      await reload();
      setBusy(false);
    }
  }

  function changeMode(next: Mode) {
    if (next === mode) return;
    if (next === "enforce" && !confirm("Enforce mode stops runaway runs. Requests from a stopped run are rejected until someone resumes it. Continue?")) return;
    act(() => gatewayFetch("breaker/settings", { method: "PATCH", body: JSON.stringify({ mode: next }) }));
  }

  function decide(trip: Trip, verb: "resume" | "kill") {
    if (verb === "kill" && !confirm("Kill this run? It stays blocked for 24 hours.")) return;
    act(() => gatewayFetch(`breaker/trips/${trip.id}/${verb}`, { method: "POST" }),
      verb === "resume" ? "Run resumed. The breaker released the block." : "Run killed. The gateway will block it for 24 hours.");
  }

  const count = (s: Status) => trips?.filter((t) => t.status === s).length ?? 0;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Section title="Breaker mode" description={MODES.find((m) => m.value === mode)?.help ?? "Loading the current mode."}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {MODES.map((m) => (
            <button key={m.value} className="btn" disabled={busy || mode === null} aria-pressed={mode === m.value}
              style={mode === m.value ? { borderColor: "var(--violet)", color: "var(--violet)" } : undefined}
              onClick={() => changeMode(m.value)}>
              {mode === m.value ? "● " : ""}{m.label}
            </button>
          ))}
        </div>
      </Section>

      <div className="card" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
        <Kpi label="Stopped now" value={count("open")} sub="waiting for a decision" accent={count("open") > 0} />
        <Kpi label="Flagged" value={count("flagged")} sub="would have been stopped" />
        <Kpi label="Resumed" value={count("resumed")} />
        <Kpi label="Killed" value={count("killed")} />
      </div>

      <Section title="Runaway runs" description="Runs that looped or ran away. Refreshes every few seconds. Click a row for the evidence."
        action={<button className="btn" onClick={reload}>Refresh</button>}>
        <StateNote loading={trips === null && !error} error={error} />
        {actionError && <div className="mono" role="alert" style={{ color: "var(--red)", fontSize: 13, marginBottom: 10 }}>{actionError}</div>}
        {feedback && <p role="status">{feedback}</p>}
        {trips?.length === 0 && <div className="mono" style={{ ...small, fontSize: 13 }}>No runaway runs detected.</div>}
        {trips && trips.length > 0 && (
          <div className="data-table-wrap">
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13.5 }}>
              <thead>
                <tr style={{ borderBottom: "1px solid var(--line-soft)" }}>
                  {["Run", "Why", "Usage", "Status", ""].map((h) => <th key={h} className="mono" style={th}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {trips.map((t) => (
                  <Fragment key={t.id}>
                    <tr style={{ borderBottom: "1px solid var(--line-soft)", cursor: "pointer" }} onClick={() => setOpenId(openId === t.id ? null : t.id)}>
                      <td style={{ ...td, width: 210 }}>
                        <button className="mono" aria-expanded={openId === t.id} style={{ background: "none", border: 0, padding: 0, color: "var(--fg)", cursor: "pointer", fontSize: 13 }}>
                          {openId === t.id ? "▾" : "▸"} {t.run_id.slice(0, 24)}
                        </button>
                        <div className="mono" style={small}>{fmtTime(t.tripped_at)}</div>
                      </td>
                      <td style={td}>
                        <div>{RULES[t.rule] ?? t.rule}{t.scope === "key" ? " (whole API key)" : ""}</div>
                        <div className="mono" style={small}>{t.reason.replace(" Resume or kill it on the Agent runs page.", "")}</div>
                      </td>
                      <td className="mono" style={{ ...td, width: 170, fontSize: 12.5 }}>
                        {t.snapshot.requests} requests<br />{(t.snapshot.tokens ?? 0).toLocaleString()} tokens<br />{cost(t.snapshot)}
                      </td>
                      <td style={{ ...td, width: 150 }}>
                        <Badge tone={t.status}>{t.status}</Badge>
                        {t.decided_by && <div className="mono" style={small}>by {t.decided_by}</div>}
                        {t.decided_at && <div className="mono" style={small}>{fmtTime(t.decided_at)}</div>}
                        {t.hit_count > 1 && <div className="mono" style={small}>blocked {t.hit_count - 1} more</div>}
                      </td>
                      <td style={{ ...td, width: 180 }} onClick={(e) => e.stopPropagation()}>
                        {t.status === "open" && (
                          <span style={{ display: "inline-flex", gap: 8 }}>
                            <button className="btn" disabled={busy} onClick={() => decide(t, "resume")}>Resume</button>
                            <button className="btn" disabled={busy} onClick={() => decide(t, "kill")}>Kill</button>
                          </span>
                        )}
                      </td>
                    </tr>
                    {openId === t.id && (
                      <tr>
                        <td colSpan={5} style={{ ...td, background: "var(--bg-2, transparent)" }}>
                          {detail?.id !== t.id ? <div className="mono" style={small}>Loading…</div> : (
                            <div style={{ display: "grid", gap: 10 }}>
                              <div>
                                {t.rule === "tool_loop" && typeof detail.evidence.count === "number" &&
                                  <p>The same tool call returned the same result {detail.evidence.count} times in a row.</p>}
                                {typeof detail.evidence.limit === "number" && <p>Observed {String(detail.evidence.value ?? detail.evidence.count)} · threshold at trip {detail.evidence.limit}</p>}
                                {t.mode === "alert_only" && <div className="dash-setup-actions">
                                  <span>{t.expected_behavior === null ? "Awaiting review" : t.expected_behavior ? "Expected behavior" : "Confirmed incident"}</span>
                                  {[true, false].map(expected => <button key={String(expected)} className="btn btn-sm" disabled={busy || t.expected_behavior === expected}
                                    onClick={() => act(() => gatewayFetch(`breaker/trips/${t.id}/review`, {
                                      method: "PATCH", body: JSON.stringify({ expected_behavior: expected }),
                                    }), "Review saved.")}>{expected ? "Mark expected" : "Confirm incident"}</button>)}
                                </div>}
                                <button className="btn btn-sm" onClick={() => navigator.clipboard.writeText(t.run_id)
                                  .then(() => setFeedback("Run ID copied.")).catch(() => setActionError("Clipboard unavailable."))}>Copy run ID</button>
                                {" "}<code style={{ overflowWrap: "anywhere" }}>{t.run_id}</code>
                              </div>
                              <div>
                                <div className="mono" style={{ ...small, textTransform: "uppercase" }}>Evidence (hashes and counts only)</div>
                                <pre className="mono" style={{ fontSize: 12, margin: "4px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{JSON.stringify(detail.evidence, null, 2)}</pre>
                              </div>
                              <div>
                                <div className="mono" style={{ ...small, textTransform: "uppercase" }}>Coding-agent session</div>
                                {detail.session ? (
                                  <div className="mono" style={{ fontSize: 12.5, marginTop: 4 }}>
                                    <Link className="dash-setup-link" href={`/agent-activity?repository=${detail.session.repository_id}&session=${encodeURIComponent(detail.session.session_id)}`}>
                                      {detail.session.agent} in {detail.session.repository}
                                    </Link>
                                    {detail.session.branch ? ` on ${detail.session.branch}` : ""} · {detail.session.state}
                                    <pre style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
                                      {JSON.stringify({ changed_files: detail.session.changed_files, counts: detail.session.counts }, null, 2)}
                                    </pre>
                                  </div>
                                ) : <div className="mono" style={{ ...small, marginTop: 4 }}>No synced CLI session for this run.</div>}
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  );
}
