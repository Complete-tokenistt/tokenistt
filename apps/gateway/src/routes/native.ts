/**
 * routes/native.ts — metered passthrough for endpoints that are not chat completions.
 *
 *   POST /v1/messages     Anthropic-native Messages API. Lets the Anthropic SDK and coding agents that
 *                         honour ANTHROPIC_BASE_URL (Claude Code, etc.) go through the gateway unchanged.
 *   POST /v1/embeddings   OpenAI-compatible embeddings (OpenAI and the OpenAI-compatible providers).
 *
 * Both run the same pipeline as /v1/chat/completions where it applies: virtual-key auth, attribution
 * headers, governance policies, hierarchical budgets, BYOK key resolution, cost calculation against the
 * versioned catalog, and a ledger row. The upstream body is forwarded as-is and the upstream response
 * (including its error body and status) is returned as-is, so SDKs see exactly what the provider sent.
 *
 * Not provided here: routing rules / failover, response caching and prompt compression. Those are chat
 * completions features; for these endpoints the model in the request is the model that is called.
 */
import { Router, Request, Response, NextFunction } from 'express';
import axios from 'axios';
import { authenticateRequest, type AuthContext } from '../db/auth.js';
import { checkPolicies } from '../db/policies.js';
import { enforceBudgets } from '../services/budgetEngine.js';
import { resolveAttribution } from '../services/workspaceResolver.js';
import { firstKey } from '../services/byok.js';
import { findCompatConfig } from '../providers/openaiCompat.js';
import { calculateCostWithStatus } from '../services/pricing.js';
import { resolvePricingTierDynamic } from '../services/pricingDb.js';
import { logTransaction } from '../db/transactionLogger.js';
import { guardRequest, blockBody } from '../services/breaker/index.js';

export const nativeRouter = Router();

/** Non-streaming upstream calls can run for minutes on long agent turns; cap them so a hung provider frees the slot. */
const UPSTREAM_TIMEOUT_MS = Number(process.env.NATIVE_UPSTREAM_TIMEOUT_MS) || 10 * 60_000;

type Flavor = 'anthropic' | 'openai';

function sendError(res: Response, flavor: Flavor, status: number, type: string, message: string, code?: string): void {
  if (flavor === 'anthropic') {
    res.status(status).json({ type: 'error', error: { type, message } });
  } else {
    res.status(status).json({ error: { message, type, ...(code ? { code } : {}) } });
  }
}

/** Anthropic SDKs send the key as x-api-key; OpenAI-style clients send a Bearer token. */
function authHeaderOf(req: Request): string | undefined {
  const bearer = req.headers.authorization;
  if (bearer) return bearer;
  const xKey = req.headers['x-api-key'];
  const k = Array.isArray(xKey) ? xKey[0] : xKey;
  return k ? `Bearer ${k}` : undefined;
}

/** Flattens text out of Anthropic / OpenAI message content for policy checks and token estimates. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : typeof (b as any)?.text === 'string' ? (b as any).text : ''))
      .join('\n');
  }
  return '';
}

interface Preflight {
  auth: AuthContext;
  requestId: string;
  model: string;
}

/**
 * Auth, attribution, policy and budget checks. Sends the response itself and returns null when the
 * request is refused; throws (for the Express error handler) on auth / rate-limit / budget errors.
 */
