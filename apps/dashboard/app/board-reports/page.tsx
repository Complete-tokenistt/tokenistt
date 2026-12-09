import Link from "next/link";

export default function BoardReportsPage() {
  return (
    <section className="card" style={{ padding: 20 }}>
      <h2>Export spending records</h2>
      <p className="muted" style={{ marginBlock: 10 }}>
        Download recorded transactions as a CSV. To export the rows from a specific dashboard view,
        open the spending ledger and apply filters there.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <a href="/api/reports/export?format=csv" className="btn btn-primary btn-sm">Download spending CSV</a>
        <Link href="/usage" className="btn btn-ghost btn-sm">Open spending ledger</Link>
      </div>
    </section>
  );
}
