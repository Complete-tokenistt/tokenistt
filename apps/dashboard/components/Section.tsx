import type { ReactNode } from "react";

export default function Section({
  title,
  description,
  action,
  children,
  className = "",
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`card ${className}`} style={{ padding: 20 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, marginBottom: 16, flexWrap: "wrap" }}>
        <div>
          <h2 style={{ fontSize: 16, fontWeight: 650, color: "var(--fg)" }}>{title}</h2>
          {description && (
            <div className="mono" style={{ fontSize: 12, color: "var(--fg-3)", marginTop: 3 }}>{description}</div>
          )}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
