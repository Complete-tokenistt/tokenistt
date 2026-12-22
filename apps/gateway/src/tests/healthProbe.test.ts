import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDbConnection, setMockPool } from '../db/pool.js';

test('the gateway Postgres probe is read-only and always releases acquired clients', async (t) => {
  t.after(() => setMockPool(null));
  const statements: string[] = [];
  const releases: (boolean | undefined)[] = [];
  const client = {
    query: async ({ text }: { text: string }) => { statements.push(text); },
    release: (destroy?: boolean) => { releases.push(destroy); },
  };
  setMockPool({ connect: async () => client });

  assert.equal(await checkDbConnection(), true);
  assert.deepEqual(statements, ['SELECT 1']);
  assert.deepEqual(releases, [undefined]);

  client.query = async () => { throw new Error('database query timed out'); };
  assert.equal(await checkDbConnection(), false);
  assert.deepEqual(releases, [undefined, true]);
});
