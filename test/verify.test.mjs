import assert from 'node:assert/strict';
import test from 'node:test';
import { verify } from '../verify.mjs';

const api = 'https://public-api.upwatchly.com/v1';
const id = 'edb4ede8-a544-4428-88e6-c4d9522a21dd';
const other = '73474ffd-f06f-43af-a4de-6de69644dd78';
const operationId = '28a28c40-b06b-4f10-9ecb-6196100a5fb7';
const env = { 'INPUT_API-KEY': 'fixture', INPUT_MONITORS: id };
const queued = { status: 'queued', operationId };
const result = (check, monitor = id, operation = operationId) =>
  ({ status: 'succeeded', operationId: operation, result: { id: monitor, check } });
const sample = (region = 'EU', status = 'up', time = Date.now() - 1) =>
  ({ region, status, checkedAt: new Date(time).toISOString() });
const history = (...data) => ({ data, page: { nextCursor: null } });

function setup(t, respond) {
  let clock = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => clock);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, ...init });
    const reply = respond(url, init, calls.length);
    return reply instanceof Response ? reply : Response.json(reply);
  });
  const run = input => verify({ ...env, ...input }, async ms => { clock += ms; });
  return { run, calls };
}

test('a scheduled receipt alone cannot pass, and stale observations are ignored', async t => {
  const { run, calls } = setup(t, (_url, _init, n) => {
    if (n === 1) return result('scheduled');
    if (n === 2) return history(sample('EU', 'up', Date.UTC(2026, 0, 1)));
    return history(sample());
  });
  await run();
  assert.equal(calls.length, 3);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, api + '/monitors/' + id + '/checks');
  assert.equal(calls[0].headers.Authorization, 'Bearer fixture');
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[1].method, 'GET');
  assert.equal(new URL(calls[1].url).searchParams.get('from'), '2026-01-01T00:00:00.001Z');
});

test('all required regions must pass, unrelated regions are ignored', async t => {
  const { run, calls } = setup(t, (_, __, n) => n === 1 ? result('scheduled') :
    n === 2 ? history(sample(), sample('RU', 'down')) : history(sample(), sample('NA')));
  await run({ INPUT_REGIONS: 'eu, NA' });
  assert.equal(calls.length, 3);
});

test('a fresh failure blocks deployment even alongside a passing region', async t => {
  const { run } = setup(t, (_, __, n) => n === 1 ? result('scheduled') : history(sample(), sample('NA', 'down')));
  await assert.rejects(run(), /DOWN in NA/);
});

test('browser checks follow the exact operation and validate the final result', async t => {
  const { run, calls } = setup(t, (_, __, n) => [queued, { ...queued, status: 'running' }, result('success')][n - 1]);
  await run();
  assert.equal(calls.length, 3);
  for (const call of calls.slice(1)) {
    assert.equal(call.url, api + '/operations/' + operationId);
    assert.equal(call.method, 'GET');
  }
});

test('queued command success is distinct from an unsuccessful measurement', async t => {
  for (const check of ['timeout', 'failure', 'error', 'unknown']) {
    await t.test(check, async t => {
      const { run } = setup(t, (_, __, n) => n === 1 ? queued : result(check));
      await assert.rejects(run(), /monitor check failed/);
    });
  }
});

test('named regions cannot silently pass on a single browser run', async t => {
  const { run } = setup(t, () => result('success'));
  await assert.rejects(run({ INPUT_REGIONS: 'EU' }), /cannot confirm named regions/);
});

test('never accepts foreign receipts, invalid operations or truncated history', async t => {
  for (const [name, reply] of Object.entries({
    monitor: result('success', other), operation: result('success', id, other),
    cancelled: { ...queued, status: 'cancelled' }, failed: { ...queued, status: 'failed' },
    malformed: { ...queued, operationId: '../x' }, missing: {}, truncated: { data: [], page: { nextCursor: 'next' } },
  })) {
    await t.test(name, async t => {
      const { run } = setup(t, (_, __, n) => n === 1 ? (name === 'truncated' ? result('scheduled') : queued) : reply);
      await assert.rejects(run());
    });
  }
});

test('every monitor must pass and completed checks are not polled again', async t => {
  const { run, calls } = setup(t, (url, init, n) => {
    if (url.includes(other)) return result('success', other, other);
    if (init.method === 'POST') return result('scheduled');
    return n === 3 ? history() : history(sample('EU', 'down'));
  });
  await assert.rejects(run({ INPUT_MONITORS: id + '\r\n' + other }), /DOWN/);
  assert.equal(calls.filter(c => c.url.includes(other)).length, 1);
  assert.notEqual(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
});

test('retries use the same idempotency key', async t => {
  const { run, calls } = setup(t, (_, __, n) => {
    if (n === 1) throw new Error('lost response');
    return n === 2 ? new Response(null, { status: 503 }) : result('success');
  });
  await run();
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(c => c.headers['Idempotency-Key'])).size, 1);
});

test('one deadline bounds polling and retries', async t => {
  const { run, calls } = setup(t, () => queued);
  await assert.rejects(run({ INPUT_TIMEOUT: '5' }), /timed out/);
  assert.equal(calls.length, 3);
});

test('rate limits fail without replay or logging response bodies', async t => {
  const { run, calls } = setup(t, () => new Response('fixture', { status: 429 }));
  await assert.rejects(run(), e => /429/.test(e.message) && !e.message.includes('fixture'));
  assert.equal(calls.length, 1);
});

test('invalid or excessive inputs cause no requests', async t => {
  const { run, calls } = setup(t, () => result('success'));
  for (const input of [
    { 'INPUT_API-KEY': ' ' }, { INPUT_REGIONS: 'EU,eu' }, { INPUT_TIMEOUT: '0' }, { INPUT_TIMEOUT: '1.5' },
    { INPUT_MONITORS: '' }, { INPUT_MONITORS: '../x' }, { INPUT_MONITORS: id + ',' + id.toUpperCase() },
    { INPUT_MONITORS: Array.from({ length: 11 }, (_, i) => i.toString(16) + id.slice(1)).join(',') },
  ]) await assert.rejects(run(input));
  assert.equal(calls.length, 0);
});

test('short deadlines still allow a first poll', async t => {
  const { run, calls } = setup(t, (_, __, n) => n === 1 ? queued : result('success'));
  await run({ INPUT_TIMEOUT: '1' });
  assert.equal(calls.length, 2);
});

test('a slow runner cannot accept a sample from before the server response second', async t => {
  const { run, calls } = setup(t, (_, __, n) => {
    if (n === 1) return Response.json(result('scheduled'), {
      headers: { Date: new Date(Date.now() + 2000).toUTCString() },
    });
    return history(sample());
  });
  await run();
  assert.equal(calls.length, 3);
});

test('rejects excessive clock skew before trusting probe timestamps', async t => {
  const { run } = setup(t, () => Response.json(result('scheduled'), {
    headers: { Date: new Date(Date.now() + 60000).toUTCString() },
  }));
  await assert.rejects(run(), /clock/);
});
