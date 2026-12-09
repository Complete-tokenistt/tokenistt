"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useDashboard } from "@/components/DashboardShell";
import ChatbotEconomicsPanel from "@/components/ChatbotEconomicsPanel";

type Metric = { id: number; label: string; feature: string; value: number; unit: string };
const emptyForm = { label: "", feature: "", count: "", start: "", end: "" };

export default function UnitEconomicsPage() {
  const { notify } = useDashboard();
  const [metrics, setMetrics] = useState<Metric[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [form, setForm] = useState(emptyForm);

  async function loadMetrics(signal?: AbortSignal) {
    setLoading(true);
    setLoadError(false);
    try {
      const response = await fetch("/api/unit-economics", { signal });
      if (!response.ok) throw new Error("Could not load metrics");
      const data = await response.json();
      if (!Array.isArray(data.metrics)) throw new Error("Unexpected metric response");
      setMetrics(data.metrics);
    } catch {
      if (!signal?.aborted) setLoadError(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void loadMetrics(controller.signal);
    return () => controller.abort();
  }, []);

  async function defineMetric(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const count = Number(form.count);
    if (saving || !form.label.trim() || !Number.isSafeInteger(count) || count <= 0) return;
    setSaving(true);
    setSaveError("");
    try {
      const response = await fetch("/api/unit-economics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          metric_name: form.label.trim(),
          feature_tag: form.feature.trim(),
          metric_count: count,
          period_start: form.start,
          period_end: form.end,
        }),
      });
      if (!response.ok) throw new Error("Could not save metric");
      setForm(emptyForm);
      setFormOpen(false);
      notify("Outcome metric saved");
      await loadMetrics();
    } catch {
      setSaveError("The metric could not be saved. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <ChatbotEconomicsPanel />
      <section className="card" style={{ padding: 20 }}>
        <div className="dash-section-head">
          <div><h2>Outcome metrics</h2><p>Recorded workspace spending divided by an outcome count for the same period.</p></div>
          <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => setFormOpen(!formOpen)}>
            {formOpen ? "Close form" : "Define a metric"}
          </button>
        </div>
        {formOpen && <form onSubmit={defineMetric} className="dash-metric-form">
          <label>Outcome name<input className="dash-input" value={form.label} placeholder="Cost per signup" required onChange={event => setForm({ ...form, label: event.target.value })} /></label>
          <label>Feature label (optional)<input className="dash-input" value={form.feature} onChange={event => setForm({ ...form, feature: event.target.value })} /></label>
          <label>Outcome count<input className="dash-input" type="number" step="1" min="1" max="2147483647" value={form.count} required onChange={event => setForm({ ...form, count: event.target.value })} /></label>
          <label>Start date<input className="dash-input" type="date" value={form.start} max={form.end || undefined} required onChange={event => setForm({ ...form, start: event.target.value })} /></label>
          <label>End date<input className="dash-input" type="date" value={form.end} min={form.start || undefined} required onChange={event => setForm({ ...form, end: event.target.value })} /></label>
          <div><button type="submit" className="btn btn-primary btn-sm" disabled={saving}>{saving ? "Saving…" : "Save metric"}</button></div>
          {saveError && <p role="alert">{saveError}</p>}
        </form>}
        {loading ? <p role="status">Loading metrics…</p> : loadError ? (
          <div role="alert"><p>Outcome metrics are unavailable.</p><button className="btn btn-ghost btn-sm" onClick={() => void loadMetrics()}>Retry</button></div>
        ) : metrics.length === 0 ? <p>Define a metric to see how much each outcome costs.</p> : (
          <div className="integration-grid">{metrics.map(metric => (
            <article key={metric.id} className="card" style={{ padding: 16 }}>
              <h3>{metric.label}</h3><p>{metric.feature}</p><strong>{metric.unit}{Number(metric.value).toFixed(3)}</strong>
            </article>
          ))}</div>
        )}
      </section>
    </>
  );
}
