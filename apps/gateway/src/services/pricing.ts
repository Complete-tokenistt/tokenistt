import { PricingTier } from '../types/index.js';

// Pricing map (per 1M tokens in USD)
export const PRICING: Record<string, PricingTier> = {
  // Offline demo provider (MOCK_PROVIDER=1) — fixed fake prices so dashboards show data
  'mock:echo': { input: 1.00, output: 2.00 },
  'mock:fail': { input: 1.00, output: 2.00 },
  'mock:limited': { input: 1.00, output: 2.00 },

  // Groq / Together / Gemini — published list prices (USD per 1M tokens). Providers change these;
  // verify against their pricing pages, or override through the model_catalog table.
  'groq:llama-3.3-70b-versatile': { input: 0.59, output: 0.79 },
  'groq:llama-3.1-8b-instant': { input: 0.05, output: 0.08 },
  'together:meta-llama/llama-3.3-70b-instruct-turbo': { input: 0.88, output: 0.88 },
  'together:meta-llama/meta-llama-3.1-70b-instruct-turbo': { input: 0.88, output: 0.88 },
  'together:meta-llama/meta-llama-3.1-8b-instruct-turbo': { input: 0.18, output: 0.18 },
  'gemini:gemini-2.5-pro': { input: 1.25, output: 10.00 },
  'gemini:gemini-2.5-flash': { input: 0.30, output: 2.50 },
  'gemini:gemini-2.0-flash': { input: 0.10, output: 0.40 },
  'gemini:gemini-1.5-pro': { input: 1.25, output: 5.00 },
  'gemini:gemini-1.5-flash': { input: 0.075, output: 0.30 },

  // OpenAI Models
  'openai:gpt-4o': { input: 2.50, output: 10.00, cachedInput: 1.25 },
  'openai:gpt-4o-mini': { input: 0.15, output: 0.60, cachedInput: 0.075 },
  'openai:o1': { input: 15.00, output: 60.00, cachedInput: 7.50 },
  'openai:o1-mini': { input: 3.00, output: 12.00, cachedInput: 1.50 },
  'openai:o3-mini': { input: 1.10, output: 4.40, cachedInput: 0.55 },
  'openai:gpt-4': { input: 30.00, output: 60.00 },
  'openai:gpt-4-32k': { input: 60.00, output: 120.00 },
  'openai:gpt-4-turbo': { input: 10.00, output: 30.00 },
  'openai:gpt-3.5-turbo': { input: 0.50, output: 1.50 },
  'openai:gpt-3.5-turbo-16k': { input: 1.00, output: 2.00 },
  
  // Anthropic Models. Prompt caching (per Anthropic's published rules): cache reads bill at 0.1x the input
  // price and 5-minute cache writes at 1.25x. (1-hour cache writes bill at 2x and are not modelled here.)
  'anthropic:claude-3-5-sonnet': { input: 3.00, output: 15.00, cachedInput: 0.30, cacheWrite: 3.75 },
  'anthropic:claude-3-5-sonnet-20241022': { input: 3.00, output: 15.00, cachedInput: 0.30, cacheWrite: 3.75 },
  'anthropic:claude-3-5-haiku': { input: 0.80, output: 4.00, cachedInput: 0.08, cacheWrite: 1.00 },
  'anthropic:claude-3-5-haiku-20241022': { input: 0.80, output: 4.00, cachedInput: 0.08, cacheWrite: 1.00 },
  'anthropic:claude-3-opus': { input: 15.00, output: 75.00, cachedInput: 1.50, cacheWrite: 18.75 },
  'anthropic:claude-3-opus-20240229': { input: 15.00, output: 75.00, cachedInput: 1.50, cacheWrite: 18.75 },
  'anthropic:claude-3-sonnet': { input: 3.00, output: 15.00 },
  'anthropic:claude-3-sonnet-20240229': { input: 3.00, output: 15.00 },
  'anthropic:claude-3-haiku': { input: 0.25, output: 1.25, cachedInput: 0.03, cacheWrite: 0.30 },
  'anthropic:claude-3-haiku-20240307': { input: 0.25, output: 1.25, cachedInput: 0.03, cacheWrite: 0.30 },
  // Current generation: copied from platform.claude.com/docs/en/about-claude/pricing (read 2026-11-26), and
  // seeded into model_catalog by migration 0015, which is the source of truth when Postgres is up. Cache hits
  // are 0.05x input on Opus/Sonnet 5.5 and 0.025x on Fable/Mythos 5.1 and 5.2, not the usual 0.1x.
  // claude-haiku-5-5 is left out on purpose: its price depends on prompt length (over 100K tokens costs more)
  // and a tier holds one price, so it stays COST_UNAVAILABLE rather than being priced wrong.
  'anthropic:claude-fable-5-2': { input: 8.00, output: 40.00, cachedInput: 0.20, cacheWrite: 10.00 },
  'anthropic:claude-mythos-5-2': { input: 8.00, output: 40.00, cachedInput: 0.20, cacheWrite: 10.00 },
  'anthropic:claude-fable-5-1': { input: 10.00, output: 50.00, cachedInput: 0.25, cacheWrite: 12.50 },
  'anthropic:claude-mythos-5-1': { input: 10.00, output: 50.00, cachedInput: 0.25, cacheWrite: 12.50 },
  'anthropic:claude-fable-5': { input: 10.00, output: 50.00, cachedInput: 1.00, cacheWrite: 12.50 },
  'anthropic:claude-mythos-5': { input: 10.00, output: 50.00, cachedInput: 1.00, cacheWrite: 12.50 },
  'anthropic:claude-opus-5-5': { input: 4.00, output: 20.00, cachedInput: 0.20, cacheWrite: 5.00 },
  'anthropic:claude-opus-5': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWrite: 6.25 },
  'anthropic:claude-opus-4-8': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWrite: 6.25 },
  'anthropic:claude-opus-4-7': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWrite: 6.25 },
  'anthropic:claude-opus-4-6': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWrite: 6.25 },
  'anthropic:claude-opus-4-5': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWrite: 6.25 },
  'anthropic:claude-sonnet-5-5': { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWrite: 2.50 },
  'anthropic:claude-sonnet-5': { input: 2.00, output: 10.00, cachedInput: 0.20, cacheWrite: 2.50 },
  'anthropic:claude-sonnet-4-6': { input: 3.00, output: 15.00, cachedInput: 0.30, cacheWrite: 3.75 },
  'anthropic:claude-sonnet-4-5': { input: 3.00, output: 15.00, cachedInput: 0.30, cacheWrite: 3.75 },
  'anthropic:claude-haiku-4-5': { input: 1.00, output: 5.00, cachedInput: 0.10, cacheWrite: 1.25 },
  'anthropic:claude-2.1': { input: 8.00, output: 24.00 },
  'anthropic:claude-2.0': { input: 8.00, output: 24.00 },
  'anthropic:claude-instant': { input: 0.80, output: 2.40 },
  
  // OpenAI embeddings (input tokens only; no output charge). List prices from OpenAI's pricing page.
  'openai:text-embedding-3-small': { input: 0.02, output: 0 },
  'openai:text-embedding-3-large': { input: 0.13, output: 0 },
  'openai:text-embedding-ada-002': { input: 0.10, output: 0 },

  // AWS Bedrock Models (on-demand list prices; Bedrock charges the same per-token rates as the model
  // vendor for these models, so no extra markup is applied)
  'bedrock:claude-3-5-sonnet': { input: 3.00, output: 15.00 },
  'bedrock:claude-3-sonnet': { input: 3.00, output: 15.00 },
  'bedrock:claude-3-haiku': { input: 0.25, output: 1.25 },
  'bedrock:claude-3-opus': { input: 15.00, output: 75.00 },
  'bedrock:claude-2.1': { input: 8.00, output: 24.00 },
  'bedrock:claude-2': { input: 8.00, output: 24.00 },
  'bedrock:claude-instant': { input: 0.80, output: 2.40 },
  'bedrock:ai21-j2-mid': { input: 0.60, output: 2.40 },
  'bedrock:ai21-j2-ultra': { input: 1.20, output: 4.80 },
  'bedrock:meta-llama-3-70b': { input: 2.65, output: 3.50 },
  'bedrock:meta-llama-3-8b': { input: 0.22, output: 0.22 },
  'bedrock:mistral-7b': { input: 0.20, output: 0.20 },
  'bedrock:mistral-large': { input: 4.00, output: 12.00 },
  
  // Azure OpenAI (same as OpenAI pricing)
  'azure:gpt-4o': { input: 2.50, output: 10.00 },
  'azure:gpt-4o-mini': { input: 0.15, output: 0.60 },
  'azure:gpt-4': { input: 30.00, output: 60.00 },
  'azure:gpt-4-32k': { input: 60.00, output: 120.00 },
  'azure:gpt-4-turbo': { input: 10.00, output: 30.00 },
  'azure:gpt-35-turbo': { input: 0.50, output: 1.50 },
  'azure:gpt-35-turbo-16k': { input: 1.00, output: 2.00 },
};

