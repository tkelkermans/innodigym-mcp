import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';

export const DEFAULT_SESSION_FILE = fileURLToPath(new URL('../.local/session.json', import.meta.url));

export class InnodigymError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'InnodigymError';
  }
}

export function validateToken(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /\s/.test(value)) {
    throw new InnodigymError('INVALID_SESSION', 'The session token is invalid. Run npm run login again.');
  }
  return value;
}

/** Optional accountKey distinguishes repeated email logins without storing the email. */
export async function readSession(file: string): Promise<{ token: string; accountKey?: string } | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size > 16384) throw new Error('Invalid session file');
    if (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())) {
      throw new InnodigymError('SESSION_PERMISSIONS', 'Session file must belong to you and have permissions 600.');
    }
    const session = JSON.parse(await handle.readFile('utf8'));
    const token = validateToken(session?.token);
    const accountKey = session?.accountKey;
    if (typeof accountKey === 'string' && /^[0-9a-f]{64}$/.test(accountKey)) return { token, accountKey };
    return { token };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof InnodigymError) throw error;
    throw new InnodigymError('INVALID_SESSION', 'Cannot read the session file. Run npm run login again.');
  } finally {
    await handle?.close();
  }
}

export async function readToken(file: string): Promise<string | undefined> {
  return (await readSession(file))?.token;
}

export async function saveToken(file: string, token: string, authenticatedEmail?: string): Promise<void> {
  validateToken(token);
  const target = resolve(file);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Session directory must be a real directory.');
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      const accountKey = authenticatedEmail
        ? createHash('sha256').update('email:' + authenticatedEmail.trim().toLowerCase()).digest('hex')
        : undefined;
      await handle.writeFile(JSON.stringify({ token, accountKey, savedAt: new Date().toISOString() }) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporary, 0o600);
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export function sessionFile(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.INNODIGYM_SESSION_FILE || DEFAULT_SESSION_FILE);
}

export function tokenProvider(env: NodeJS.ProcessEnv = process.env): () => Promise<string | undefined> {
  return async () => env.INNODIGYM_TOKEN ? validateToken(env.INNODIGYM_TOKEN) : readToken(sessionFile(env));
}
