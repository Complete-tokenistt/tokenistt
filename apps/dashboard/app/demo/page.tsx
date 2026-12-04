"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import Section from "@/components/Section";
import Badge from "@/components/Badge";
import { gatewayFetch } from "@/lib/useGateway";

type Event = { type: string; agent?: string; run?: string; trip?: string; message: string; turn?: number };
type Trip = { evidence: { count?: number; limit?: number }; snapshot: { costUsd: number; costComplete: boolean } };

export default function DemoPage() {
  const [events, setEvents] = useState<Event[]>([]);
  const [trip, setTrip] = useState<Trip | null>(null);
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const blocked = events.find(event => event.type === "blocked");

  async function start() {
    const run = new AbortController();
    active.current = run;
    setEvents([]);
    setTrip(null);
    setError("");
    setDecision("");
    setBusy(true);
    let tripId: string | undefined;
    try {
      const response = await fetch("/api/breaker-demo", { method: "POST", signal: run.signal });
      if (!response.ok || !response.body) throw new Error((await response.json().catch(() => null))?.error ?? "Could not start the demo.");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = (buffer + value).split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const event: Event = JSON.parse(line);
          if (event.type === "error") throw new Error(event.message);
          setEvents(current => [...current, event]);
          if (event.trip) tripId = event.trip;
        }
      }
      if (tripId) setTrip(await gatewayFetch<Trip>(`breaker/trips/${tripId}`, { signal: run.signal }));
    } catch (failure) {
      if (!run.signal.aborted) setError(failure instanceof Error ? failure.message : "Demo failed.");
    } finally {
      run.abort();
      setBusy(false);
    }
  }

  async function decide(action: "resume" | "kill") {
    if (!blocked?.trip) return;
    setActionBusy(true);
    setError("");
    try {
      await gatewayFetch(`breaker/trips/${blocked.trip}/${action}`, { method: "POST" });
      setDecision(action);
      setEvents(current => [...current, { type: "decision", agent: "stuck", message: action === "resume"
        ? "Run resumed. The breaker released the block."
        : "Run killed. The gateway will block it for 24 hours." }]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Decision failed.");
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div className="dash-setup">
      <Section title="Runaway agent demo" description="Two simulated agents share one key. Watch the gateway stop the loop while the healthy run keeps working."
        action={<button className="btn btn-primary" disabled={busy || actionBusy} onClick={start}>{busy ? "Demo running…" : "Run breaker demo"}</button>}>
        <p>Model responses and token counts are simulated. Breaker decisions come from the local gateway.</p>
        {error && <p className="dash-setup-error" role="alert">{error}</p>}
        <div className="dash-walkthrough-grid" style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))" }}>
          {["healthy", "stuck"].map(agent => {
            const steps = events.filter(event => event.agent === agent);
            const turns = steps.filter(event => event.type === "turn").length;
            const finished = steps.some(event => event.type === "finished");
            const status = agent === "stuck" && blocked
              ? decision === "resume" ? "Resumed" : decision === "kill" ? "Killed" : "Blocked"
              : finished ? "Completed" : turns > 0 ? "Running" : "Ready";
            return <article className="card" key={agent}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <h3>{agent === "healthy" ? "Healthy run" : "Stuck run"}</h3>
                <Badge tone={status === "Blocked" || status === "Killed" ? "critical" : finished ? "ok" : "neutral"}>{status}</Badge>
              </div>
              <p>{turns} completed requests{agent === "stuck" && ` · ${steps.filter(event => event.type === "blocked").length} blocked`}</p>
              {agent === "stuck" && trip && <p>
                {trip.evidence.count != null && `${trip.evidence.count} repeated results (limit ${trip.evidence.limit ?? "unknown"}). `}
                Spend before trip: {trip.snapshot.costComplete ? `$${trip.snapshot.costUsd.toFixed(4)} (simulated)` : "Unavailable (unpriced demo model)"}
              </p>}
              {steps.length === 0 && <p>Waiting for the first request.</p>}
              <ol>{steps.map((step, index) => {
                const afterTrip = agent === "healthy" && blocked && events.indexOf(step) > events.indexOf(blocked);
                return <li key={index} style={{ marginBottom: 5 }}>
                  {step.type === "turn" && `Request ${step.turn}${afterTrip ? " · after block" : ""} · `}
                  {step.type === "blocked"
                    ? <strong>{step.message.replace(" Resume or kill it on the Agent runs page.", "")}</strong>
                    : step.message}
                </li>;
              })}</ol>
            </article>;
          })}
        </div>
        <div className="dash-setup-actions">
          {blocked?.trip && !decision && <>
            <button className="btn" disabled={actionBusy} onClick={() => decide("resume")}>Resume stuck run</button>
            <button className="btn" disabled={actionBusy} onClick={() => decide("kill")}>Kill stuck run</button>
          </>}
          <Link className="btn btn-ghost" href={blocked?.trip ? `/runs?trip=${blocked.trip}` : "/runs"}>Flagged runs</Link>
          <Link className="btn btn-ghost" href="/onboarding">Connect your tool</Link>
        </div>
        <span className="sr-only" aria-live="polite">{events.findLast(event => event.type !== "turn")?.message}</span>
      </Section>
    </div>
  );
}