export interface CostCalculationResult {
  cost: number;
  inputCost: number;
  outputCost: number;
  cachedInputCost: number;
  cacheCreationCost: number;
  reasoningCost: number;
  isKnown: boolean;
  costStatus: 'ok' | 'COST_UNAVAILABLE';
}

/**
 * Candidate catalog model names for a requested model, most specific first: the name itself, then the name
 * with a trailing snapshot suffix removed (-YYYY-MM-DD, -YYYYMMDD, -latest). We deliberately do NOT match
 * by prefix: gpt-4o-mini-2024-07-18 must price as gpt-4o-mini, never as gpt-4o, and gpt-4.1 must not
 * borrow the gpt-4 price. Anything we cannot place exactly is COST_UNAVAILABLE.
 */
export function modelNameCandidates(model: string): string[] {
  const out: string[] = [];
  let cur = model.toLowerCase();
  for (let i = 0; i < 3; i++) {
    out.push(cur);
    const next = cur.replace(/-(\d{4}-\d{2}-\d{2}|\d{8}|latest)$/, '');
    if (next === cur) break;
    cur = next;
  }
  return out;
}

/** Strips a leading "provider:" from a model string. */
export function stripProviderPrefix(provider: string, model: string): string {
  const p = provider.toLowerCase();
  const m = model.toLowerCase();
  return m.startsWith(`${p}:`) ? m.slice(p.length + 1) : m;
}

