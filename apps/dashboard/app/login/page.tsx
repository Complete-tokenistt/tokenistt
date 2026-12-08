"use client";

import { Suspense, useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import TokenisttBrand from "@/components/TokenisttBrand";

function LoginForm() {
  const params = useSearchParams();
  const [available, setAvailable] = useState(false);
  const [setup, setSetup] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/auth/setup-status", { signal: controller.signal })
      .then(async response => response.ok && Boolean((await response.json()).needsSetup))
      .then(setAvailable).catch(() => {});
    return () => controller.abort();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    const data = new FormData(event.currentTarget);
    const credentials = { email: String(data.get("email")).trim(), password: String(data.get("password")) };
    setError("");
    setLoading(true);
    try {
      const response = await fetch(setup ? "/api/auth/register" : "/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(setup ? { ...credentials, orgName: String(data.get("workspace")).trim(), setupToken: String(data.get("setupToken")) } : credentials),
      });
      const result = await response.json();
      if (!response.ok) {
        if (setup && response.status === 403) { setAvailable(false); setSetup(false); }
        throw new Error(result.error?.message || (typeof result.error === "string" ? result.error : "Sign-in failed."));
      }
      if (result.token) localStorage.setItem("tokenistt_token", result.token);
      if (result.user) localStorage.setItem("tokenistt_user", JSON.stringify(result.user));
      const requested = params.get("next");
      const destination = new URL(requested || "/", window.location.origin);
      window.location.assign(setup ? "/onboarding" : destination.origin === window.location.origin ? destination.href : "/");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Unable to reach the authentication service.");
      setLoading(false);
    }
  }

  return <section className="card dash-login-card">
    <TokenisttBrand />
    <h1>{setup ? "Set up your workspace" : "Sign in to Tokenistt"}</h1>
    <p>{setup ? "Create the first owner account to connect your AI applications." : "Open your workspace to monitor AI usage, costs, and controls."}</p>
    <form onSubmit={submit}>
      {setup && <label className="dash-setup-field">Workspace name<input className="dash-input" name="workspace" required autoComplete="organization" /></label>}
      {setup && <label className="dash-setup-field">Setup token<input className="dash-input" name="setupToken" type="password" required autoComplete="off" /></label>}
      <label className="dash-setup-field">Email<input className="dash-input" name="email" type="email" required autoComplete="username" /></label>
      <label className="dash-setup-field">Password<input className="dash-input" name="password" type="password" minLength={setup ? 8 : undefined} required autoComplete={setup ? "new-password" : "current-password"} /></label>
      {error && <p role="alert">{error}</p>}
      <button className="btn btn-primary" disabled={loading}>{loading ? "Please wait…" : setup ? "Create workspace" : "Sign in"}</button>
    </form>
    {(available || setup) && <button type="button" className="btn btn-ghost" disabled={loading} onClick={() => { setSetup(!setup); setError(""); }}>
      {setup ? "Back to sign in" : "Set up this installation"}
    </button>}
  </section>;
}

export default function LoginPage() {
  return <Suspense fallback={<p role="status">Loading sign-in…</p>}><LoginForm /></Suspense>;
}
