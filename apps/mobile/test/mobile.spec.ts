import { describe, expect, it, vi } from 'vitest';
import { permissionsOf } from '../../../packages/shared/src/permissions';
import { customerTabs, menuFor } from '../src/menu';
import { createSession } from '../src/session';
import { adenIso, createSubmit, orderBody } from '../src/orders';

const json = (status: number, body: object = {}) => new Response(JSON.stringify(body), { status });
function setup(refresh: () => Response) {
  let saved: string | null = JSON.stringify({ accessToken: 'old', refreshToken: 'r1' });
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/auth/refresh')) return refresh();
    return (init.headers as Record<string, string>).authorization === 'Bearer new' ? json(200) : json(401);
  });
  const onSignedOut = vi.fn();
  const session = createSession({ baseUrl: '', fetch: fetch as never, locale: () => 'ar', onSignedOut,
    store: { get: async () => saved, set: async (v) => { saved = v; }, clear: async () => { saved = null; } } });
  const refreshes = () => fetch.mock.calls.filter(([u]) => u.endsWith('/auth/refresh')).length;
  return { session, refreshes, onSignedOut, saved: () => saved };
}

describe('session (SRS 15.1)', () => {
  it('refreshes once for parallel 401s and stores the rotated pair', async () => {
    const s = setup(() => json(200, { accessToken: 'new', refreshToken: 'r2' }));
    await Promise.all(['/a', '/b', '/c'].map((p) => s.session.request('GET', p)));
    expect(s.refreshes()).toBe(1);
    expect(s.saved()).toContain('r2');
  });
  it('clears the store when refresh is rejected', async () => {
    const s = setup(() => json(401));
    await expect(s.session.request('GET', '/a')).rejects.toMatchObject({ status: 401 });
    expect(s.saved()).toBeNull();
    expect(s.onSignedOut).toHaveBeenCalled();
  });
  it('keeps the session on a server error', async () => {
    const s = setup(() => json(503));
    await expect(s.session.request('GET', '/a')).rejects.toBeTruthy();
    expect(s.saved()).toContain('r1');
  });
});

describe('menu by role (SRS 3.3)', () => {
  const keys = (p: string[]) => menuFor(p).map((i) => i.key);
  it('hides sales and finance from technicians', () =>
    expect(keys(permissionsOf('TECHNICIAN'))).toEqual(['repairs', 'stock', 'customers']));
  it('gives accountants no repairs or buyback', () => expect(keys(permissionsOf('ACCOUNTANT'))).toEqual(['stock', 'finance']));
  it('shows customer items only without permissions', () => expect(keys([])).toEqual(['shop', 'orders', 'requests']));
});

describe('submit (SRS 6.2, 14.5)', () => {
  it('reuses the key after a lost reply and renews it after success', async () => {
    let n = 0, fail = true;
    const sent: string[] = [];
    const submit = createSubmit(() => `k${++n}`, async <T>(_m: string, _p: string, _b?: object, h?: Record<string, string>) => {
      sent.push(h!['idempotency-key']);
      if (fail) { fail = false; throw new TypeError('offline'); }
      return {} as T;
    });
    await expect(submit('/o', {})).rejects.toThrow();
    await submit('/o', {});
    await submit('/o', {});
    expect(sent).toEqual(['k1', 'k1', 'k2']);
  });
  it('builds MOBILE_APP orders with a matching payment method (SRS 6.1)', () => {
    expect(orderBody({ v: 2 }, false)).toMatchObject({ channel: 'MOBILE_APP', paymentMethod: 'CASH' });
    expect(orderBody({ v: 1 }, false, { recipientName: 'a', recipientPhone: '7', address: 'x' }).paymentMethod).toBe('CASH_ON_DELIVERY');
  });
  it('reads transfer time as Asia/Aden (SRS 4.3)', () =>
    expect(new Date(adenIso('2026-12-30 14:00')).toISOString()).toBe('2026-12-30T11:00:00.000Z'));
});

it('gives a visitor the catalog only (SRS 3.1)', () => expect(customerTabs(true)).toEqual(['shop', 'services']));
