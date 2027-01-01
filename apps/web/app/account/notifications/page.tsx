'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatShopDateTime } from '@phoneshop/shared';
import { api } from '../../../lib/api';
import { useSave } from '../../../lib/catalog';
import { useUi } from '../../../lib/ui';

interface Note { id: string; title: string; body: string; createdAt: string; readAt: string | null }

export default function Notifications() {
  const { locale } = useUi();
  const [rows, setRows] = useState<Note[] | null>(null);
  const load = useCallback(async () => setRows(await api<Note[]>('GET', '/notifications')), []);
  const { save, fail, error, busy } = useSave(load);
  useEffect(() => { load().catch(fail); }, [load, fail]);
  const L = (ar: string, en: string) => (locale === 'ar' ? ar : en);
  return (
    <>
      <h1>{L('الإشعارات', 'Notifications')}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {rows?.length === 0 && <p>{L('لا توجد إشعارات', 'No notifications')}</p>}
      {rows?.map((n) => (
        <article key={n.id}>
          <p>{n.readAt ? n.title : <strong>{n.title}</strong>} <bdi>{n.body}</bdi></p>
          <small>{formatShopDateTime(new Date(n.createdAt), locale)}</small>
          {!n.readAt && <button disabled={busy} onClick={() => save('POST', `/notifications/${n.id}/read`, {})}>{L('تمت قراءته', 'Mark read')}</button>}
        </article>
      ))}
    </>
  );
}
