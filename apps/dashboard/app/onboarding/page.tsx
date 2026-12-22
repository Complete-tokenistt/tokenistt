"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useDashboard } from "@/components/DashboardShell";
import { gatewayFetch } from "@/lib/useGateway";

type Lang = "cli" | "python" | "node" | "curl";
type TestOption = { provider: string; model: string; source: "mock" | "installed" | "catalog" };
type Connections = { options: TestOption[]; ollama: "not_configured" | "unreachable" | "empty" | "ready" };
type TestResult = {
  model: string; provider: string | null; content: string; prompt_tokens: number | null;
  completion_tokens: number | null; cost_usd: number | null; cost_status: string | null; latency_ms: number;
  request_id: string | null;
};

const STEPS = ["Get an API key", "Verify a model", "Connect your tools"];
const TABS = { cli: "Tokenistt CLI", python: "Python", node: "Node.js", curl: "curl" } as const;
const modelPattern = /^[\w./:@+-]{1,200}$/;

function snippet(lang: Lang, url: string, model: string, dashboard: string) {
  if (lang === "cli") {
    return `tokenistt --api-url "${url}" login\ntokenistt test-request --model "${model}" --dashboard-url "${dashboard}"`;
  }
  const key = "YOUR_TOKENISTT_KEY";
  if (lang === "python") {
    return `from openai import OpenAI

client = OpenAI(base_url="${url}/v1", api_key="${key}")
r = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello"}],
)
print(r.choices[0].message.content)`;
  }
  if (lang === "node") {
    return `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${url}/v1", apiKey: "${key}" });
const r = await client.chat.completions.create({
  model: "${model}",
  messages: [{ role: "user", content: "Hello" }],
});
console.log(r.choices[0].message.content);`;
  }
  return `curl ${url}/v1/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello"}]}'`;
}

