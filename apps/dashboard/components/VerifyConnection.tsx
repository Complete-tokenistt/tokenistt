"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { gatewayFetch, useGateway } from "@/lib/useGateway";

type Key = { id: string; name: string; key_prefix: string; status: string };
type RequestRow = {
  request_id: string; model: string; status: string; cost_status: string | null; cost_usd: string;
  run_id: string | null; named_run: boolean; source: string;
};

export default function VerifyConnection({ createdKey, gateway, codingAgent }: { createdKey: string; gateway: string; codingAgent: boolean }) {
  const keys = useGateway<Key[]>("keys");
  const [selected, setSelected] = useState("");
  const [since, setSince] = useState("");
  const [observed, setObserved] = useState<RequestRow | null>(null);
  const [error, setError] = useState("");
  const key = createdKey || selected;

  useEffect(() => {
    if (!key || !since) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const params = new URLSearchParams({ key, since, limit: "20" });
        const { data } = await gatewayFetch<{ data: RequestRow[] }>(`requests?${params}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const row = data.find(item => item.status === "success") ?? data[0];
        if (row) {
          setObserved(row);
          setSince("");
        } else if (Date.now() - Date.parse(since) >= 120_000) {
          setError("No traffic appeared within two minutes. Check the base URL and the selected application key, then try again.");
          setSince("");
        } else {
          timer = setTimeout(check, 2000);
        }
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(failure instanceof Error ? failure.message : "Could not check the gateway.");
          setSince("");
        }
      }
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, since]);

  return <section>
    <h3>Verify connection</h3>
    <p>Start listening, then send a request from your tool using this application key.</p>
    {codingAgent && gateway && <pre className="dash-setup-code">{`$env:ANTHROPIC_BASE_URL = '${gateway}'\n$env:ANTHROPIC_API_KEY = '<application-key>'\nclaude`}</pre>}
    {!createdKey && <label className="dash-setup-field">Application key to watch
      <select className="dash-select" value={selected} disabled={Boolean(since)} onChange={event => { setSelected(event.target.value); setObserved(null); setError(""); }}>
        <option value="">Select an application key</option>
        {(keys.data ?? []).filter(item => item.status === "active").map(item => (
          <option key={item.id} value={item.id}>{item.name} ({item.key_prefix})</option>
        ))}
      </select>
    </label>}
    {!createdKey && keys.error && <p role="alert">{keys.error}</p>}
    <button className="btn" disabled={!key} onClick={() => {
      if (since) setSince("");
      else { setObserved(null); setError(""); setSince(new Date().toISOString()); }
    }}>{since ? "Stop listening" : "Start listening"}</button>
    {since && <p role="status">Waiting for a request on this key…</p>}
    {error && <p role="alert">{error}</p>}
    {observed && <div role="status">
      <p>{observed.status === "success" ? "Request received" : `Gateway received a request with status ${observed.status}`} · {observed.model} · {observed.source}</p>
      <p>Pricing {observed.cost_status === "NOT_APPLICABLE" ? "does not apply to this request" :
        observed.cost_status === "COST_UNAVAILABLE" || observed.cost_status == null ? "unavailable" :
          `recorded at $${Number(observed.cost_usd).toFixed(6)}`}.</p>
      <p>{observed.named_run ? `Separate run detected: ${observed.run_id}` : "No separate run ID was recorded. Send x-tokenistt-run with a stable identifier for each run."}</p>
      {observed.request_id && <Link className="dash-setup-link" href={`/requests?request=${encodeURIComponent(observed.request_id)}`}>Open observed request</Link>}
    </div>}
  </section>;
}
