import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectToolLoop, requestFingerprint } from '../services/breaker/detectors.js';
import { resolveRunId } from '../services/breaker/runId.js';
import { DEFAULT_SETTINGS } from '../services/breaker/types.js';

let seq = 0;
const aTurn = (name: string, input: unknown, result: unknown, extra: unknown[] = [], isError = false) => {
  const id = `toolu_${++seq}`;
  return [
    { role: 'assistant', content: [{ type: 'text', text: `thinking ${seq}` }, { type: 'tool_use', id, name, input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: isError }, ...extra] },
  ];
};
const oTurn = (name: string, args: string, result: string) => {
  const id = `call_${++seq}`;
  return [
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] },
    { role: 'tool', tool_call_id: id, content: result },
  ];
};
const start = [{ role: 'user', content: 'fix the test' }];
const repeat = (n: number, f: (i: number) => unknown[]) => Array.from({ length: n }, (_, i) => f(i)).flat();
const stuck = () => aTurn('Bash', { command: 'npm test' }, '1 failing');

describe('breaker defaults', () => {
  it('match the design', () => {
    assert.equal(DEFAULT_SETTINGS.mode, 'alert_only');
    assert.equal(DEFAULT_SETTINGS.cooldownSeconds, 900);
    assert.deepEqual(DEFAULT_SETTINGS.thresholds, {
      tool_loop: 5, tool_loop_warn: 3, repeat_request: 8, velocity: 90, token_burn: 2_000_000, run_cost: 5, run_length: 2000, error_storm: 6,
    });
  });
});

describe('detectToolLoop', () => {
  it('counts identical Anthropic turns despite different call ids', () => {
    const loop = detectToolLoop([...start, ...repeat(5, stuck)]);
    assert.equal(loop?.count, 5);
    assert.deepEqual(loop?.toolNames, ['Bash']);
  });

  it('counts identical OpenAI turns', () => {
    assert.equal(detectToolLoop([...start, ...repeat(5, () => oTurn('run', '{"c":"npm test"}', 'fail'))])?.count, 5);
  });

  it('ignores argument key order', () => {
    const a = detectToolLoop([...start, ...oTurn('run', '{"a":1,"b":2}', 'x')]);
    const b = detectToolLoop([...start, ...oTurn('run', '{"b":2,"a":1}', 'x')]);
    assert.equal(a?.signature, b?.signature);
  });

  it('resets when the result changes', () => {
    assert.equal(detectToolLoop([...start, ...repeat(4, stuck), ...aTurn('Bash', { command: 'npm test' }, '0 failing')])?.count, 1);
  });

  it('resets when the arguments change', () => {
    assert.equal(detectToolLoop([...start, ...repeat(4, stuck), ...aTurn('Bash', { command: 'npm run lint' }, '1 failing')])?.count, 1);
  });

  it('treats the error flag as part of the result', () => {
    const a = detectToolLoop([...start, ...aTurn('Bash', {}, 'x', [], false)]);
    const b = detectToolLoop([...start, ...aTurn('Bash', {}, 'x', [], true)]);
    assert.notEqual(a?.signature, b?.signature);
  });

  it('treats parallel calls returned in another order as the same turn', () => {
    const turn = (swap: boolean) => {
      const a = `p${++seq}`, b = `p${++seq}`;
      const results = [{ type: 'tool_result', tool_use_id: a, content: 'A' }, { type: 'tool_result', tool_use_id: b, content: 'B' }];
      return [
        { role: 'assistant', content: [{ type: 'tool_use', id: a, name: 'Read', input: { f: 'a' } }, { type: 'tool_use', id: b, name: 'Read', input: { f: 'b' } }] },
        { role: 'user', content: swap ? results.reverse() : results },
      ];
    };
    assert.equal(detectToolLoop([...start, ...turn(false), ...turn(true), ...turn(false)])?.count, 3);
  });

  it('resets after a human types a new instruction', () => {
    assert.equal(detectToolLoop([...start, ...repeat(5, stuck), { role: 'user', content: 'try something else' }]), null);
    assert.equal(detectToolLoop([...start, ...repeat(5, stuck), { role: 'user', content: [{ type: 'text', text: 'stop' }] }]), null);
  });

  it('is not reset by injected text beside a tool result, or by system entries', () => {
    const turns = repeat(5, (i) => [
      ...aTurn('Bash', { command: 'npm test' }, '1 failing', [{ type: 'text', text: `reminder ${i}` }]),
      { role: 'system', content: [{ type: 'text', text: `note ${i}` }] },
    ]);
    assert.equal(detectToolLoop([...start, ...turns])?.count, 5);
  });

  it('ignores cache_control markers inside results', () => {
    const turns = repeat(3, (i) => aTurn('Bash', {}, [{ type: 'text', text: 'same', ...(i === 2 ? { cache_control: { type: 'ephemeral' } } : {}) }]));
    assert.equal(detectToolLoop([...start, ...turns])?.count, 3);
  });

  it('handles images in results', () => {
    const img = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }];
    assert.equal(detectToolLoop([...start, ...repeat(3, () => aTurn('Shot', {}, img))])?.count, 3);
  });

  it('returns null for malformed input instead of throwing', () => {
    for (const bad of [undefined, 'hello', 42, [null], [{ role: 'user', content: null }], [{ role: 'assistant', content: [null] }, { role: 'tool' }],
      [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'nobody', content: 'x' }] }],
      [{ role: 'assistant', content: null, tool_calls: [null, {}] }]]) {
      assert.equal(detectToolLoop(bad), null, JSON.stringify(bad));
    }
  });

  it('ignores a trailing call that has no result yet', () => {
    const pending = { role: 'assistant', content: [{ type: 'tool_use', id: 'zz', name: 'Bash', input: {} }] };
    assert.equal(detectToolLoop([...start, ...repeat(3, stuck), pending])?.count, 3);
  });
});

