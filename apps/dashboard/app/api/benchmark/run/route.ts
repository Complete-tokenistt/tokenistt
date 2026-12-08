import { NextRequest, NextResponse } from "next/server";
import Tokenistt from "@tokenistt/sdk";
import { getSessionFromRequest, unauthorizedResponse } from "@/lib/auth";
import { BENCHMARK_MODELS } from "@/lib/benchmark-data";
import { scoreAccuracy, scoreQuality } from "@/lib/benchmark-score";

export const runtime = "nodejs";
export const maxDuration = 120;

type Prompt = { prompt: string; expected: string };
const MAX_PROMPTS = 50;
const MAX_TEXT_LENGTH = 8_000;

function isPrompt(value: unknown): value is Prompt {
  if (!value || typeof value !== "object") return false;
  const { prompt, expected } = value as Partial<Prompt>;
  return [prompt, expected].every((text) =>
    typeof text === "string" && text.trim().length > 0 && text.length <= MAX_TEXT_LENGTH
  );
}

export async function POST(req: NextRequest) {
  if (!getSessionFromRequest(req)) return unauthorizedResponse();
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || "baseURL" in body) {
    return NextResponse.json({ error: "Submit a dataset and API key for this dashboard's gateway." }, { status: 400 });
  }

  const { models, prompts, apiKey } = body;
  if (!Array.isArray(models) || models.length === 0 || models.length > BENCHMARK_MODELS.length) {
    return NextResponse.json({ error: "Select at least one supported model." }, { status: 400 });
  }
  const selected = BENCHMARK_MODELS.filter((profile) => models.includes(profile.id));
  if (selected.length !== models.length) {
    return NextResponse.json({ error: "Select distinct, supported models." }, { status: 400 });
  }
  if (!Array.isArray(prompts) || prompts.length === 0 || prompts.length > MAX_PROMPTS || !prompts.every(isPrompt)) {
    return NextResponse.json({ error: "Upload 1–50 valid prompt and expected-answer pairs (maximum 8,000 characters per field)." }, { status: 400 });
  }
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    return NextResponse.json({ error: "Enter a Tokenistt API key." }, { status: 400 });
  }

  const gateway = (process.env.GATEWAY_URL || process.env.NEXT_PUBLIC_GATEWAY_URL || "http://localhost:3000").replace(/\/+$/, "");
  const baseURL = process.env.TOKENISTT_BASE_URL || `${gateway}/v1`;
  const deadline = AbortSignal.any([req.signal, AbortSignal.timeout(115_000)]);

  try {
    const results = [];
    for (const profile of selected) {
      let cost = 0;
      const client = new Tokenistt({
        apiKey: apiKey.trim(),
        baseURL,
        timeout: 25_000,
        maxRetries: 0,
        fetch: (input, init) => fetch(input, {
          ...init,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
        }),
        onUsage: (value) => { cost += value; },
      });

      let correct = 0;
      let latency = 0;
      let quality = 0;

      for (const prompt of prompts) {
        deadline.throwIfAborted();
        const started = Date.now();
        const response = await client.chat.completions.create(
          { model: profile.id, messages: [{ role: "user", content: prompt.prompt }] },
          { user: "benchmark", costCenter: "benchmark" }
        );
        latency += Date.now() - started;

        const text = response.choices?.[0]?.message?.content ?? "";
        correct += scoreAccuracy(text, prompt.expected);
        quality += scoreQuality(text, prompt.expected);
      }

      const count = prompts.length;
      results.push({
        id: profile.id,
        label: profile.label,
        color: profile.color,
        costPerRequest: cost / count,
        totalCost: cost,
        accuracy: correct / count,
        latencyMs: Math.round(latency / count),
        quality: Math.round((quality / count) * 10) / 10,
      });
    }
    return NextResponse.json({ mode: "live", results });
  } catch {
    return deadline.aborted
      ? NextResponse.json({ error: "Benchmark timed out. Try a smaller dataset." }, { status: 504 })
      : NextResponse.json({ error: "The gateway could not complete this benchmark. Check your key and model availability." }, { status: 502 });
  }
}
