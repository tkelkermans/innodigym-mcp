import { InnodigymError, validateToken } from './auth.js';

export const API_BASE = 'https://power.renhesports.com/api/';
export type Row = Record<string, unknown>;
export type TokenProvider = () => Promise<string | undefined>;
export const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Never return credentials if an upstream response echoes them. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!isRow(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/token|password|secret|authorization|credential/i.test(key))
    .map(([key, item]) => [key, redact(item)]));
}

export class InnodigymClient {
  constructor(
    readonly getToken: TokenProvider,
    private readonly fetcher: typeof fetch = fetch,
    readonly language = 'en',
    private readonly timeoutMs = 20_000,
    private readonly maxBytes = 5_000_000,
  ) {}

  withToken(token: string): InnodigymClient {
    validateToken(token);
    return new InnodigymClient(async () => token, this.fetcher, this.language, this.timeoutMs, this.maxBytes);
  }

  async request(path: string, options: {
    method?: 'GET' | 'POST'; query?: Record<string, string | number | boolean>;
    body?: unknown; authenticated?: boolean;
  } = {}): Promise<unknown> {
    if (!/^[a-zA-Z0-9/]+$/.test(path)) throw new Error('Invalid API path.');
    const url = new URL(path, API_BASE);
    url.searchParams.set('languageId', this.language);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (options.authenticated !== false) {
      const token = await this.getToken();
      if (!token) throw new InnodigymError('AUTH_REQUIRED', 'Sign in locally with npm run login, or set INNODIGYM_TOKEN.');
      headers.Authorization = `Bearer ${validateToken(token)}`;
    }
    const isWrite = options.method === 'POST' && path !== 'app/login';
    const uncertain = isWrite ? ' The write outcome is unknown. Check the account before retrying.' : '';
    try {
      const response = await this.fetcher(url, {
        method: options.method ?? 'GET', headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status === 401 || response.status === 403) throw new InnodigymError('AUTH_EXPIRED', 'Innodigym rejected the session. Run npm run login again.');
      if (!response.ok) throw new InnodigymError('UPSTREAM_HTTP', `Innodigym returned HTTP ${response.status}.${uncertain}`);
      if (Number(response.headers.get('content-length')) > this.maxBytes) throw new InnodigymError('RESPONSE_TOO_LARGE', `Innodigym response exceeded the size limit.${uncertain}`);
      const reader = response.body?.getReader();
      if (!reader) throw new InnodigymError('UPSTREAM_FORMAT', `Innodigym returned an empty response.${uncertain}`);
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > this.maxBytes) {
            await reader.cancel();
            throw new InnodigymError('RESPONSE_TOO_LARGE', `Innodigym response exceeded the size limit.${uncertain}`);
          }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      let envelope: unknown;
      try { envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new InnodigymError('UPSTREAM_FORMAT', `Innodigym returned invalid JSON.${uncertain}`); }
      if (!isRow(envelope)) throw new InnodigymError('UPSTREAM_FORMAT', `Innodigym returned an unexpected response.${uncertain}`);
      // A live unauthenticated request returned code=401 with success=true.
      const code = Number(envelope.code);
      if (code === 401 || code === 403) throw new InnodigymError('AUTH_EXPIRED', 'Innodigym rejected the session. Run npm run login again.');
      if (envelope.success === false || envelope.error === true || (envelope.code !== undefined && ![0, 200].includes(code))) {
        // Only echo known error identifiers, never arbitrary text which may contain credentials.
        const key = typeof envelope.msg === 'string' && /^(plan|course|action)_[a-z_]{1,100}$/.test(envelope.msg) ? ` (${envelope.msg})` : '';
        throw new InnodigymError('UPSTREAM_REJECTED', `Innodigym rejected the request${key}. API code: ${Number.isFinite(code) ? code : 'unknown'}.`);
      }
      if (!Object.hasOwn(envelope, 'data')) throw new InnodigymError('UPSTREAM_FORMAT', `Innodigym response is missing data.${uncertain}`);
      return envelope.data;
    } catch (error) {
      if (error instanceof InnodigymError) throw error;
      throw new InnodigymError('NETWORK_ERROR', `Could not reach Innodigym.${uncertain}`);
    }
  }

  async rows(path: string, query?: Record<string, string | number | boolean>, emptyWhenNull = false): Promise<Row[]> {
    const data = await this.request(path, { query });
    // Observed live: action/list?custom=true returns data:null when none exist.
    if (emptyWhenNull && data === null) return [];
    if (!Array.isArray(data) || !data.every(isRow)) throw new InnodigymError('UPSTREAM_FORMAT', 'Expected a list from Innodigym.');
    return data;
  }

  async login(email: string, password: string): Promise<string> {
    const data = await this.request('app/login', {
      method: 'POST', authenticated: false,
      body: { accountType: 2, accountVal: email, password, device: 'Web', deviceId: 'innodigym-mcp', languageId: this.language },
    });
    if (!isRow(data)) throw new InnodigymError('LOGIN_FAILED', 'Innodigym did not return a session.');
    return validateToken(data.token);
  }

  async exercises(): Promise<Row[]> {
    const [builtin, custom] = await Promise.all([
      this.rows('action/list'), this.rows('action/list', { custom: true }, true),
    ]);
    const unique = new Map<string, Row>();
    for (const row of [...builtin, ...custom]) unique.set(String(row.id), row);
    return [...unique.values()];
  }

  async workouts(source: 'official' | 'custom'): Promise<Row[]> {
    return this.rows(source === 'custom' ? 'course/custom/list' : 'course/list');
  }
}
