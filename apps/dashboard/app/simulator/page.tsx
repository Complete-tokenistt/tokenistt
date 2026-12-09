import Link from "next/link";

export default function SimulatorPage() {
  return (
    <section className="card" style={{ padding: 20 }}>
      <h2>Test a routing decision</h2>
      <p className="muted" style={{ marginBlock: 10 }}>
        Enter a request on the Routing rules page to see which model your current rules would select.
        Historical request replay is currently unavailable.
      </p>
      <Link href="/routing" className="btn btn-primary btn-sm">Open routing rules</Link>
    </section>
  );
}
