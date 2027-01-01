/** SRS 15.1: tokens live in SecureStore only; one refresh at a time (reuse revokes the family). */
export interface Store { get(): Promise<string | null>; set(v: string): Promise<void>; clear(): Promise<void> }
export interface Tokens { accessToken: string; refreshToken: string }
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function createSession(o: { baseUrl: string; store: Store; fetch: typeof fetch; locale: () => string; onSignedOut: () => void }) {
  let refreshing: Promise<void> | null = null;
  let generation = 0; // bumps on login/logout so a late refresh cannot restore an old session

  const read = async (): Promise<Tokens | null> => JSON.parse((await o.store.get()) ?? 'null');
  const send = (method: string, path: string, body?: object, token?: string, headers?: Record<string, string>) =>
    o.fetch(o.baseUrl + path, { method, body: body instanceof FormData ? body : body && JSON.stringify(body),
      headers: { ...(!(body instanceof FormData) && { 'content-type': 'application/json' }), 'accept-language': o.locale(),
        ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  const parse = async <T>(res: Response): Promise<T> => {
    if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;
    const e = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new ApiError(res.status, e.code ?? '', e.message ?? '');
  };
  const signOutLocally = async () => { generation++; await o.store.clear(); o.onSignedOut(); };

  async function rotate(used: string) {
    const started = generation;
    const current = await read();
    if (!current || current.accessToken !== used) return; // already rotated or signed out
    const res = await send('POST', '/auth/refresh', { refreshToken: current.refreshToken });
    if (generation !== started) return;
    if (res.status === 401) return signOutLocally();
    const next = await parse<Tokens>(res); // 5xx or offline: keep the session
    await o.store.set(JSON.stringify(next));
  }

  async function request<T>(method: string, path: string, body?: object, headers?: Record<string, string>): Promise<T> {
    const used = (await read())?.accessToken;
    let res = await send(method, path, body, used, headers);
    if (res.status === 401 && used) {
      refreshing ??= rotate(used).finally(() => { refreshing = null; });
      await refreshing;
      const fresh = (await read())?.accessToken;
      if (fresh && fresh !== used) res = await send(method, path, body, fresh, headers); // same Idempotency-Key
    }
    return parse<T>(res);
  }

  return {
    request,
    hasSession: async () => (await read()) !== null,
    async login(phone: string, password: string) {
      const tokens = await parse<Tokens>(await send('POST', '/auth/login', { phone, password, clientType: 'MOBILE' }));
      generation++;
      await o.store.set(JSON.stringify(tokens));
    },
    async logout() {
      try { await request('POST', '/auth/logout'); } finally { await signOutLocally(); }
    },
  };
}
