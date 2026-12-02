import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, chmod, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readToken, saveToken, tokenProvider, validateToken } from '../src/auth.js';

test('session persistence stores token only, with private permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'innodigym-auth-'));
  try {
    const path = join(dir, 'private', 'session.json');
    await saveToken(path, 'fixture-token');
    assert.equal(await readToken(path), 'fixture-token');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, 'private'))).mode & 0o777, 0o700);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path, 'utf8'))).sort(), ['savedAt', 'token']);
    await saveToken(path, 'replacement-token');
    assert.equal(await readToken(path), 'replacement-token');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('missing file is unconfigured; broad permissions and symlinks fail closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'innodigym-auth-'));
  try {
    assert.equal(await readToken(join(dir, 'absent')), undefined);
    const path = join(dir, 'session.json');
    await saveToken(path, 'test-token');
    await chmod(path, 0o644);
    await assert.rejects(readToken(path), /permissions 600/);
    await chmod(path, 0o600);
    const alias = join(dir, 'alias');
    await symlink(path, alias);
    await assert.rejects(readToken(alias), /Cannot read the session file/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('corrupt session files never leak their contents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'innodigym-auth-'));
  try {
    const path = join(dir, 'session.json');
    await writeFile(path, 'super-secret malformed JSON', { mode: 0o600 });
    await assert.rejects(readToken(path), error => !String(error).includes('super-secret'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('invalid tokens reject whitespace/header injection and excessive size', () => {
  for (const value of ['', 'Bearer token', 'token\r\nInjected: value', 'x'.repeat(8193), null]) {
    assert.throws(() => validateToken(value));
  }
  assert.equal(validateToken('abc.def-123'), 'abc.def-123');
});

test('environment token takes precedence over session file without mutation', async () => {
  const env = { INNODIGYM_TOKEN: 'environment-token', INNODIGYM_SESSION_FILE: '/nonexistent/session.json' };
  assert.equal(await tokenProvider(env)(), 'environment-token');
});
