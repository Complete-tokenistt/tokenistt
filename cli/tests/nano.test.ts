import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import type { ContextPackage } from '../src/context/engine.js';
import { addedLines } from '../src/memory/nano-prompts.js';
import { nanoContext, nanoProfile, reviewStandards } from '../src/memory/nano.js';
import { openDatabase } from '../src/store/db.js';
import { tempDir } from './helpers.js';

it('assigns review anchors to added code across files and hunks', () => {
  const diff = [
    'diff --git a/src/main.ts b/src/main.ts', '--- a/src/main.ts', '+++ b/src/main.ts',
    '@@ -3,3 +3,4 @@', ' keep', '- old', '+ replacement', '+', ' tail',
    '@@ -12,0 +14 @@', '+++ this is added code', '\\ No newline at end of file',
    'diff --git a/src/new file.ts b/src/new file.ts', '--- /dev/null', '+++ b/src/new file.ts\t',
    '@@ -0,0 +1 @@', '+newFile()',
  ].join('\r\n');
  assert.deepEqual(addedLines(diff), [
    { id: 0, path: 'src/main.ts', line: 4, text: ' replacement' },
    { id: 1, path: 'src/main.ts', line: 14, text: '++ this is added code' },
    { id: 2, path: 'src/new file.ts', line: 1, text: 'newFile()' },
  ]);
});

it('keeps only findings grounded in the patch and confirmed by review', async () => {
  const repo = tempDir();
  try {
    writeFileSync(join(repo.dir, 'AGENTS.md'), '# Rules\nNever use console.log.\nUse the application logger.\n');
    const patch = '--- a/src/example.ts\n+++ b/src/example.ts\n@@ -8,0 +9,2 @@\n+console.log("progress");\n+logger.info("begin");';
    const pending = [
      { findings: [{ lineId: 0, standardId: 0 }, { lineId: 1, standardId: 1 }, { lineId: 0, standardId: 0 }, { lineId: 200, standardId: 0 }] },
      { reason: 'The line calls console.log.', violation: true },
      { reason: 'The line uses the application logger.', violation: false },
    ];
    const inputs: Array<{ model: string; messages: Array<{ content: string }> }> = [];
    const request: typeof fetch = async (_url, args) => {
      inputs.push(JSON.parse(String(args?.body)));
      return Response.json({ message: { content: JSON.stringify(pending.shift()) } });
    };
    const review = await reviewStandards(repo.dir, patch, request);
    assert.match(review, /src\/example\.ts:9 violates: Never use console\.log\./);
    assert.doesNotMatch(review, /example\.ts:10|200/);
    assert.equal(inputs.length, 3);
    assert.deepEqual(JSON.parse(inputs[1]!.messages[1]!.content), { line: 'console.log("progress");', standard: 'Never use console.log.' });
    assert.match(await reviewStandards(repo.dir, '--- a/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed()', request), /no reviewable added lines/);
    assert.equal(inputs.length, 3);
  } finally { repo.cleanup(); }
});

it('constrains evidence IDs, budgets small requests, and keeps their cached selection', async () => {
  const repo = tempDir();
  const db = openDatabase(repo.dir);
  try {
    const pkg: ContextPackage = {
      project: 'example', branch: 'main', commit: null, task: { text: 'Inspect the input parser', basis: 'given' },
      budget: { max: 400, used: 20, estimated: true }, graphAvailable: true,
      sections: [{ title: 'Relevant code', items: [{ text: 'Parser source', source: 'src/parser.ts' }, { text: 'Demo assets', source: 'static' }], omitted: 0 }],
    };
    let calls = 0;
    const request: typeof fetch = async (_url, args) => {
      calls++;
      const input = JSON.parse(String(args?.body));
      assert.equal(input.model, nanoProfile().name);
      assert.equal(input.options.num_ctx, 4096);
      assert.deepEqual(input.format.properties.ids.items.enum, [0, 1]);
      return Response.json({ message: { content: '{"ids":[0]}' } });
    };
    assert.match(await nanoContext(repo.dir, db, pkg, request), /fresh[\s\S]*Parser source/);
    assert.match(await nanoContext(repo.dir, db, pkg, request), /cached[\s\S]*Parser source/);
    assert.equal(calls, 1);
  } finally { db.close(); repo.cleanup(); }
});

it('keeps the compact model as default and offers a separate refined preset', () => {
  assert.match(nanoProfile({}).modelfile, /^FROM granite4:350m-h/);
  const refined = nanoProfile({ TOKENISTT_NANO_MODEL: 'tokenistt-nano-v1.1' });
  assert.equal(refined.name, 'tokenistt-nano-v1.1');
  assert.match(refined.modelfile, /^FROM granite4:1b-h-q8_0/);
});