/**
 * Resolves a pricing tier: exact match, then exact match after removing a snapshot-date suffix.
 */
export function resolvePricing(provider: string, model: string): PricingTier | null {
  const normProvider = provider.toLowerCase();

  // Self-hosted models carry no per-token charge.
  if (normProvider === 'ollama') return { input: 0, output: 0 };

  for (const candidate of modelNameCandidates(stripProviderPrefix(provider, model))) {
    const tier = PRICING[`${normProvider}:${candidate}`];
    if (tier) return tier;
  }
  return null;
}

/**
 * Providers whose reported prompt/input token count already INCLUDES cached tokens (OpenAI-style usage:
 * prompt_tokens contains prompt_tokens_details.cached_tokens). Anthropic and Bedrock report cache reads
 * and cache writes separately from input_tokens, so nothing is subtracted for them.
 */
export function inputIncludesCachedTokens(provider: string): boolean {
  const p = provider.toLowerCase();
  return p !== 'anthropic' && p !== 'bedrock';
}

export function calculateCostWithStatus(
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
  cacheCreationTokens = 0,
  reasoningTokens = 0,
  customPricing?: PricingTier | null
): CostCalculationResult {
  const pricing = customPricing || resolvePricing(provider, model);

  if (!pricing) {
    console.warn(`[Pricing] No pricing found for ${provider}:${model.toLowerCase()} — COST_UNAVAILABLE. Cost set to $0.00 (token counts preserved).`);
    // NEVER invent or guess a price. Cost MUST be exactly $0.00.
    // Token counts are kept for analytics purposes only.
    return {
      cost: 0,
      inputCost: 0,
      outputCost: 0,
      cachedInputCost: 0,
      cacheCreationCost: 0,
      reasoningCost: 0,
      isKnown: false,
      costStatus: 'COST_UNAVAILABLE',
    };
  }

  // OpenAI-style usage counts cached tokens inside the input total: bill only the uncached remainder at
  // the input rate, and the cached part at the cached rate (or the full input rate when the catalog has no
  // cached price, which is exactly right when no discount is published).
  const uncachedInput = inputIncludesCachedTokens(provider)
    ? Math.max(0, inputTokens - cachedTokens)
    : inputTokens;
  const inputCost = (uncachedInput / 1_000_000) * pricing.input;
  const outputCost = (outputTokens / 1_000_000) * pricing.output;
  const cachedInputCost = (cachedTokens / 1_000_000) * (pricing.cachedInput ?? pricing.input);
  const cacheCreationCost = pricing.cacheWrite
    ? (cacheCreationTokens / 1_000_000) * pricing.cacheWrite
    : 0;
  const reasoningCost = pricing.reasoning
    ? (reasoningTokens / 1_000_000) * pricing.reasoning
    : 0;

  const totalCost = inputCost + outputCost + cachedInputCost + cacheCreationCost + reasoningCost;

  const rounded = Math.round(totalCost * 1_000_000) / 1_000_000;
  return {
    cost: rounded,
    inputCost: Math.round(inputCost * 1_000_000) / 1_000_000,
    outputCost: Math.round(outputCost * 1_000_000) / 1_000_000,
    cachedInputCost: Math.round(cachedInputCost * 1_000_000) / 1_000_000,
    cacheCreationCost: Math.round(cacheCreationCost * 1_000_000) / 1_000_000,
    reasoningCost: Math.round(reasoningCost * 1_000_000) / 1_000_000,
    isKnown: true,
    costStatus: 'ok',
  };
}

