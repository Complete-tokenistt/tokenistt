/**
 * A stand-in for the Anthropic API, for demonstrating the runaway breaker without a paid key.
 * It is SIMULATED: it never calls a model. It answers with scripted tool calls:
 *
 *   - the simulated "stuck" agent is always asked to run the same failing command;
 *   - the simulated "healthy" agent is asked to read a different file each turn;
 *   - a real coding agent that offers a Bash tool is asked to run FAIL_COMMAND every time. The command only
 *     prints a line and exits with code 1.
 */
import http from 'node:http';

export const MODEL = 'demo-agent-model'; // deliberately unpriced: no made-up prices
export const FAIL_COMMAND = `node -e "console.log('FAIL pricing.test: expected 0.0105, got 0.0110'); process.exit(1)"`;

let ids = 0;

/** The next scripted assistant turn for a request. */
export function nextTurn(body) {
  const system = JSON.stringify(body.system ?? '');
  const tools = (body.tools ?? []).map((t) => t.name);
  const turns = (body.messages ?? []).filter((m) => m.role === 'assistant').length;
  const use = (name, input) => ({ type: 'tool_use', id: `toolu_demo_${++ids}`, name, input });
  if (system.includes('SIM healthy')) return use('Read', { file_path: `src/module-${turns + 1}.ts` });
  if (system.includes('SIM stuck')) return use('Bash', { command: 'npm test' });
  if (tools.includes('Bash')) return use('Bash', { command: FAIL_COMMAND, description: 'Run the failing test' });
  return { type: 'text', text: 'ok' }; // side requests such as titles
}

function respond(res, body) {
  const block = nextTurn(body);
  const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
  const message = { id: `msg_demo_${Date.now()}_${ids}`, type: 'message', role: 'assistant', model: body.model ?? MODEL };
  const usage = { input_tokens: 400, output_tokens: 40 };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop, stop_sequence: null, usage }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } });
  if (block.type === 'tool_use') {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  send('message_stop', {});
  res.end();
}

export function startFakeAnthropic(port) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* empty body */ }
      if (req.method !== 'POST' || !String(req.url).startsWith('/v1/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
      }
      respond(res, body);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
