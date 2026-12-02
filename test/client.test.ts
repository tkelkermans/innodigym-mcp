import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InnodigymClient, redact } from '../src/client.js';
import { InnodigymError } from '../src/auth.js';

const json = (data: unknown) => new Response(JSON.stringify(data));

test('requests use the fixed vendor origin, Bearer auth, encoded query, and no redirects', async () => {
  const api = new InnodigymClient(async () => 'test-secret', async (url, init) => {
    const request = new URL(String(url));
    assert.equal(request.origin, 'https://power.renhesports.com');
    assert.equal(request.pathname, '/api/sport/record/list');
    assert.equal(request.searchParams.get('startTime'), '2026-12-01 00:00:00');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-secret');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    return json({ code: 200, success: true, data: [] });
  });
  assert.deepEqual(await api.request('sport/record/list', { query: { startTime: '2026-12-01 00:00:00' } }), []);
});

test('missing credentials fail before any request', async () => {
  const api = new InnodigymClient(async () => undefined, async () => { throw new Error('should not fetch'); });
  await assert.rejects(api.request('app/getInfo'), (e: InnodigymError) => e.code === 'AUTH_REQUIRED');
});

test('HTTP 200 with API code 401 is rejected even when success is true', async () => {
  const api = new InnodigymClient(async () => 'test-token', async () => json({ code: 401, success: true, data: null }));
  await assert.rejects(api.request('app/getInfo'), (e: InnodigymError) => e.code === 'AUTH_EXPIRED');
});

test('HTTP and envelope errors never echo upstream secrets', async () => {
  for (const response of [
    new Response('password=super-secret', { status: 500 }),
    json({ code: 500, success: false, msg: 'password=super-secret', data: null }),
    json({ code: 200, success: false, msg: 'token=super-secret', data: null }),
  ]) {
    const api = new InnodigymClient(async () => 'test-token', async () => response);
    await assert.rejects(api.request('course/custom/save', { method: 'POST', body: {} }), (e: InnodigymError) => {
      assert.doesNotMatch(e.message, /super-secret/);
      return true;
    });
  }
});

test('known validation keys remain actionable', async () => {
  const api = new InnodigymClient(async () => 'token', async () => json({ code: 500, success: false, msg: 'plan_already_exist_ongoing', data: null }));
  await assert.rejects(api.request('plan/save', { method: 'POST', body: {} }), /plan_already_exist_ongoing/);
});

test('write network failures are never retried and explain unknown outcome', async () => {
  let calls = 0;
  const api = new InnodigymClient(async () => 'token', async () => { calls++; throw new Error('Authorization: secret'); });
  await assert.rejects(api.request('plan/save', { method: 'POST', body: {} }), (e: InnodigymError) => {
    assert.equal(e.code, 'NETWORK_ERROR');
    assert.match(e.message, /outcome is unknown/);
    assert.doesNotMatch(e.message, /secret/);
    return true;
  });
  assert.equal(calls, 1);
});

test('malformed, empty, and non-envelope responses fail closed', async () => {
  for (const response of [new Response('not JSON'), json([]), json({ success: true }), new Response(null)]) {
    const api = new InnodigymClient(async () => 'token', async () => response);
    await assert.rejects(api.request('app/getInfo'), (e: InnodigymError) => e.code === 'UPSTREAM_FORMAT');
  }
});

test('oversized responses are bounded even without content-length', async () => {
  const api = new InnodigymClient(async () => 'token', async () => json({ code: 200, data: 'x'.repeat(1000) }), 'en', 100, 100);
  await assert.rejects(api.request('action/list'), (e: InnodigymError) => e.code === 'RESPONSE_TOO_LARGE');
});

test('login sends credentials only to vendor login and returns token without storing password', async () => {
  const api = new InnodigymClient(async () => { throw new Error('must not load token for login'); }, async (url, init) => {
    assert.equal(new URL(String(url)).pathname, '/api/app/login');
    assert.equal(new Headers(init?.headers).has('Authorization'), false);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.accountType, 2);
    assert.equal(body.accountVal, 'test@example.invalid');
    assert.equal(body.password, 'only-for-test');
    return json({ code: 200, data: { token: 'result-token' } });
  });
  assert.equal(await api.login('test@example.invalid', 'only-for-test'), 'result-token');
});

test('exercise catalog merges custom and built-in IDs without duplicates', async () => {
  const api = new InnodigymClient(async () => 'token', async url => {
    const custom = new URL(String(url)).searchParams.get('custom') === 'true';
    return json({ code: 200, data: custom ? [{ id: 1, custom: false }, { id: 2, custom: true }] : [{ id: 1, custom: false }] });
  });
  assert.deepEqual((await api.exercises()).map(x => x.id), [1, 2]);
});

test('tokens/passwords are redacted recursively from structured responses', () => {
  assert.deepEqual(redact({ name: 'Test', token: 'secret', nested: [{ refreshToken: 'secret', count: 3, password: 'secret' }] }), {
    name: 'Test', nested: [{ count: 3 }],
  });
});

test('a live empty-custom-catalog response uses null without breaking the built-in catalog', async () => {
  const api = new InnodigymClient(async () => 'token', async url => {
    const custom = new URL(String(url)).searchParams.get('custom') === 'true';
    return json({ code: 200, success: true, data: custom ? null : [{ id: 501, name: 'Fixture' }] });
  });
  assert.deepEqual(await api.exercises(), [{ id: 501, name: 'Fixture' }]);
});