export default function OnboardingPage() {
  const { notify } = useDashboard();
  const [step, setStep] = useState(0);

  const [keyName, setKeyName] = useState("my-laptop");
  const [creating, setCreating] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [newKey, setNewKey] = useState(false);

  const [gatewayUrl, setGatewayUrl] = useState("http://localhost:3000");
  const [dashboardUrl, setDashboardUrl] = useState("");
  const [options, setOptions] = useState<TestOption[]>([]);
  const [ollama, setOllama] = useState<Connections["ollama"]>();
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const discovery = useRef(0);
  const send = useRef(0);
  const [model, setModel] = useState("");
  const [manualModel, setManualModel] = useState(false);
  const [lang, setLang] = useState<Lang>("cli");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setDashboardUrl(window.location.origin);
    fetch("/api/test-request")
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d?.error?.message ?? `HTTP ${r.status}`);
        if (d.gateway_url) setGatewayUrl(d.gateway_url);
      })
      .catch((e) => setOptionsError(e.message));
  }, []);

  async function discover(key: string) {
    const current = ++discovery.current;
    setDiscovering(true);
    setOptionsError(null);
    try {
      const res = await fetch("/api/test-request", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ virtualKey: key, action: "discover" }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : "Model discovery failed.");
      if (current !== discovery.current) return;
      const connections = data as Connections;
      setOptions(connections.options);
      setOllama(connections.ollama);
      setModel((selected) => selected || connections.options.find((option) => option.source === "mock")?.model || "");
    } catch (err) {
      if (current === discovery.current) setOptionsError(err instanceof Error ? err.message : "Model discovery failed.");
    } finally {
      if (current === discovery.current) setDiscovering(false);
    }
  }

  async function createKey(e: React.FormEvent) {
    e.preventDefault();
    setKeyError(null);
    setCreating(true);
    try {
      const out = await gatewayFetch<{ token: string }>("keys", { method: "POST", body: JSON.stringify({ name: keyName.trim() }) });
      setApiKey(out.token);
      setNewKey(true);
      setStep(1);
      void discover(out.token);
    } catch (err: any) {
      setKeyError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function sendTest() {
    const current = ++send.current;
    setSending(true);
    setTestError(null);
    setResult(null);
    try {
      const res = await fetch("/api/test-request", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ virtualKey: apiKey, model: model.trim() }),
      });
      const d = await res.json();
      if (!res.ok || !d.success) throw new Error(d.error ?? `HTTP ${res.status}`);
      if (current !== send.current) return;
      setResult(d);
      notify("Test request completed");
    } catch (err: any) {
      if (current === send.current) setTestError(err.message);
    } finally {
      if (current === send.current) setSending(false);
    }
  }

  const validModel = modelPattern.test(model.trim());
  const customModel = manualModel || (!!model && !options.some((option) => option.model === model));
  const changeModel = (value: string) => {
    setModel(value);
    setResult(null);
    setTestError(null);
  };
  const shownModel = validModel ? model.trim() : "MODEL_ID";
  const code = snippet(lang, gatewayUrl, shownModel, dashboardUrl);
  const receipt = result?.request_id ? `/requests?request_id=${encodeURIComponent(result.request_id)}` : "/requests";
  const validKey = /^tktt_[\w-]+$/.test(apiKey);
  const copy = async (value: string, label: string) => {
    try { await navigator.clipboard.writeText(value); notify(label); }
    catch { notify("Clipboard unavailable. Select and copy the text."); }
  };

  return (
    <div style={{ maxWidth: 760, margin: "0 auto", paddingBottom: 60 }}>
      <div style={{ display: "flex", gap: 8, marginBottom: 32 }}>
        {STEPS.map((s, i) => (
          <div key={s} style={{ flex: 1 }}>
            <div style={{ height: 4, borderRadius: 2, background: i <= step ? "var(--violet)" : "var(--bg-3)" }} />
            <div className="mono" style={{ fontSize: 11, marginTop: 6, color: i === step ? "var(--violet)" : i < step ? "var(--fg-2)" : "var(--fg-4)" }}>
              {i + 1}. {s}
            </div>
          </div>
        ))}
      </div>

      {step === 0 && (
        <form onSubmit={createKey} className="card" style={{ padding: 22 }}>
          <h2 style={{ fontSize: 18, margin: "0 0 6px" }}>Create your API key</h2>
          <p style={{ fontSize: 14, color: "var(--fg-3)", margin: "0 0 18px", lineHeight: 1.5 }}>
            Your apps and editors use this key instead of a provider key. Tokenistt forwards each request to the provider and records its cost.
          </p>
          <label style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 14 }}>
            <span className="mono" style={{ fontSize: 11, color: "var(--fg-4)" }}>NAME</span>
            <input className="mono dash-input" required value={keyName} onChange={(e) => setKeyName(e.target.value)} />
          </label>
          {keyError && <div className="mono" style={{ color: "var(--red)", fontSize: 12.5, marginBottom: 12 }}>{keyError}</div>}
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <button type="submit" className="btn btn-violet" disabled={creating || !keyName.trim()}>{creating ? "Creating…" : "Create key"}</button>
            <button type="button" className="btn btn-ghost" onClick={() => setStep(1)}>I already have a key</button>
          </div>
        </form>
      )}

      {step === 1 && (
        <div className="card" style={{ padding: 22 }}>
          <h2 style={{ fontSize: 18, margin: "0 0 6px" }}>Send a request</h2>
          {newKey ? (
            <div style={{ marginBottom: 16 }}>
              <div className="mono" style={{ fontSize: 11, color: "var(--violet)", marginBottom: 6 }}>YOUR KEY · shown once — copy it now</div>
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <code className="mono" style={{ fontSize: 12.5, wordBreak: "break-all", flex: 1 }}>{apiKey}</code>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copy(apiKey, "Key copied")}>Copy key</button>
              </div>
            </div>
          ) : (
            <label style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 16 }}>
              <span className="mono" style={{ fontSize: 11, color: "var(--fg-4)" }}>YOUR API KEY</span>
              <input type="password" autoComplete="off" className="mono dash-input" value={apiKey} onChange={(e) => {
                discovery.current++;
                send.current++;
                setDiscovering(false);
                setSending(false);
                setResult(null);
                setOptions([]);
                setOllama(undefined);
                setOptionsError(null);
                setTestError(null);
                setApiKey(e.target.value.trim());
              }} placeholder="tktt_live_…" />
            </label>
          )}

          <label style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 16 }}>
            <span className="mono" style={{ fontSize: 11, color: "var(--fg-4)" }}>MODEL</span>
            {options.length > 0 && <select aria-label="Model" className="mono dash-select" value={customModel ? "__custom" : model} disabled={sending} onChange={(e) => {
              setManualModel(e.target.value === "__custom");
              changeModel(e.target.value === "__custom" ? "" : e.target.value);
            }}>
              <option value="">Choose a model</option>
              {options.map((o) => <option key={`${o.provider}:${o.model}`} value={o.model}>
                {o.model} ({o.source === "installed" ? "installed" : o.source === "mock" ? "offline demo" : `${o.provider} catalog`})
              </option>)}
              <option value="__custom">Enter a model ID</option>
            </select>}
            {(options.length === 0 || customModel) && <input aria-label="Model ID" className="mono dash-input" value={model} disabled={sending} onChange={(e) => changeModel(e.target.value)} placeholder="Enter a model ID" />}
          </label>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 16 }}>
            <button type="button" className="btn btn-ghost" disabled={discovering || !validKey} onClick={() => void discover(apiKey)}>{discovering ? "Checking…" : "Find models"}</button>
            {ollama === "ready" && <span role="status">Ollama is reachable from the gateway.</span>}
            {ollama === "empty" && <span role="status">Ollama is reachable. Install a model on that server, then check again.</span>}
            {ollama === "unreachable" && <span role="status">The gateway cannot reach Ollama. Check its <code>OLLAMA_BASE_URL</code>.</span>}
            {!discovering && ollama === "not_configured" && options.length === 0 && <Link href="/providers">Configure a provider</Link>}
            {optionsError && <span role="alert" style={{ color: "var(--red)" }}>{optionsError}</span>}
          </div>

          <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
            {(Object.keys(TABS) as Lang[]).map((l) => (
              <button key={l} type="button" onClick={() => setLang(l)} className="mono"
                style={{ padding: "4px 10px", fontSize: 12, borderRadius: 4, cursor: "pointer", border: "1px solid " + (lang === l ? "var(--violet)" : "var(--line-soft)"), background: "transparent", color: lang === l ? "var(--violet)" : "var(--fg-3)" }}>
                {TABS[l]}
              </button>
            ))}
          </div>
          <pre className="mono" style={{ background: "var(--bg-2)", border: "1px solid var(--line-soft)", borderRadius: 6, padding: 14, fontSize: 12.5, overflowX: "auto", margin: "0 0 16px" }}>{code}</pre>

          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" className="btn btn-violet" disabled={sending || !validKey || !validModel} onClick={sendTest}>{sending ? "Sending…" : "Send it from here"}</button>
            <button type="button" className="btn btn-ghost" onClick={() => void copy(code, "Commands copied")}>Copy commands</button>
            <button type="button" className="btn btn-ghost" onClick={() => setStep(2)}>{result ? "Continue →" : "Skip"}</button>
          </div>
          {testError && <div className="mono" style={{ color: "var(--red)", fontSize: 12.5, marginTop: 12 }}>{testError}</div>}
          {result && (
            <div style={{ marginTop: 16, padding: "12px 14px", background: "var(--bg-2)", border: "1px solid var(--line-soft)", borderRadius: 6 }}>
              <div className="mono" style={{ fontSize: 11, color: "var(--fg-4)" }}>REPLY</div>
              <div style={{ fontSize: 14, margin: "4px 0 10px" }}>{result.content || "(empty reply)"}</div>
              <div className="mono" style={{ fontSize: 12.5, color: "var(--fg-3)" }}>
                {result.model} · {result.provider ?? "provider"} · {result.prompt_tokens ?? "?"} in / {result.completion_tokens ?? "?"} out tokens ·{" "}
                {result.cost_usd == null || result.cost_status === "COST_UNAVAILABLE" ? "price unavailable" : `$${result.cost_usd.toFixed(6)}`} · {result.latency_ms} ms
              </div>
              <Link href={receipt} className="btn btn-ghost btn-sm" style={{ marginTop: 10 }}>View this request</Link>
            </div>
          )}
        </div>
      )}

      {step === 2 && (
        <div className="card" style={{ padding: 22 }}>
          <h2 style={{ fontSize: 18, margin: "0 0 6px" }}>Connect your tools</h2>
          <p style={{ fontSize: 14 }}>Run these commands. Choose the virtual API key option when signing in.</p>
          <pre className="mono" style={{ overflowX: "auto", padding: 12, background: "var(--bg-2)" }}>{snippet("cli", gatewayUrl, shownModel, dashboardUrl)}</pre>
          <p style={{ fontSize: 14, color: "var(--fg-3)", margin: "0 0 14px", lineHeight: 1.5 }}>
            Anything that accepts an OpenAI base URL works. Use <code className="mono">{gatewayUrl}/v1</code> and your key in Continue, Cline, the OpenAI SDKs, LangChain and the rest.
            Cursor needs a publicly reachable HTTPS URL — see the guide.
          </p>
          <ul style={{ fontSize: 14, color: "var(--fg-2)", lineHeight: 1.9, paddingLeft: 18, margin: "0 0 18px" }}>
            <li><Link href="/docs" style={{ color: "var(--violet)" }}>Editor &amp; SDK setup guide</Link> (VS Code, Continue, Cline, Cursor, MCP)</li>
            <li><Link href={receipt} style={{ color: "var(--violet)" }}>{result ? "Open your test request" : "Request history"}</Link> — see the model, tokens, and latency</li>
            <li><Link href="/providers" style={{ color: "var(--violet)" }}>Providers &amp; Keys</Link> — add your OpenAI / Anthropic / Groq keys</li>
            <li><Link href="/budgets" style={{ color: "var(--violet)" }}>Budgets</Link> and <Link href="/routing" style={{ color: "var(--violet)" }}>Routing</Link> — control spend</li>
            <li><Link href="/keys" style={{ color: "var(--violet)" }}>API keys</Link> — create more, revoke old ones</li>
          </ul>
          <Link href="/" className="btn btn-violet">Go to the dashboard</Link>
        </div>
      )}
    </div>
  );
}
