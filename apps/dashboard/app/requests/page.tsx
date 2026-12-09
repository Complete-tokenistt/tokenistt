"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import Section from "@/components/Section";
import Badge from "@/components/Badge";
import { SimpleTable, fmtTime, fmtUsd } from "@/components/SimpleTable";
import { StateNote, gatewayFetch } from "@/lib/useGateway";

type Req = {
  id: string; request_id: string | null; provider: string; model: string; actor: string | null; cost_center: string;
  cost_usd: string; prompt_tokens: number; completion_tokens: number; status: string; error_code: string | null;
  duration_ms: number | null; created_at: string;
  cost_status: string | null; source: string;
};
const requestCost = (row: Req) => row.cost_status === "COST_UNAVAILABLE" ? "Unavailable" : fmtUsd(row.cost_usd);
type Page = { data: Req[]; next_before: string | null };

export default function RequestsPage() {
  return <Suspense fallback={<p role="status">Loading request history…</p>}><RequestHistory /></Suspense>;
}

function RequestHistory() {
  const requestId = useSearchParams().get("request");
  const [rows, setRows] = useState<Req[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (before?: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const q = new URLSearchParams({ limit: "50" });
      if (requestId) q.set("request_id", requestId);
      else if (status) q.set("status", status);
      if (before) q.set("before", before);
      const page = await gatewayFetch<Page>(`requests?${q}`);
      setRows((prev) => (before ? [...prev, ...page.data] : page.data));
      setNext(page.next_before);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [status, requestId]);

  useEffect(() => { load(); }, [load]);
  const trace = requestId ? rows.find(row => row.request_id === requestId) : undefined;

  return (
    <Section
      title={requestId ? "Request trace" : "Request history"}
      description={requestId ?? "Gateway requests, newest first."}
      action={requestId ? <Link href="/requests" className="btn btn-ghost btn-sm">All requests</Link> :
        <select className="mono dash-input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
          <option value="">All statuses</option>
          <option value="success">Success</option>
          <option value="error">Error</option>
          <option value="rate_limited">Rate limited</option>
        </select>
      }
    >
      <StateNote loading={loading && rows.length === 0} error={error} />
      {requestId && !loading && !error && !trace && <div className="dash-setup-actions">
        <p>The request is not visible in the ledger yet.</p>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => load()}>Refresh trace</button>
      </div>}
      {trace && <dl className="dash-setup-results">
        <div><dt>Outcome</dt><dd>{trace.error_code ?? trace.status}</dd></div>
        <div><dt>Provider and model</dt><dd>{trace.provider} · {trace.model}</dd></div>
        <div><dt>Cost center</dt><dd>{trace.cost_center}</dd></div>
        <div><dt>Recorded cost</dt><dd>{requestCost(trace)}</dd></div>
        <div><dt>Traffic source</dt><dd>{trace.source === "simulated" ? "Simulated" : "Live"}</dd></div>
        <div><dt>Token usage</dt><dd>{trace.prompt_tokens} in · {trace.completion_tokens} out</dd></div>
        <div><dt>Gateway latency</dt><dd>{trace.duration_ms === null ? "Unavailable" : `${trace.duration_ms} ms`}</dd></div>
        <div><dt>Recorded at</dt><dd>{fmtTime(trace.created_at)}</dd></div>
      </dl>}
      {!error && !requestId && (
        <SimpleTable
          rows={rows}
          rowKey={(r) => r.id}
          empty={loading ? "" : "No requests yet. Send one through the gateway and it will show up here."}
          columns={[
            { header: "When", width: 180, cell: (r) => r.request_id ? <Link className="dash-setup-link" href={`/requests?request=${encodeURIComponent(r.request_id)}`}>{fmtTime(r.created_at)}</Link> : fmtTime(r.created_at) },
            { header: "Model", cell: (r) => (<><div>{r.model}</div><div className="mono" style={{ fontSize: 12, color: "var(--fg-3)" }}>{r.provider}</div></>) },
            { header: "Who", cell: (r) => (<><div>{r.actor ?? "—"}</div><div className="mono" style={{ fontSize: 12, color: "var(--fg-3)" }}>{r.cost_center}</div></>) },
            { header: "Tokens", width: 110, cell: (r) => `${r.prompt_tokens} → ${r.completion_tokens}` },
            { header: "Cost", width: 100, cell: (r) => requestCost(r) },
            { header: "Source", cell: (r) => r.source === "simulated" ? "Simulated" : "Live" },
            { header: "Latency", width: 90, cell: (r) => (r.duration_ms === null ? "—" : `${r.duration_ms} ms`) },
            { header: "Status", width: 130, cell: (r) => <Badge tone={r.status === "success" ? "ok" : "critical"}>{r.error_code ?? r.status}</Badge> },
          ]}
        />
      )}
      {next && (
        <button className="btn" style={{ marginTop: 14 }} disabled={loading} onClick={() => load(next)}>
          {loading ? "Loading…" : "Load older"}
        </button>
      )}
    </Section>
  );
}