export function calculateCost(
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0
): number {
  return calculateCostWithStatus(provider, model, inputTokens, outputTokens, cachedTokens).cost;
}

// NOTE: calculateDefaultCost() has been intentionally removed.
// Unknown models MUST return cost = $0.00 (COST_UNAVAILABLE).
// Inventing fallback prices violates the FinOps non-negotiable rule: "Tokenistt must never invent a price."

export function getAvailableModels(): Record<string, string[]> {
  return {
    anthropic: [
      'claude-3-5-sonnet',
      'claude-3-5-haiku',
      'claude-3-opus',
      'claude-3-sonnet',
      'claude-3-haiku',
      'claude-2.1',
      'claude-2.0',
      'claude-instant',
    ],
    bedrock: [
      'claude-3-5-sonnet',
      'claude-3-sonnet',
      'claude-3-haiku',
      'claude-3-opus',
      'claude-2.1',
      'claude-2',
      'claude-instant',
      'ai21.j2-mid',
      'ai21.j2-ultra',
      'meta.llama3-70b-instruct',
      'meta.llama3-8b-instruct',
      'mistral-7b-instruct',
      'mistral-large-2402',
    ],
    azure: [
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-4',
      'gpt-4-32k',
      'gpt-4-turbo',
      'gpt-35-turbo',
      'gpt-35-turbo-16k',
    ],
    groq: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    together: [
      'meta-llama/llama-3.3-70b-instruct-turbo',
      'meta-llama/meta-llama-3.1-70b-instruct-turbo',
      'meta-llama/meta-llama-3.1-8b-instruct-turbo',
    ],
    gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
    openai: [
      'gpt-4o',
      'gpt-4o-mini',
      'o1',
      'o1-mini',
      'o3-mini',
      'gpt-4',
      'gpt-4-32k',
      'gpt-4-turbo',
      'gpt-3.5-turbo',
      'gpt-3.5-turbo-16k',
    ],
  };
}
