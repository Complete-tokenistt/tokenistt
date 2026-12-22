import type { Command } from 'commander';
import { ApiError, UsageError } from '../core/errors.js';
import { redactText } from '../core/redact.js';
import { cleanLine } from '../tui/format.js';
import type { Context } from '../context.js';

interface Connections {
  options: Array<{ provider: string; model: string; source: 'mock' | 'installed' | 'catalog' }>;
  ollama: 'not_configured' | 'unreachable' | 'empty' | 'ready';
}
interface Completion {
  model?: string;
  model_used?: string;
  provider?: string;
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  _tokenistt?: { request_id?: string; routed_model?: string; routed_provider?: string; cost_usd?: number; cost_status?: string; latency_ms?: number };
}

function receiptUrl(base: string | undefined, id?: string): string | undefined {
  if (!base) return undefined;
  let url: URL;
  try { url = new URL(base); } catch { throw new UsageError('Enter a valid dashboard URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new UsageError('Use a dashboard HTTP or HTTPS URL without credentials, query parameters, or a fragment.');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/requests`;
  if (id) url.searchParams.set('request_id', id);
  return url.href;
}

export function registerTestRequest(program: Command, getCtx: (cmd: Command) => Context): void {
  program.command('test-request')
    .description('Find connected models or send one small gateway request and get its receipt')
    .option('--list', 'list models for the configured virtual API key without sending an inference request')
    .option('--model <id>', 'model to test, e.g. ollama:tokenistt-nano-v1.1')
    .option('--dashboard-url <url>', 'dashboard URL for the request history link')
    .action(async (o: { list?: boolean; model?: string; dashboardUrl?: string }, cmd: Command) => {
      const ctx = getCtx(cmd);
      const client = ctx.makeClient();
      const dashboard = o.dashboardUrl ?? ctx.env.TOKENISTT_DASHBOARD_URL;
      if (o.list && o.model) throw new UsageError('Choose --list or --model.');
      if (o.model && !/^[\w./:@+-]{1,200}$/.test(o.model)) throw new UsageError('Enter a valid model ID.');
      receiptUrl(dashboard);
      let model = o.model;
      if (!model) {
        let connections: Connections;
        try {
          connections = await client.get<Connections>('key', '/v1/model-connections', { timeoutMs: 8000 });
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            throw new UsageError('This gateway does not support model discovery.', 'Use --model <id> to send a test request directly.');
          }
          throw error;
        }
        if (o.list) {
          const ollama = {
            not_configured: 'Ollama is not configured on this gateway.',
            unreachable: 'The gateway could not reach its configured Ollama server. Check OLLAMA_BASE_URL from the gateway.',
            empty: 'Ollama is reachable. Install a model on that server and retry.',
            ready: 'Ollama is reachable.',
          } as const;
          ctx.out.result(connections, () => {
            for (const entry of connections.options) ctx.out.line(`${entry.model}  (${entry.source})`);
            ctx.out.line(ollama[connections.ollama]);
            ctx.out.info('Run tokenistt test-request --model <id> to try one model.');
          });
          return;
        }
        model = connections.options.find((option) => option.source === 'mock')?.model;
        if (!model) throw new UsageError('Choose a model to test.', 'Run tokenistt test-request --list, then use --model <id>.');
      }
      const start = Date.now();
      const result = await client.post<Completion>('key', '/v1/chat/completions', {
        model, messages: [{ role: 'user', content: 'Say hello in five words.' }], max_tokens: 40,
      }, { timeoutMs: 60_000 });
      const receipt = result._tokenistt;
      const output = {
        requested_model: model,
        model: receipt?.routed_model ?? result.model_used ?? result.model ?? model,
        provider: receipt?.routed_provider ?? result.provider ?? null,
        request_id: receipt?.request_id ?? null,
        dashboard_url: receiptUrl(dashboard, receipt?.request_id) ?? null,
        content: redactText(result.choices?.[0]?.message?.content ?? ''),
        prompt_tokens: result.usage?.prompt_tokens ?? null,
        completion_tokens: result.usage?.completion_tokens ?? null,
        cost_usd: receipt?.cost_status === 'COST_UNAVAILABLE' ? null : receipt?.cost_usd ?? null,
        cost_status: receipt?.cost_status ?? null,
        latency_ms: receipt?.latency_ms ?? Date.now() - start,
      };
      ctx.out.result(output, () => {
        ctx.out.success(`Replied using ${cleanLine(output.model)}${output.provider ? ` (${cleanLine(output.provider)})` : ''}`);
        if (output.content) ctx.out.line(cleanLine(output.content));
        ctx.out.line(`${output.prompt_tokens ?? '?'} in / ${output.completion_tokens ?? '?'} out tokens · ${output.cost_usd === null ? 'price unavailable' : '$' + output.cost_usd.toFixed(6)} · ${output.latency_ms} ms`);
        if (output.request_id) ctx.out.line(`Request ID  ${cleanLine(output.request_id)}`);
        if (output.dashboard_url) ctx.out.line(`Dashboard   ${output.dashboard_url}`);
      });
    });
}