async function preflight(req: Request, res: Response, flavor: Flavor, endpoint: string, policyText: string): Promise<Preflight | null> {
  const model = req.body?.model;
  if (typeof model !== 'string' || !model) {
    sendError(res, flavor, 400, 'invalid_request_error', '"model" is required.', 'invalid_request');
    return null;
  }

  const requestId = (req as any).context?.requestId || `gw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const auth = await authenticateRequest(authHeaderOf(req));
  res.setHeader('x-tokenistt-request-id', requestId);
  res.setHeader('x-tokenistt-workspace', auth.costCenter);
  res.setHeader('x-tokenistt-actor', auth.actor);

  auth.attribution = await resolveAttribution(auth, req.headers);

  const policy = await checkPolicies(auth, { model, messages: [{ role: 'user', content: policyText }] } as any, requestId);
  if (!policy.allowed) {
    const type = policy.code === 'approval_required' ? 'approval_required_error' : 'policy_violation_error';
    res.status(403).json(
      flavor === 'anthropic'
        ? { type: 'error', error: { type, message: policy.reason || 'Blocked by active governance policy.' } }
        : { error: { message: policy.reason || 'Blocked by active governance policy.', type, code: policy.code || 'policy_violation',
            ...(policy.approvalId ? { approval_id: policy.approvalId } : {}) } },
    );
    logTransaction({
      auth, provider: 'governance', model, endpoint, requestId, promptTokens: 0, completionTokens: 0, totalTokens: 0,
      inputCostUsd: 0, outputCostUsd: 0, costUsd: 0, durationMs: 0, status: 'error',
      errorCode: policy.code || 'policy_violation', metadata: { error: policy.reason },
    }).catch(() => {});
    return null;
  }
  // A force_model policy may rewrite the model; honour it, since the policy is the operator's decision.
  const finalModel = (policy.modifiedRequest as any)?.model && typeof (policy.modifiedRequest as any).model === 'string'
    ? (policy.modifiedRequest as any).model as string
    : model;

  const budget = await enforceBudgets(auth, requestId);
  if (!budget.allowed) {
    res.status(429).json(
      flavor === 'anthropic'
        ? { type: 'error', error: { type: 'rate_limit_error', message: budget.result?.reason || 'Budget exceeded.' } }
        : { error: { message: budget.result?.reason || 'Budget exceeded.', type: 'budget_exceeded_error', code: 'budget_exceeded', scope: budget.result?.scopeType } },
    );
    return null;
  }
  if (budget.result && budget.result.level !== 'ok') {
    res.setHeader('x-tokenistt-budget-level', budget.result.level);
    res.setHeader('x-tokenistt-budget-percent', budget.result.percentUsed.toFixed(1));
  }
  if (budget.throttleMs > 0) await new Promise((r) => setTimeout(r, budget.throttleMs));

  const held = await guardRequest(auth, req, res);
  if (held) {
    res.status(403).json(blockBody(held, flavor));
    logTransaction({
      auth, provider: 'breaker', model: finalModel, endpoint, requestId, promptTokens: 0, completionTokens: 0, totalTokens: 0,
      inputCostUsd: 0, outputCostUsd: 0, costUsd: 0, durationMs: 0, status: 'error', errorCode: 'circuit_open',
      metadata: { cost_status: 'NOT_APPLICABLE', breaker_rule: held.rule, trip_id: held.tripId },
    }).catch(() => {});
    return null;
  }

  return { auth, requestId, model: finalModel };
}

function costHeaders(res: Response, cost: ReturnType<typeof calculateCostWithStatus>): void {
  res.setHeader('x-tokenistt-cost', cost.cost.toFixed(6));
  res.setHeader('x-tokenistt-cost-status', cost.costStatus);
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks).toString('utf-8');
}

// ───────────────────────────── POST /v1/messages (Anthropic native) ─────────────────────────────

nativeRouter.post('/messages', async (req: Request, res: Response, next: NextFunction) => {
  const startTime = Date.now();
  try {
    const body = req.body ?? {};
    const policyText = [textOf(body.system), ...(Array.isArray(body.messages) ? body.messages.map((m: any) => textOf(m?.content)) : [])].join('\n');
    const pf = await preflight(req, res, 'anthropic', '/v1/messages', policyText);
    if (!pf) return;
    const { auth, requestId } = pf;
    const model = pf.model;

    const apiKey = (await firstKey(auth, 'anthropic')) || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      sendError(res, 'anthropic', 503, 'api_error', 'Anthropic credentials are not configured on the gateway.');
      return;
    }
    const baseUrl = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': String(req.headers['anthropic-version'] || '2023-06-01'),
    };
    if (req.headers['anthropic-beta']) headers['anthropic-beta'] = String(req.headers['anthropic-beta']);

    const upstreamBody = { ...body, model };
    const wantsStream = body.stream === true;

    const record = async (
      usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
      status: 'success' | 'error',
      extra: Record<string, unknown> = {},
      errorCode?: string,
    ) => {
      const pricing = await resolvePricingTierDynamic('anthropic', model).catch(() => null);
      const cost = status === 'success'
        ? calculateCostWithStatus('anthropic', model, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, 0, pricing)
        : calculateCostWithStatus('anthropic', model, 0, 0);
      logTransaction({
        auth, provider: 'anthropic', model, endpoint: '/v1/messages', requestId,
        promptTokens: usage.input, completionTokens: usage.output, totalTokens: usage.input + usage.output,
        cacheCreationTokens: usage.cacheWrite, cacheReadTokens: usage.cacheRead,
        inputCostUsd: cost.inputCost + cost.cachedInputCost + cost.cacheCreationCost,
        outputCostUsd: cost.outputCost + cost.reasoningCost,
        costUsd: cost.cost, durationMs: Date.now() - startTime, status, errorCode,
        metadata: { cost_status: status === 'success' ? cost.costStatus : 'NOT_APPLICABLE', user_agent: req.headers['user-agent'], ...extra },
      }).catch(() => {});
      return cost;
    };

    if (!wantsStream) {
      const upstream = await axios.post(`${baseUrl}/v1/messages`, upstreamBody, { headers, timeout: UPSTREAM_TIMEOUT_MS, validateStatus: () => true });
      if (upstream.status >= 400) {
        await record({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 'error', { upstream_status: upstream.status }, `UPSTREAM_${upstream.status}`);
        res.status(upstream.status).json(upstream.data);
        return;
      }
      const u = upstream.data?.usage ?? {};
      const cost = await record({
        input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
      }, 'success', { model_used: upstream.data?.model, stop_reason: upstream.data?.stop_reason });
      costHeaders(res, cost);
      res.status(upstream.status).json(upstream.data);
      return;
    }

    // ── Streaming: forward the SSE bytes untouched, read usage from the events as they pass ──
    const upstream = await axios.post(`${baseUrl}/v1/messages`, upstreamBody, { headers, responseType: 'stream', validateStatus: () => true });
    if (upstream.status >= 400) {
      const text = await readAll(upstream.data);
      await record({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 'error', { upstream_status: upstream.status }, `UPSTREAM_${upstream.status}`);
      res.status(upstream.status).type('application/json').send(text);
      return;
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let modelUsed: string | undefined;
    let sawUsage = false;
    let carry = '';
    const absorb = (chunk: string) => {
      carry += chunk;
      const lines = carry.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim());
          if (ev.type === 'message_start') {
            const mu = ev.message?.usage;
            if (mu) {
              sawUsage = true;
              usage.input = mu.input_tokens ?? usage.input;
              usage.cacheRead = mu.cache_read_input_tokens ?? usage.cacheRead;
              usage.cacheWrite = mu.cache_creation_input_tokens ?? usage.cacheWrite;
              usage.output = mu.output_tokens ?? usage.output;
            }
            modelUsed = ev.message?.model ?? modelUsed;
          } else if (ev.type === 'message_delta' && ev.usage) {
            sawUsage = true;
            // message_delta carries cumulative counts for the whole message
            usage.output = ev.usage.output_tokens ?? usage.output;
            usage.input = ev.usage.input_tokens ?? usage.input;
            usage.cacheRead = ev.usage.cache_read_input_tokens ?? usage.cacheRead;
            usage.cacheWrite = ev.usage.cache_creation_input_tokens ?? usage.cacheWrite;
          }
        } catch { /* partial or non-JSON data line: forwarded untouched anyway */ }
      }
    };

    await new Promise<void>((resolve) => {
      // Book the request exactly once, however the stream ends. A stream destroyed because the client went
      // away emits 'close' without 'end', and that usage was still consumed upstream.
      let finished = false;
      const finish = async (status: 'success' | 'error', extra: Record<string, unknown>, errorCode?: string) => {
        if (finished) return;
        finished = true;
        if (!res.writableEnded) res.end();
        await record(usage, status, { model_used: modelUsed, streamed: true, usage_reported: sawUsage, ...extra }, errorCode).catch(() => {});
        resolve();
      };
      upstream.data.on('data', (chunk: Buffer) => {
        res.write(chunk);
        absorb(chunk.toString('utf-8'));
      });
      upstream.data.on('end', () => { void finish('success', {}); });
      upstream.data.on('error', (err: Error) => { void finish('error', { error: err.message }, 'STREAM_ERROR'); });
      upstream.data.on('close', () => { void finish(sawUsage ? 'success' : 'error', { client_disconnected: true }, sawUsage ? undefined : 'CLIENT_DISCONNECTED'); });
      // Client went away: stop reading upstream; 'close' then books what was consumed.
      res.on('close', () => { if (!finished) upstream.data.destroy(); });
    });
  } catch (err) {
    if (res.headersSent) { res.end(); return; }
    next(err);
  }
});

// ───────────────────────────── POST /v1/embeddings ─────────────────────────────

nativeRouter.post('/embeddings', async (req: Request, res: Response, next: NextFunction) => {
  const startTime = Date.now();
  try {
    const body = req.body ?? {};
    if (body.input === undefined || body.input === null) {
      sendError(res, 'openai', 400, 'invalid_request_error', '"input" is required.', 'invalid_request');
      return;
    }
    const policyText = Array.isArray(body.input) ? body.input.map(textOf).join('\n') : textOf(body.input);
    const pf = await preflight(req, res, 'openai', '/v1/embeddings', policyText);
    if (!pf) return;
    const { auth, requestId } = pf;

    const compat = findCompatConfig(pf.model, undefined);
    const provider = compat ? compat.name : 'openai';
    const upstreamModel = compat
      ? pf.model.replace(new RegExp(`^${compat.prefix}`, 'i'), '')
      : pf.model.replace(/^openai:/i, '');

    let apiKey: string | undefined;
    let baseUrl: string;
    if (compat) {
      apiKey = (await firstKey(auth, compat.name)) || process.env[compat.apiKeyEnv];
      if (!apiKey && !compat.keyOptional) {
        sendError(res, 'openai', 503, 'api_error', `${compat.label} credentials are not configured on the gateway.`);
        return;
      }
      baseUrl = (process.env[compat.baseUrlEnv] || compat.defaultBaseUrl).replace(/\/+$/, '');
    } else {
      apiKey = (await firstKey(auth, 'openai')) || process.env.OPENAI_API_KEY;
      if (!apiKey) {
        sendError(res, 'openai', 503, 'api_error', 'OpenAI credentials are not configured on the gateway.');
        return;
      }
      baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    }

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const upstream = await axios.post(`${baseUrl}/embeddings`, { ...body, model: upstreamModel }, { headers, timeout: UPSTREAM_TIMEOUT_MS, validateStatus: () => true });

    const log = async (promptTokens: number, status: 'success' | 'error', errorCode?: string, extra: Record<string, unknown> = {}) => {
      const pricing = await resolvePricingTierDynamic(provider, upstreamModel).catch(() => null);
      const cost = status === 'success'
        ? calculateCostWithStatus(provider, upstreamModel, promptTokens, 0, 0, 0, 0, pricing)
        : calculateCostWithStatus(provider, upstreamModel, 0, 0);
      logTransaction({
        auth, provider, model: upstreamModel, endpoint: '/v1/embeddings', requestId,
        promptTokens, completionTokens: 0, totalTokens: promptTokens,
        inputCostUsd: cost.cost, outputCostUsd: 0, costUsd: cost.cost, durationMs: Date.now() - startTime, status, errorCode,
        metadata: { cost_status: status === 'success' ? cost.costStatus : 'NOT_APPLICABLE', ...extra },
      }).catch(() => {});
      return cost;
    };

    if (upstream.status >= 400) {
      await log(0, 'error', `UPSTREAM_${upstream.status}`, { upstream_status: upstream.status });
      res.status(upstream.status).json(upstream.data);
      return;
    }
    const tokens = upstream.data?.usage?.prompt_tokens ?? upstream.data?.usage?.total_tokens ?? 0;
    const cost = await log(tokens, 'success', undefined, { inputs: Array.isArray(body.input) ? body.input.length : 1 });
    costHeaders(res, cost);
    res.status(upstream.status).json(upstream.data);
  } catch (err) {
    if (res.headersSent) { res.end(); return; }
    next(err);
  }
});
