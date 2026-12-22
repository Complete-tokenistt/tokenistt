import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest, unauthorizedResponse } from "@/lib/auth";

const GATEWAY = (process.env.GATEWAY_URL || process.env.NEXT_PUBLIC_GATEWAY_URL || "http://localhost:3000").replace(/\/+$/, "");

/** Give the browser the address developers use, without exposing the internal gateway address. */
export function GET(req: NextRequest) {
  if (!getSessionFromRequest(req)) return unauthorizedResponse();
  const gatewayUrl = process.env.PUBLIC_GATEWAY_URL || process.env.NEXT_PUBLIC_GATEWAY_URL || "http://localhost:3000";
  return NextResponse.json({ gateway_url: gatewayUrl.replace(/\/+$/, "").replace(/\/v1$/, "") });
}

/** POST { virtualKey, action: "discover" } lists models. POST { virtualKey, model } sends one inference request. */
export async function POST(req: NextRequest) {
  if (!getSessionFromRequest(req)) return unauthorizedResponse();
  const { virtualKey, model, prompt, action } = (await req.json().catch(() => null)) ?? {};
  if (typeof virtualKey !== "string" || !/^tktt_[\w-]+$/.test(virtualKey)) {
    return NextResponse.json({ success: false, error: "Paste a full Tokenistt API key (it is shown only once, when created)." }, { status: 400 });
  }
  const authorization = `Bearer ${virtualKey}`;
  if (action === "discover") {
    try {
      const res = await fetch(`${GATEWAY}/v1/model-connections`, {
        headers: { Authorization: authorization }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) return NextResponse.json({
        error: res.status === 404 ? "This gateway does not support model discovery. Enter a model ID to continue." : data?.error?.message ?? "Could not load model connections.",
      }, { status: res.status });
      return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return NextResponse.json({ error: "Could not reach the gateway for model discovery." }, { status: 502 });
    }
  }
  if (typeof model !== "string" || !/^[\w./:@+-]{1,200}$/.test(model)) {
    return NextResponse.json({ success: false, error: "Enter a valid model ID." }, { status: 400 });
  }

  const started = Date.now();
  try {
    const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authorization },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: typeof prompt === "string" && prompt ? prompt : "Say hello in five words." }],
        max_tokens: 40,
      }),
      signal: AbortSignal.timeout(60_000),
      redirect: "error",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return NextResponse.json(
        { success: false, error: data?.error?.message ?? `Gateway returned HTTP ${res.status}`, status: res.status },
        { status: res.status }
      );
    }
    const receipt = data._tokenistt;
    return NextResponse.json({
      success: true,
      model: receipt?.routed_model ?? data.model_used ?? data.model ?? model,
      provider: receipt?.routed_provider ?? res.headers.get("x-tokenistt-provider") ?? data.provider ?? null,
      request_id: res.headers.get("x-tokenistt-request-id") ?? receipt?.request_id ?? null,
      content: data.choices?.[0]?.message?.content ?? "",
      prompt_tokens: data.usage?.prompt_tokens ?? null,
      completion_tokens: data.usage?.completion_tokens ?? null,
      cost_usd: res.headers.has("x-tokenistt-cost") ? Number(res.headers.get("x-tokenistt-cost")) : null,
      cost_status: res.headers.get("x-tokenistt-cost-status"),
      latency_ms: receipt?.latency_ms ?? Date.now() - started,
    });
  } catch {
    return NextResponse.json({ success: false, error: "The gateway could not complete the test. Check the gateway and model connection before retrying." }, { status: 502 });
  }
}
