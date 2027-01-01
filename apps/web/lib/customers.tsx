'use client';
import { useRef } from 'react';
import { ApiError } from './api';

export interface CustomerSummary { id: string; fullName: string; phoneNormalized: string }

export const duplicatesOf = (e: unknown): CustomerSummary[] | null =>
  e instanceof ApiError && e.code === 'CUSTOMER_PHONE_EXISTS' ? (e.details as { matches: CustomerSummary[] }).matches : null;

/** Same content resent after a network failure keeps its Idempotency-Key. */
export function useIdempotencyKey() {
  const attempt = useRef({ content: '', key: '' });
  return (body: object) => {
    const content = JSON.stringify(body);
    if (attempt.current.content !== content) attempt.current = { content, key: crypto.randomUUID() };
    return { 'idempotency-key': attempt.current.key };
  };
}

export const CustomerLink = ({ c }: { c: CustomerSummary }) => (
  <a href={`/admin/customers/${c.id}`}>{c.fullName} <bdi dir="ltr">{c.phoneNormalized}</bdi></a>
);
