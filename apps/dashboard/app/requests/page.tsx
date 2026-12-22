"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import Section from "@/components/Section";
import Badge from "@/components/Badge";
import { SimpleTable, fmtTime, fmtUsd } from "@/components/SimpleTable";
import { StateNote, gatewayFetch } from "@/lib/useGateway";

type Req = {
  id: string; request_id: string | null; provider: string; model: string; actor: string | null; cost_center: string;
  cost_usd: string; cost_status?: string | null; prompt_tokens: number; completion_tokens: number; status: string; error_code: string | null;
  duration_ms: number | null; created_at: string;
};
type Page = { data: Req[]; next_before: string | null };

export default function RequestsPage() {
  return <Suspense fallback={<StateNote loading error={null} />}><Requests /></Suspense>;
}

function Requests() {
  const requestId = useSearchParams().get("request_id");
  const [rows, setRows] = useState<Req[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);

  const load = useCallback(async (before?: string | null) => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setLoading(true);
    setError(null);
    try {
      const q = new URLSearchParams({ limit: "50" });
      if (requestId) q.set("request_id", requestId);
      else if (status) q.set("status", status);
      if (before) q.set("before", before);
      const page = await gatewayFetch<Page>(`requests?${q}`, { signal: request.signal });
      if (!request.signal.aborted) {
        setRows((prev) => (before ? [...prev, ...page.data] : page.data));
        setNext(page.next_before);
      }
    } catch (e: any) {
      if (!request.signal.aborted) setError(e.message);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [requestId, status]);

  useEffect(() => {
    setRows([]);
    setNext(null);
    void load();
    return () => pending.current?.abort();
  }, [load]);

  return (
    <Section
      title={requestId ? "Request receipt" : "Request history"}
      description={requestId ? undefined : "Every request through the gateway, newest first. Prompt and response text is never stored."}
      action={requestId ? (
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="btn" disabled={loading} onClick={() => void load()}>Refresh</button>
          <Link href="/requests" className="btn">All requests</Link>
        </div>
      ) : (
        <select className="mono dash-input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
          <option value="">All statuses</option>
          <option value="success">Success</option>
          <option value="error">Error</option>
          <option value="rate_limited">Rate limited</option>
        </select>
      )}
    >
      {requestId && <p className="mono" style={{ overflowWrap: "anywhere" }}>Request {requestId}</p>}
      <StateNote loading={loading && rows.length === 0} error={error} />
      {!error && (
        <SimpleTable
          rows={rows}
          rowKey={(r) => r.id}
          empty={loading ? "" : requestId ? "This request is not visible in this workspace yet. Refresh to check again." : "No requests yet. Send one through the gateway and it will show up here."}
          columns={[
            { header: "When", width: 180, cell: (r) => fmtTime(r.created_at) },
            { header: "Model", cell: (r) => (<><div>{r.model}</div><div className="mono" style={{ fontSize: 12, color: "var(--fg-3)" }}>{r.provider}</div></>) },
            { header: "Who", cell: (r) => (<><div>{r.actor ?? "—"}</div><div className="mono" style={{ fontSize: 12, color: "var(--fg-3)" }}>{r.cost_center}</div></>) },
            { header: "Tokens", width: 110, cell: (r) => `${r.prompt_tokens} → ${r.completion_tokens}` },
            { header: "Cost", width: 100, cell: (r) => r.cost_status === "COST_UNAVAILABLE" ? "Price unavailable" : fmtUsd(r.cost_usd) },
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
