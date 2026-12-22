import { OLLAMA_CONFIG } from '../providers/openaiCompat.js';
import { getAvailableModels } from './pricing.js';

type ModelOption = { provider: string; model: string; source: 'mock' | 'installed' | 'catalog' };

/** Catalog entries are suggestions. Ollama model names come from the configured server. */
export async function modelConnections(providers: readonly string[], env = process.env, request = fetch) {
  const options: ModelOption[] = [];
  let ollama: 'not_configured' | 'unreachable' | 'empty' | 'ready' = 'not_configured';
  if (providers.includes('mock')) options.push({ provider: 'mock', model: 'mock:echo', source: 'mock' });
  if (providers.includes('ollama')) {
    ollama = 'unreachable';
    try {
      const base = (env.OLLAMA_BASE_URL || OLLAMA_CONFIG.defaultBaseUrl).replace(/\/+$/, '');
      const headers = env.OLLAMA_API_KEY ? { Authorization: `Bearer ${env.OLLAMA_API_KEY}` } : undefined;
      const response = await request(`${base}/models`, { headers, redirect: 'error', signal: AbortSignal.timeout(3500) });
      if (!response.ok) throw new Error('Ollama model discovery failed');
      const payload = await response.json() as { data?: Array<{ id?: unknown }> };
      if (!Array.isArray(payload.data)) throw new Error('Invalid Ollama model list');
      const ids = [...new Set(payload.data.flatMap((item) => typeof item?.id === 'string' && /^[\w./:@+-]{1,180}$/.test(item.id) ? [item.id] : []))];
      const priority = (id: string) => /^tokenistt-nano-v1\.1(?::|$)/i.test(id) ? 0 : /^tokenistt-nano(?::|-|$)/i.test(id) ? 1 : 2;
      ids.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
      ollama = ids.length ? 'ready' : 'empty';
      options.push(...ids.slice(0, 50).map((id): ModelOption => ({ provider: 'ollama', model: `ollama:${id}`, source: 'installed' })));
    } catch {
      // A disconnected local model server does not make the other providers unavailable.
    }
  }
  const catalog = getAvailableModels();
  for (const provider of providers) {
    if (provider === 'mock' || provider === 'ollama') continue;
    for (const id of (catalog[provider] ?? []).slice(0, 6)) {
      const model = ['openai', 'groq', 'together', 'gemini'].includes(provider) ? `${provider}:${id}` : id;
      options.push({ provider, model, source: 'catalog' });
    }
  }
  return { providers, options, ollama };
}
