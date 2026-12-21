import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const api = 'https://public-api.upwatchly.com/v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const regionCode = /^[A-Z0-9_-]{1,80}$/;
export class VerificationError extends Error {}

function list(input, pattern, name) {
  const values = input.trim().split(/[,\n]/).map(value => value.trim());
  if (values.some(value => !pattern.test(value)) || new Set(values).size !== values.length) {
    throw new VerificationError(`Provide distinct, valid ${name} separated by commas or newlines.`);
  }
  return values;
}

function options(env) {
  const key = env['INPUT_API-KEY']?.trim();
  if (!key || /\s/.test(key)) throw new VerificationError('Provide a REST api-key secret.');
  const ids = list((env.INPUT_MONITORS ?? '').toLowerCase(), uuid, 'monitor UUIDs');
  if (ids.length > 10) throw new VerificationError('Upwatchly accepts at most ten manual checks per minute.');
  const timeout = (env.INPUT_TIMEOUT ?? '120').trim();
  if (!/^[1-9]\d{0,3}$/.test(timeout) || Number(timeout) > 1800) {
    throw new VerificationError('timeout must be a whole number of seconds from 1 to 1800.');
  }
  const regions = env.INPUT_REGIONS?.trim().toUpperCase();
  return { key, ids, timeout: Number(timeout), regions: regions ? list(regions, regionCode, 'region codes') : [] };
}

const hints = {
  401: 'Check the REST key and its expiration.',
  403: 'Check plan, key permissions and allowed operations.',
  404: 'Check the monitor IDs and workspace.',
  409: 'Check whether the monitor is paused.',
  429: 'Check the manual check and API request limits.',
  503: 'Check agent availability for the configured regions.',
};

function client(key, deadline, wait) {
  function remaining() {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new VerificationError('Deployment verification timed out.');
    return ms;
  }

  async function request(path, method = 'GET') {
    const headers = { Authorization: 'Bearer ' + key };
    // A retry must replay the same command, including after a lost POST response.
    if (method === 'POST') headers['Idempotency-Key'] = randomUUID();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await wait(Math.min(500 * attempt, remaining()));
      const signal = AbortSignal.timeout(Math.min(10000, remaining()));
      let response, data;
      try {
        response = await fetch(api + path, { method, headers, signal, redirect: 'error', cache: 'no-store' });
        if (response.ok) data = await response.json();
        else await response.body?.cancel();
      } catch {
        remaining();
        if (attempt < 2) continue;
        throw new VerificationError('Could not read a valid response from Upwatchly.');
      }
      remaining();
      if (!response.ok) {
        if (response.status >= 500 && attempt < 2) continue;
        throw new VerificationError(`HTTP ${response.status}. ${hints[response.status] ?? 'Check the Upwatchly request.'}`);
      }
      const serverTime = Date.parse(response.headers.get('date'));
      if (Number.isFinite(serverTime) && Math.abs(Date.now() - serverTime) > 5000) {
        throw new VerificationError('Synchronize the runner clock before verifying a deployment.');
      }
      return { data, serverTime };
    }
  }
  return { request, remaining };
}

function receipt(state, data, regions) {
  if (typeof data?.operationId !== 'string' || !uuid.test(data.operationId) ||
      (state.operation && state.operation !== data.operationId)) {
    throw new VerificationError('Missing or mismatched operation ID.');
  }
  if (data.status === 'queued' || data.status === 'running') {
    state.operation = data.operationId;
    return;
  }
  if (data.status !== 'succeeded' || data.result?.id !== state.id) {
    throw new VerificationError('The API did not confirm this monitor check.');
  }
  if (data.result.check === 'scheduled') {
    state.scheduled = true;
    return;
  }
  if (data.result.check !== 'success') {
    throw new VerificationError('The monitor check failed or did not finish successfully.');
  }
  if (regions.length) throw new VerificationError('Browser runs cannot confirm named regions. Use a separate step without regions.');
  state.passed = true;
}

function observations(state, history, regions) {
  if (!Array.isArray(history?.data) || history.page?.nextCursor !== null) {
    throw new VerificationError('Incomplete check history. Narrow the verification window.');
  }
  const seen = new Set();
  for (const check of history.data) {
    const timestamp = Date.parse(check?.checkedAt);
    if (!Number.isFinite(timestamp) || typeof check.region !== 'string' ||
        !regionCode.test(check.region.toUpperCase()) || !['up', 'down'].includes(check.status)) {
      throw new VerificationError('Invalid check history.');
    }
    if (timestamp < state.from || timestamp > Date.now()) continue;
    const region = check.region.toUpperCase();
    if (regions.length && !regions.includes(region)) continue;
    if (check.status === 'down') throw new VerificationError(`Monitor reported DOWN in ${region}.`);
    seen.add(region);
  }
  state.passed = seen.size > 0 && regions.every(region => seen.has(region));
}

export async function verify(env, wait = sleep) {
  const { key, ids, timeout, regions } = options(env);
  const { request, remaining } = client(key, Date.now() + timeout * 1000, wait);
  const states = ids.map(id => ({ id, path: '/monitors/' + id + '/checks' }));

  async function advance(state) {
    try {
      if (state.scheduled) {
        const query = new URLSearchParams({ from: new Date(state.from).toISOString(), limit: '100' });
        const { data } = await request(state.path + '?' + query);
        observations(state, data, regions);
      } else if (state.operation) {
        const { data } = await request('/operations/' + state.operation);
        receipt(state, data, regions);
      } else {
        // Scheduled probes have no run ID in history. Exclude even the dispatch millisecond.
        state.from = Date.now() + 1;
        const { data, serverTime } = await request(state.path, 'POST');
        // The HTTP Date header has second precision. A slow runner must not move
        // the lower bound into earlier server seconds.
        if (Number.isFinite(serverTime)) state.from = Math.max(state.from, serverTime + 1);
        receipt(state, data, regions);
      }
      if (state.passed) console.log(`Monitor ${state.id} passed.`);
    } catch (error) {
      if (error instanceof VerificationError) throw new VerificationError(`Monitor ${state.id}. ${error.message}`);
      throw error;
    }
  }

  let pending = states;
  let firstPoll = true;
  while (pending.length) {
    const results = await Promise.allSettled(pending.map(advance));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    pending = pending.filter(state => !state.passed);
    // Pace reads below the 60/minute per-key budget, even with ten monitors.
    if (pending.length) {
      const interval = Math.max(2000, pending.length * 1250);
      const budget = remaining();
      await wait(Math.min(interval, firstPoll ? Math.floor(budget / 2) : budget));
      firstPoll = false;
    }
  }
}
