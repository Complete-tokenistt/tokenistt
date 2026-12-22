
import { randomUUID } from 'node:crypto';

const { SIMULATED_VIRTUAL_KEY: key } = process.env;
if (!key || process.env.CONFIRM_DEMO_ORG !== 'yes') {
  throw new Error('Set SIMULATED_VIRTUAL_KEY for a dedicated demo organization and CONFIRM_DEMO_ORG=yes.');
}
const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
async function post(path, body) {
  const response = await fetch(gateway + '/v1/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(path + ': ' + (data.error?.message ?? response.status));
  return data;
}

// Deliberately invented costs and conversion patterns for the presentation.
const patterns = [
  { topic: 'pricing', visitors: 14, leads: 10, customers: 6, calls: 2 },
  { topic: 'features', visitors: 16, leads: 7, customers: 2, calls: 3 },
  { topic: 'integrations', visitors: 8, leads: 4, customers: 2, calls: 3 },
  { topic: 'support', visitors: 10, leads: 1, customers: 0, calls: 6 },
  { topic: 'off_topic', visitors: 9, leads: 0, customers: 0, calls: 4 },
];
const events = [];
const conversions = [];
for (const pattern of patterns) {
  for (let index = 0; index < pattern.visitors; index++) {
    const visitor = randomUUID();
    const session = randomUUID();
    const lead = index < pattern.leads ? randomUUID() : null;
    const customer = index < pattern.customers ? randomUUID() : null;
    const occurredAt = Date.now() - (index + 1) * 86_400_000;
    conversions.push({ visitor, session, topic: pattern.topic, lead, customer });
    for (let call = 0; call < pattern.calls; call++) {
      events.push({
        event_id: randomUUID(), occurred_at: new Date(occurredAt + call * 60_000).toISOString(),
        provider: 'openai', model: 'gpt-4o-mini', input_tokens: 1500 + call * 450, output_tokens: 250 + index * 12,
        attribution: { visitor, session, environment: 'simulated', feature: 'website-chat' },
      });
    }
  }
}

const result = await post('ingest/events', { schema_version: 1, source: 'sdk', events });
if (result.accepted !== events.length) {
  throw new Error('Only ' + result.accepted + ' of ' + events.length + ' events were accepted.');
}
for (const { visitor, session, topic, lead, customer } of conversions) {
  await post('journey/topic', { session_id: session, topic });
  if (lead) await post('journey/link', { kind: 'visitor_lead', from_id: visitor, to_id: lead });
  if (customer) await post('journey/link', { kind: 'lead_customer', from_id: lead, to_id: customer });
}
console.log(`Recorded ${events.length} simulated calls across ${conversions.length} visitors. No provider requests were made.`);
