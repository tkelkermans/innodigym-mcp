import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { InnodigymError, readSession } from './auth.js';
import { InnodigymClient, isRow } from './client.js';

/** Pin remote reads and writes to the same verified login as private local data. */
export async function privateAccount(client: InnodigymClient, root: string, credentialFile: string) {
  const token = await client.getToken();
  if (!token) throw new InnodigymError('AUTH_REQUIRED', 'Sign in to access local account data.');
  const api = client.withToken(token);
  if (!isRow(await api.request('app/getInfo'))) throw new InnodigymError('INVALID_PROFILE', 'The API did not return an authenticated profile.');
  const session = process.env.INNODIGYM_TOKEN === token ? undefined : await readSession(credentialFile);
  const key = session?.token === token ? session.accountKey : undefined;
  const scope = key ?? createHash('sha256').update('session:' + token).digest('hex');
  return { api, dir: join(root, scope), storage_scope: key ? 'account' as const : 'login_session' as const };
}
