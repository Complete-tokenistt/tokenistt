"use client";

import { useEffect, useState } from "react";
import Section from "@/components/Section";
import { CHATBOT_PRESETS, type ChatbotEconomics, type ChatbotPreset } from "@/lib/chatbot-economics";

const currency = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6,
});

export default function ChatbotEconomicsPanel() {
  const [selected, setSelected] = useState<ChatbotPreset>(CHATBOT_PRESETS[0].id);
  const [data, setData] = useState<{ chatbots: ChatbotEconomics[]; updatedAt: string } | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch("/api/unit-economics?view=chatbots", { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Chatbot economics could not be loaded");
        const snapshot = await response.json();
        if (!controller.signal.aborted) {
          setData(snapshot);
          setError(false);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 15_000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  const metric = data?.chatbots.find(item => item.id === selected);

  return (
    <Section
      title="Chatbot economics"
      description="Completed gateway requests over the last 30 days. Refreshes every 15 seconds."
      className="dash-chatbot-economics"
      action={<label>Chatbot <select className="dash-select" value={selected} onChange={event => setSelected(event.target.value as ChatbotPreset)}>
        {CHATBOT_PRESETS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label>}
    >
      {!data && !error && <p role="status">Loading chatbot activity…</p>}
      {error && <p role="status">{data ? "Could not refresh. Showing the last successful update." : "Chatbot activity is unavailable. Retrying automatically."}</p>}
      {metric && data && <>
        <dl className="dash-setup-results">
          <div><dt>Cost per successful request</dt><dd>{metric.costPerReply === null ? "—" : currency.format(metric.costPerReply)}</dd></div>
          <div><dt>Recorded spend on completed requests</dt><dd>{metric.priced ? currency.format(metric.spend) : "—"}</dd></div>
          <div><dt>Successful requests</dt><dd>{metric.completed.toLocaleString()}</dd></div>
          <div><dt>Requests with pricing</dt><dd>{metric.priced.toLocaleString()}</dd></div>
        </dl>
        {metric.completed === 0 ? (
          <p className="muted">No completed requests for this chatbot. Tag gateway calls with <code>x-tokenistt-project: {selected}</code> to attribute them here.</p>
        ) : metric.priced < metric.completed && (
          <p className="muted">The average excludes requests without pricing.</p>
        )}
        <small className="muted">Updated {new Date(data.updatedAt).toLocaleTimeString()}</small>
      </>}
    </Section>
  );
}
