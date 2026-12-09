import assert from 'node:assert/strict';
import { it } from 'node:test';
import { modelConnections } from '../services/modelConnections.js';

it('discovers exact installed Ollama model IDs and keeps catalog suggestions distinct', async () => {
  const request: typeof fetch = async (url, options) => {
    assert.equal(url, 'http://ollama.internal/v1/models');
    assert.equal(options?.redirect, 'error');
    return Response.json({ data: [{ id: 'llama3:latest' }, { id: 'tokenistt-nano-v1.1:latest' }, { id: 'llama3:latest' }, { id: 'bad model' }] });
  };
  const connections = await modelConnections(['mock', 'ollama', 'openai'], { OLLAMA_BASE_URL: 'http://ollama.internal/v1/' }, request);
  assert.equal(connections.ollama, 'ready');
  assert.deepEqual(connections.options.slice(0, 3), [
    { provider: 'mock', model: 'mock:echo', source: 'mock' },
    { provider: 'ollama', model: 'ollama:tokenistt-nano-v1.1:latest', source: 'installed' },
    { provider: 'ollama', model: 'ollama:llama3:latest', source: 'installed' },
  ]);
  assert.ok(connections.options.some((option) => option.provider === 'openai' && option.source === 'catalog'));
});

it('distinguishes an empty Ollama server from an unreachable or unconfigured one', async () => {
  const off: typeof fetch = async () => { throw new Error('unreachable'); };
  assert.equal((await modelConnections(['mock'], {}, off)).ollama, 'not_configured');
  const unavailable = await modelConnections(['mock', 'ollama'], {}, off);
  assert.equal(unavailable.ollama, 'unreachable');
  assert.deepEqual(unavailable.options.map((option) => option.model), ['mock:echo']);
  assert.equal((await modelConnections(['ollama'], {}, async () => Response.json({ data: [] }))).ollama, 'empty');
});
