
import { createServer } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const { TOKENISTT_VIRTUAL_KEY: key, DEMO_COOKIE_SECRET: secret } = process.env;
if (!key || !secret || secret.length < 32) throw new Error('Set TOKENISTT_VIRTUAL_KEY and a DEMO_COOKIE_SECRET of at least 32 characters.');
const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const port = Number(process.env.DEMO_PORT ?? 3090);
const mock = process.env.DEMO_MOCK === '1';
const model = mock ? 'mock:echo' : 'openai:gpt-4o-mini';
const topics = ['pricing', 'features', 'integrations', 'support', 'off_topic', 'other'];
const messageLimit = 12;
const globalLimit = 120;
let totalMessages = 0;
const visitors = new Map();
const html = await readFile(new URL('./index.html', import.meta.url));
const js = await readFile(new URL('./client.js', import.meta.url));

const signature = visitor => createHmac('sha256', secret).update(visitor).digest('hex');
function getVisitor(req) {
  const match = /(?:^|;\s*)journey_demo=([a-f0-9-]{36})\.([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '');
  if (match && timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(match[1])))) return match[1];
  return randomUUID();
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Enter a message.'), { status: 400 }); }
}

async function api(path, body, headers = {}, retryMissing = false) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(gateway + '/v1/' + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25_000),
    });
    const data = await response.json();
    if (response.ok) return data;
    if (!retryMissing || response.status !== 404 || attempt === 2) {
      throw new Error(data.error?.message ?? 'Gateway request failed.');
    }
    await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
  }
}

async function completion(visitor, state, messages, classifier = false) {
  const data = await api('chat/completions', {
    model, messages, max_tokens: classifier ? 12 : 160,
  }, {
    'x-tokenistt-visitor': visitor,
    'x-tokenistt-session': state.session,
    'x-tokenistt-feature': classifier ? 'topic-classifier' : 'website-chat',
  });
  const usage = data._tokenistt;
  if (!usage || usage.cost_status === 'COST_UNAVAILABLE' || typeof usage.cost_usd !== 'number') {
    state.unpriced++;
  } else {
    state[classifier ? 'overhead' : 'chatCost'] += usage.cost_usd;
  }
  return data.choices?.[0]?.message?.content?.trim() ?? '';
}

function view(visitor, state) {
  return {
    mock,
    visitor, stage: state?.stage ?? 'visitor',
    chatCost: state?.chatCost ?? 0, overhead: state?.overhead ?? 0, unpriced: state?.unpriced ?? 0,
    canConvert: Boolean(state?.hadChat), remaining: Math.min(globalLimit - totalMessages, messageLimit - (state?.messages ?? 0)),
  };
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  const visitor = getVisitor(req);
  const url = req.url;
  if (req.method === 'GET' && (url === '/' || url === '/client.js')) {
    if (url === '/') res.setHeader('Set-Cookie', `journey_demo=${visitor}.${signature(visitor)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`);
    res.writeHead(200, { 'Content-Type': url === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' });
    return res.end(url === '/' ? html : js);
  }
  let state = visitors.get(visitor);
  if (req.method === 'GET' && url === '/api/state') return send(res, 200, view(visitor, state));
  if (req.method !== 'POST' || !['/api/chat', '/api/trial', '/api/upgrade'].includes(url)) {
    return send(res, 404, { error: 'Page not found.' });
  }
  if (req.headers.origin !== 'http://' + req.headers.host || !['localhost:' + port, '127.0.0.1:' + port].includes(req.headers.host)) {
    return send(res, 403, { error: 'Open the demo from its localhost URL.' });
  }
  if (state?.busy) return send(res, 409, { error: 'A request is already running.' });
  if (!state) {
    if (url !== '/api/chat') return send(res, 409, { error: 'Send a chat message first.' });
    if (totalMessages >= globalLimit) return send(res, 429, { error: 'Demo message limit reached.' });
  }
  let locked = false;
  try {
    if (url === '/api/chat') {
      const body = await readJson(req);
      const message = typeof body?.message === 'string' ? body.message.trim() : '';
      if (message.length < 1 || message.length > 500) return send(res, 400, { error: 'Send 1 to 500 characters.' });
      // Recheck after reading the body, before reserving the model calls.
      state = visitors.get(visitor);
      if (state?.busy) return send(res, 409, { error: 'A request is already running.' });
      if (totalMessages >= globalLimit || (state?.messages ?? 0) >= messageLimit) {
        return send(res, 429, { error: 'Demo message limit reached.' });
      }
      if (!state) {
        state = { session: randomUUID(), lead: randomUUID(), customer: randomUUID(), stage: 'visitor',
          messages: 0, chatCost: 0, overhead: 0, unpriced: 0, hadChat: false, busy: false };
        visitors.set(visitor, state);
      }
      state.busy = locked = true;
      totalMessages++;
      state.messages++;
      const modelReply = await completion(visitor, state, [
        { role: 'system', content: 'You answer questions about Relay Desk, a fictional shared support inbox. It has assignments, saved replies and Slack notifications. Free trial is 14 days. Pro costs $29/month. Keep replies concise and do not request personal details.' },
        { role: 'user', content: message },
      ]);
      state.hadChat = true;
      const mockTopic = /pric|cost|\bpro\b|trial/i.test(message) ? 'pricing'
        : /slack|integrat/i.test(message) ? 'integrations'
        : /assign|repl|feature/i.test(message) ? 'features' : 'other';
      const previewReplies = {
        pricing: 'You can try Relay Desk free for 14 days. Pro is $29 per month.',
        integrations: 'Relay Desk can send Slack notifications when your team needs to follow up.',
        features: 'Relay Desk combines a shared inbox, conversation assignments, and saved replies.',
        other: 'I can help with Relay Desk pricing, shared inbox features, and Slack notifications.',
      };
      const reply = mock ? previewReplies[mockTopic] : modelReply;
      let topic;
      try {
        const label = await completion(visitor, state, [
          { role: 'system', content: 'Classify the following message. Return only one exact label: ' + topics.join(', ') + '.' },
          { role: 'user', content: mock ? mockTopic : message },
        ], true);
        const candidate = mock ? label.replace(/^mock reply: /, '') : label;
        topic = topics.includes(candidate) ? candidate : 'other';
        await api('journey/topic', { session_id: state.session, topic }, {}, true);
      } catch {
        topic = undefined;
      }
      return send(res, 200, { ...view(visitor, state), reply, topic });
    }
    if (!state.hadChat) return send(res, 409, { error: 'Send a chat message first.' });
    state.busy = locked = true;
    if (url === '/api/trial' && state.stage === 'visitor') {
      await api('journey/link', { kind: 'visitor_lead', from_id: visitor, to_id: state.lead }, {}, true);
      state.stage = 'lead';
    } else if (url === '/api/upgrade' && state.stage === 'lead') {
      await api('journey/link', { kind: 'lead_customer', from_id: state.lead, to_id: state.customer }, {}, true);
      state.stage = 'customer';
    } else if (url === '/api/upgrade' && state.stage === 'visitor') {
      return send(res, 409, { error: 'Start the trial first.' });
    }
    return send(res, 200, view(visitor, state));
  } catch (error) {
    return send(res, error.status ?? 502, { ...view(visitor, state), error: error.message });
  } finally {
    if (state && locked) state.busy = false;
  }
});

server.listen(port, '127.0.0.1', () => console.log('Relay Desk demo at http://127.0.0.1:' + port));
