import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.js';
import { InnodigymClient } from '../src/client.js';
import { InnodigymService } from '../src/service.js';

test('actual stdio server negotiates and advertises current workflows alongside existing tools', async () => {
  const client = new Client({ name: 'innodigym-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    env: { INNODIGYM_SESSION_FILE: fileURLToPath(new URL('../.local/test-missing-session.json', import.meta.url)), INNODIGYM_TIMEZONE: 'Europe/Zurich' },
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = new Set(listed.tools.map(tool => tool.name));
    assert.equal(client.getServerVersion()?.version, '0.3.0');
    for (const name of ['list_trainingpeaks_imports','get_trainingpeaks_import','list_trainingpeaks_mappings']) {
      assert.equal(listed.tools.find(t => t.name === name)?.annotations?.readOnlyHint, true, name);
    }
    assert.equal(listed.tools.find(t => t.name === 'sync_trainingpeaks_workout')?.annotations?.readOnlyHint, false);
    for (const name of ['create_workout','edit_workout','clone_workout','create_plan_draft','list_plan_drafts','get_plan_draft','publish_plan_draft','import_trainingpeaks_workout','compare_exercise_history']) assert.ok(names.has(name), name);
    assert.equal(listed.tools.find(t => t.name === 'create_workout')?.annotations?.readOnlyHint, false);
    assert.equal(listed.tools.find(t => t.name === 'get_profile')?.annotations?.readOnlyHint, true);
    const status = await client.callTool({ name: 'get_connection_status', arguments: {} });
    assert.equal(status.isError, undefined);
    assert.equal(status.structuredContent?.configured, false);
    const profile = await client.callTool({ name: 'get_profile', arguments: {} });
    assert.equal(profile.isError, true);
    assert.equal(profile.structuredContent?.error, 'AUTH_REQUIRED');
  } finally { await client.close(); }
});

test('MCP validation rejects impossible dates and identity injection before API calls', async () => {
  let requests = 0;
  const service = new InnodigymService(new InnodigymClient(async () => 'test-token', async () => {
    requests++;
    return new Response(JSON.stringify({ code: 200, data: [] }));
  }));
  const server = createServer(service);
  const client = new Client({ name: 'validation-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const invalid = await client.callTool({ name: 'list_history', arguments: { start_date: '2026-02-30', end_date: '2026-12-01' } });
    assert.equal(invalid.isError, true);
    const injection = await client.callTool({ name: 'create_workout', arguments: {
      id: 12, name: 'Attempted update', exercises: [{ exercise_id: 1, count: 10, load_kg: 5 }],
    } });
    assert.equal(injection.isError, true);
    assert.equal(requests, 0);
  } finally { await client.close(); await server.close(); }
});

test('MCP returns profile and encoded history requests with credentials redacted', async () => {
  const paths: URL[] = [];
  const api = new InnodigymClient(async () => 'test-token', async url => {
    const request = new URL(String(url)); paths.push(request);
    const data = request.pathname.endsWith('/list') ? [{ sportRecordId: 12 }] : { nickName: 'Fixture', token: 'must-never-return' };
    return new Response(JSON.stringify({ code: 200, data }));
  });
  const server = createServer(new InnodigymService(api));
  const client = new Client({ name: 'data-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  try {
    const profile = await client.callTool({ name: 'get_profile', arguments: {} });
    assert.doesNotMatch(JSON.stringify(profile), /must-never-return/);
    const history = await client.callTool({ name: 'list_history', arguments: { start_date: '2026-12-01', end_date: '2026-12-02', limit: 1 } });
    assert.equal(history.structuredContent?.possibly_truncated, true);
    const request = paths.find(url => url.pathname.endsWith('/record/list'));
    assert.equal(request?.searchParams.get('startTime'), '2026-12-01 00:00:00');
    assert.equal(request?.searchParams.get('endTime'), '2026-12-02 23:59:59');
  } finally { await client.close(); await server.close(); }
});
