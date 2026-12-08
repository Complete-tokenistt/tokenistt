import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { getSessionFromRequest } from "@/lib/auth";

export async function POST(req: NextRequest) {
  const key = process.env.TOKENISTT_BREAKER_DEMO_KEY;
  const gateway = process.env.GATEWAY_URL;
  if (!key || !gateway || getSessionFromRequest(req)?.orgId !== "1") {
    return Response.json({ error: "Start the local demo stack with npm run demo." }, { status: 404 });
  }
  if (req.headers.get("sec-fetch-site") === "cross-site") return new Response(null, { status: 403 });

  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, req.signal, AbortSignal.timeout(45_000)]);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const emit = (event: object) => controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      const stamp = randomUUID();
      const agents = [
        { name: "healthy", run: `demo-healthy-${stamp}`, task: "Review the modules one by one." },
        { name: "stuck", run: `demo-stuck-${stamp}`, task: "Fix the failing pricing test." },
      ].map(agent => ({ ...agent, messages: [{ role: "user", content: agent.task }] as Array<{ role: string; content: unknown }> }));
      const [healthy, stuck] = agents;

      async function step(agent: typeof healthy, turn: number) {
        const response = await fetch(`${gateway}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key!,
            "x-tokenistt-run": agent.run,
          },
          body: JSON.stringify({
            model: "demo-agent-model", max_tokens: 256, system: `SIM ${agent.name}`, messages: agent.messages,
          }),
          signal,
        });
        const data = await response.json();
        if (response.status === 403 && data.error?.code === "circuit_open" && agent === stuck) {
          emit({ agent: agent.name, run: agent.run, type: "blocked", trip: data.error.trip_id, message: data.error.message });
          return false;
        }
        const call = data.content?.find((item: { type: string }) => item.type === "tool_use");
        if (!response.ok || !call) throw new Error(`The ${agent.name} run returned an unexpected response (HTTP ${response.status}).`);
        const result = agent === stuck ? "FAIL pricing.test: expected 0.0105, got 0.0110" : `Read ${call.input.file_path}`;
        agent.messages.push({ role: "assistant", content: data.content }, {
          role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: result }],
        });
        emit({ agent: agent.name, run: agent.run, type: "turn", turn, message: result });
        return true;
      }

      try {
        for (let turn = 1; turn <= 12; turn++) {
          await step(healthy, turn);
          if (!await step(stuck, turn)) {
            for (let offset = 1; offset <= 2; offset++) {
              await delay(650, undefined, { signal });
              await step(healthy, turn + offset);
            }
            emit({ agent: "healthy", type: "finished", message: "Healthy run completed after the stuck run was blocked." });
            return;
          }
          await delay(650, undefined, { signal });
        }
        throw new Error("No trip after 12 turns. Check Enforce mode and the tool-loop threshold in Flagged runs.");
      } catch (error) {
        if (!abort.signal.aborted) emit({ type: "error", message: error instanceof Error ? error.message : "Demo failed." });
      } finally {
        if (!abort.signal.aborted) controller.close();
      }
    },
    cancel() { abort.abort(); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}
