"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useDashboard } from "@/components/DashboardShell";
import { gatewayFetch } from "@/lib/useGateway";
import VerifyConnection from "@/components/VerifyConnection";

type TestOption = { provider: string; model: string };
type TestResult = {
  request_id: string | null;
  model: string;
  provider: string | null;
  content: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_usd: number | null;
  cost_status: string | null;
  latency_ms: number;
};

const sources = [
  { name: "AI application", detail: "Send a request from your app through the gateway.", keyName: "support-assistant", href: "/docs#first-request" },
  { name: "Coding agent & CLI", detail: "Track agent sessions and investigate runaway runs.", keyName: "coding-agent", href: "/agent-activity" },
  { name: "SDK", detail: "Use the gateway with your existing Python or TypeScript client.", keyName: "application-sdk", href: "/docs#sdk" },
  { name: "MCP", detail: "Give a connected assistant access to Tokenistt tools.", keyName: "mcp-client", href: "/docs#mcp" },
];
const steps = ["Choose a source", "Create an application key", "Send a test request", "Follow the request"];
const walkthrough = [
  { title: "Inspect activity", description: "Open the request trace, then follow coding agents, alerts and administrative decisions.", pages: [["Requests", "/requests"], ["Agent sessions", "/agent-activity"], ["Flagged runs", "/runs"], ["Alerts", "/alerts"], ["Audit log", "/audit"]] },
  { title: "Understand spending", description: "Follow costs to applications and teams, compare invoice totals, and plan for the next period.", pages: [["Spending ledger", "/usage"], ["By application", "/cost-attribution"], ["Cost centers", "/cost-centers"], ["Allocations", "/chargebacks"], ["Cost per outcome", "/unit-economics"], ["Invoices", "/reconciliation"], ["Forecast", "/forecasting"], ["Reports", "/board-reports"]] },
  { title: "Apply controls", description: "Set spending limits and review policy outcomes.", pages: [["Budgets", "/budgets"], ["Rules", "/governance"], ["Approvals", "/approvals"], ["Unapproved usage", "/shadow-ai"]] },
  { title: "Optimize requests", description: "Compare models, evaluate a prompt set, and test a routing decision before activating it.", pages: [["Routing rules", "/routing"], ["AI models", "/model-comparison"], ["Benchmarks", "/benchmark"]] },
  { title: "Connect the workspace", description: "Manage providers, application credentials and the systems you use to attribute spending.", pages: [["Providers", "/providers"], ["Provider credentials", "/settings"], ["Application keys", "/keys"], ["Connectors", "/connectors"], ["Team", "/team"]] },
];

type Lang = "python" | "node" | "curl";

