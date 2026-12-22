#!/usr/bin/env node
/**
 * Records the SHAPE of what a coding agent sends, to learn how to identify a run.
 *
 *   node scripts/capture-agent-request.mjs [port=4555] [--deny]
 *
 * Point the agent at it with ANTHROPIC_BASE_URL=http://127.0.0.1:4555 and a fake API key.
 * Prints header names (values only for session-like headers), body keys, metadata and block types.
 * It never prints credentials or message text. --deny answers 403 to show whether the client retries.
 */
import http from 'node:http';

const port = Number(process.argv[2]) || 4555;
const deny = process.argv.includes('--deny');
let n = 0;

const blockTypes = (m) => (typeof m?.content === 'string' ? ['string'] : (m?.content ?? []).map((b) => b?.type));

function sse(res, model) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send('message_start', { message: { id: 'msg_capture', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
}

http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw); } catch { /* not JSON */ }
    const sessionHeaders = Object.fromEntries(Object.entries(req.headers).filter(([k]) => /session/i.test(k)));
    console.log(JSON.stringify({
      n: ++n, method: req.method, url: req.url, headerNames: Object.keys(req.headers), sessionHeaders,
      bodyKeys: Object.keys(body), metadata: body.metadata, stream: body.stream === true, bytes: raw.length,
      messages: (body.messages ?? []).map((m) => ({ role: m.role, blocks: blockTypes(m) })),
    }));
    if (!String(req.url).startsWith('/v1/messages') || String(req.url).includes('count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
    }
    if (deny) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', code: 'circuit_open', message: 'Tokenistt stopped this run (capture test).' } }));
    }
    if (body.stream) return sse(res, body.model);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_capture', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
}).listen(port, '127.0.0.1', () => console.error(`capture server on http://127.0.0.1:${port}${deny ? ' (deny mode)' : ''}`));
