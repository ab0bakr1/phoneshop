import type { Locale } from '@phoneshop/shared';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); }
}
export const currentLocale = (): Locale => (document.documentElement.lang === 'en' ? 'en' : 'ar');
const csrf = () => document.cookie.split('; ').find((c) => c.startsWith('csrf_token='))?.slice(11) ?? '';

function send(method: string, path: string, body?: object, headers: Record<string, string> = {}) {
  const form = body instanceof FormData; // the browser sets the multipart boundary itself
  return fetch('/api' + path, {
    method, body: form ? body : body && JSON.stringify(body),
    headers: { ...(!form && { 'content-type': 'application/json' }), 'accept-language': currentLocale(),
      'x-client-type': 'WEB', 'x-csrf-token': csrf(), ...headers },
  });
}

/** One refresh at a time, across tabs: a parallel refresh counts as token reuse. */
function refreshAndRetry(retry: () => Promise<Response>) {
  return navigator.locks.request('auth-refresh', async () => {
    const again = await retry(); // another tab may have refreshed while we waited
    if (again.status !== 401) return again;
    const refreshed = await send('POST', '/auth/refresh', {});
    return refreshed.ok ? retry() : again;
  });
}

export async function api<T>(method: string, path: string, body?: object, headers?: Record<string, string>): Promise<T> {
  const run = () => send(method, path, body, headers);
  let res = await run();
  if (res.status === 401 && path !== '/auth/login') res = await refreshAndRetry(run);
  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;
  const error = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/auth/login') location.assign(location.pathname.startsWith('/admin') ? '/admin/login' : '/login');
  if (error.code === 'PASSWORD_CHANGE_REQUIRED') location.assign('/change-password');
  throw new ApiError(res.status, error.code ?? '', error.message ?? '', error.details);
}
