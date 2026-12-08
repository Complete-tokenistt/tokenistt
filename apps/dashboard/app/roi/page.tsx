import Link from "next/link";

export default function RoiDashboardPage() {
  return (
    <section className="card" style={{ padding: 20 }}>
      <h2>Return on AI spending</h2>
      <p className="muted" style={{ marginBlock: 10 }}>
        A return calculation needs an outcome value in dollars for the same period as the recorded spending.
        You can review spending and cost per outcome today.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Link href="/unit-economics" className="btn btn-primary btn-sm">Review cost per outcome</Link>
        <Link href="/usage" className="btn btn-ghost btn-sm">View spending ledger</Link>
      </div>
    </section>
  );
}