describe('requestFingerprint', () => {
  const base = { model: 'm', system: 's', messages: [{ role: 'user', content: 'hi' }] };
  it('is stable across key order and irrelevant fields', () => {
    assert.equal(requestFingerprint(base), requestFingerprint({ messages: [{ content: 'hi', role: 'user' }], system: 's', model: 'm', stream: true }));
  });
  it('changes with the model or the messages', () => {
    assert.notEqual(requestFingerprint(base), requestFingerprint({ ...base, model: 'n' }));
    assert.notEqual(requestFingerprint(base), requestFingerprint({ ...base, messages: [{ role: 'user', content: 'yo' }] }));
  });
});

describe('resolveRunId', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';
  it('prefers the explicit header', () => {
    assert.deepEqual(resolveRunId({ 'x-tokenistt-run': 'abc-1', 'x-claude-code-session-id': uuid }, {}, 7n), { runId: 'abc-1', named: true });
  });
  it('reads the Claude Code session header', () => {
    assert.equal(resolveRunId({ 'x-claude-code-session-id': uuid }, {}, 7n).runId, uuid);
  });
  it('reads session_id from metadata.user_id, JSON or legacy form', () => {
    assert.equal(resolveRunId({}, { metadata: { user_id: JSON.stringify({ session_id: uuid }) } }, 7n).runId, uuid);
    assert.equal(resolveRunId({}, { metadata: { user_id: `user_ab_account__session_${uuid}` } }, 7n).runId, uuid);
  });
  it('ignores ids that are too long or have odd characters', () => {
    assert.deepEqual(resolveRunId({ 'x-tokenistt-run': 'a'.repeat(129) }, {}, 7n), { runId: 'key-7', named: false });
    assert.deepEqual(resolveRunId({ 'x-tokenistt-run': 'a b\n*' }, null, 7n), { runId: 'key-7', named: false });
  });
  it('resolves the captured Claude Code request to its session', () => {
    const f = JSON.parse(readFileSync(new URL('./fixtures/claude-code-request.json', import.meta.url), 'utf8'));
    assert.equal(resolveRunId(f.headers, f.body, 7n).runId, uuid);
    assert.equal(resolveRunId({}, f.body, 7n).runId, uuid);
  });
});
