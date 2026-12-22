"use client";

import { useState } from "react";
import { gatewayFetch } from "@/lib/useGateway";

export default function BrowserApproval({ port, state, gateway, device }: {
  port: number; state: string; gateway: string; device: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function approve() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const key = await gatewayFetch<{ token: string }>("keys", {
        method: "POST",
        body: JSON.stringify({ name: `CLI · ${device}`, purpose: 'cli' }),
      });
      if (!key.token) throw new Error("The gateway did not return an application key.");

      const form = document.createElement("form");
      form.method = "POST";
      form.action = `http://127.0.0.1:${port}/tokenistt/callback`;
      form.hidden = true;
      for (const [name, value] of Object.entries({ key: key.token, state, gateway })) {
        const field = document.createElement("input");
        field.type = "hidden";
        field.name = name;
        field.value = value;
        form.append(field);
      }
      document.body.append(form);
      form.submit();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "CLI authorization failed.");
      setBusy(false);
    }
  }

  return <section className="card" style={{ maxWidth: 560, padding: 20 }}>
    <h2>Authorize the CLI on {device}</h2>
    <p>Tokenistt will issue an application key for the CLI to sync agent sessions and call this gateway.</p>
    <p><code>{gateway}</code></p>
    <button className="btn btn-primary" onClick={approve} disabled={busy}>
      {busy ? "Connecting…" : "Authorize CLI"}
    </button>
    {error && <p role="alert">{error}</p>}
  </section>;
}