function snippet(lang: Lang, url: string, key: string, model: string) {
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
  const [source, setSource] = useState(sources[0]);
  const [keyName, setKeyName] = useState(sources[0].keyName);
  const [creating, setCreating] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [keyCreated, setKeyCreated] = useState(false);
  const [createdKeyId, setCreatedKeyId] = useState("");
  const [options, setOptions] = useState<TestOption[]>([]);
  const [providerError, setProviderError] = useState("");
  const [discovering, setDiscovering] = useState(true);
  const [model, setModel] = useState("");
  const [message, setMessage] = useState("Say hello in five words.");
  const [gatewayUrl, setGatewayUrl] = useState("");
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState("");
  const [showConnection, setShowConnection] = useState(false);
  const [language, setLanguage] = useState<Lang>("curl");

  useEffect(() => {
    const controller = new AbortController();
    async function discoverProviders() {
      try {
        const response = await fetch("/api/test-request", { signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data?.error?.message ?? "Could not load provider options.");
        setOptions(data.providers ?? []);
        setGatewayUrl(data.gateway_url);
        setModel(data.providers?.[0]?.model ?? "");
      } catch (failure) {
        if (!controller.signal.aborted) setProviderError(failure instanceof Error ? failure.message : "Could not load providers.");
      } finally {
        if (!controller.signal.aborted) setDiscovering(false);
      }
    }
    void discoverProviders();
    return () => controller.abort();
  }, []);

  async function createKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating || !keyName.trim()) return;
    setCreating(true);
    setError("");
    try {
      const key = await gatewayFetch<{ token: string; id: string }>("keys", { method: "POST", body: JSON.stringify({ name: keyName.trim() }) });
      setApiKey(key.token);
      setCreatedKeyId(key.id);
      setKeyCreated(true);
      setStep(2);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Application key creation failed.");
    } finally {
      setCreating(false);
    }
  }

  async function sendRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || !apiKey || !model || !message.trim()) return;
    setSending(true);
    setError("");
    try {
      const response = await fetch("/api/test-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ virtualKey: apiKey, model, prompt: message.trim() }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error?.message ?? data.error ?? "The gateway could not complete the request.");
      setResult(data);
      setStep(3);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Sending the request failed.");
    } finally {
      setSending(false);
    }
  }

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(apiKey);
      notify("Application key copied");
    } catch {
      setError("Clipboard access is unavailable. Select the application key and copy it.");
    }
  }

  function changeStep(nextStep: number) {
    setError("");
    setStep(nextStep);
  }

  const requestHref = result?.request_id ? `/requests?request=${encodeURIComponent(result.request_id)}` : "/requests";

  return (
    <div className="dash-setup">
      <section className="card dash-setup-journey" aria-labelledby="setup-step-title">
        <ol className="dash-setup-steps" aria-label="Setup progress">{steps.map((label, index) => (
          <li key={label} data-complete={index < step} aria-current={index === step ? "step" : undefined}>
            <span>{index < step ? "✓" : index + 1}</span>{label}
          </li>
        ))}</ol>

        {step === 0 && <>
          <h2 id="setup-step-title">Choose what you want to connect</h2>
          <p>Start with one source. Tokenistt records its requests and costs so you can monitor usage and apply rules.</p>
          <fieldset className="dash-setup-sources">
            <legend className="sr-only">Connection source</legend>
            {sources.map(item => <label key={item.name}>
              <input type="radio" name="source" checked={item === source} onChange={() => { setSource(item); setKeyName(item.keyName); }} />
              <span><strong>{item.name}</strong><small>{item.detail}</small></span>
            </label>)}
          </fieldset>
          <button className="btn btn-primary" onClick={() => changeStep(1)}>Continue</button>
        </>}

        {step === 1 && <form onSubmit={createKey}>
          <h2 id="setup-step-title">Create an application key</h2>
          <p>Give the credential a recognizable name so you can find it under Application keys.</p>
          <label className="dash-setup-field">Key name<input className="dash-input" value={keyName} onChange={event => setKeyName(event.target.value)} required /></label>
          <div className="dash-setup-actions">
            <button className="btn btn-primary" disabled={creating || !keyName.trim()}>{creating ? "Creating…" : "Create key"}</button>
            <button type="button" className="btn btn-ghost" disabled={creating} onClick={() => {
              setApiKey(""); setKeyCreated(false); setCreatedKeyId(""); changeStep(2);
            }}>Use an existing key</button>
            <button type="button" className="btn btn-ghost" disabled={creating} onClick={() => changeStep(0)}>Back</button>
          </div>
        </form>}

        {step === 2 && <form onSubmit={sendRequest}>
          <h2 id="setup-step-title">Send your first request</h2>
          <p>Send one request through the gateway and see the recorded outcome.</p>
          {keyCreated ? <div className="dash-setup-secret">
            <div><strong>Copy your application key</strong><code>{apiKey}</code></div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={copyKey}>Copy key</button>
          </div> : (
            <label className="dash-setup-field">Application key<input className="dash-input" type="password" autoComplete="off" value={apiKey} onChange={event => setApiKey(event.target.value.trim())} required /></label>
          )}
          <label className="dash-setup-field">Model
            {options.length ? <select className="dash-select" value={model} onChange={event => setModel(event.target.value)}>
              {options.map(item => <option key={item.model} value={item.model}>{item.model} ({item.provider})</option>)}
            </select> : <input className="dash-input" value={model} onChange={event => setModel(event.target.value)} placeholder={discovering ? "Checking providers…" : "Enter a model ID"} required />}
          </label>
          {providerError && <p role="status">{providerError}</p>}
          {!discovering && !options.length && <p><Link className="dash-setup-link" href="/settings">Configure provider credentials</Link> or enter the ID of a model already available to you.</p>}
          <label className="dash-setup-field">Message
            <textarea className="dash-input" rows={3} maxLength={2000} value={message} onChange={event => setMessage(event.target.value)} required />
          </label>
          <div className="dash-setup-actions">
            <button className="btn btn-primary" disabled={sending || !apiKey || !model || !message.trim()}>{sending ? "Sending…" : "Send message"}</button>
            <button type="button" className="btn btn-ghost" disabled={sending} onClick={() => changeStep(1)}>Back</button>
          </div>
        </form>}

        {step === 3 && result && <>
          <h2 id="setup-step-title">Your request completed</h2>
          {result.content && <blockquote className="dash-setup-reply">{result.content}</blockquote>}
          <dl className="dash-setup-results">
            <div><dt>Model</dt><dd>{result.model}</dd></div>
            <div><dt>Token usage</dt><dd>{result.prompt_tokens ?? "—"} in · {result.completion_tokens ?? "—"} out</dd></div>
            <div><dt>Cost</dt><dd>{result.cost_status === "COST_UNAVAILABLE" || result.cost_usd == null ? "Unavailable" : `$${result.cost_usd.toFixed(6)}`}</dd></div>
            <div><dt>Round-trip time</dt><dd>{result.latency_ms} ms</dd></div>
          </dl>
          <div className="dash-setup-actions">
            <Link className="btn btn-primary" href={requestHref}>Open request trace</Link>
            <button type="button" className="btn btn-ghost" onClick={() => changeStep(2)}>Send another message</button>
            <Link className="btn btn-ghost" href="/usage">View spending ledger</Link>
            <button className="btn btn-ghost" onClick={() => setShowConnection(!showConnection)} aria-expanded={showConnection}>Connection details</button>
          </div>
          {showConnection && <>
          <div className="dash-setup-secret">
            <div><strong>{source.name}</strong>{gatewayUrl && <code>{gatewayUrl}/v1</code>}<Link className="dash-setup-link" href={source.href}>Open setup details</Link></div>
            {apiKey && <button className="btn btn-ghost btn-sm" onClick={copyKey}>Copy key</button>}
          </div>
          {gatewayUrl && <div>
            <label className="dash-setup-field">Request example
              <select className="dash-select" value={language} onChange={event => setLanguage(event.target.value as Lang)}>
                <option value="curl">curl</option><option value="node">TypeScript</option><option value="python">Python</option>
              </select>
            </label>
            <pre className="dash-setup-code">{snippet(language, gatewayUrl, "<application-key>", result.model)}</pre>
          </div>}
          </>}
        </>}
        {error && <p className="dash-setup-error" role="alert">{error}</p>}
        {step >= 2 && <VerifyConnection createdKey={createdKeyId} gateway={gatewayUrl} codingAgent={source.keyName === "coding-agent"} />}
      </section>

      <section aria-labelledby="walkthrough-title">
        <h2 id="walkthrough-title">Explore your workspace</h2>
        <Link className="dash-setup-link" href="/demo">Open the local breaker demo</Link>
        <div className="dash-walkthrough-grid">
          {walkthrough.map(item => <article key={item.title} className="card">
            <h3>{item.title}</h3><p>{item.description}</p>
            <ul>{item.pages.map(([label, href]) => <li key={href}><Link href={href}>{label}</Link></li>)}</ul>
          </article>)}
        </div>
      </section>
    </div>
  );
}
