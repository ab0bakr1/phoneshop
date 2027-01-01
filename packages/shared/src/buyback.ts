/** SRS 9. REVERSED undoes a completed buyback. */
export const BUYBACK_STATUSES = ['OPEN', 'INSPECTED', 'OFFERED', 'COMPLETED', 'REJECTED', 'CANCELLED', 'REVERSED'] as const;
export type BuybackStatus = (typeof BUYBACK_STATUSES)[number];
export const SELLER_ID_TYPES = ['NATIONAL_ID', 'PASSPORT', 'OTHER'] as const;
export const APPROVAL_CHANNELS = ['IN_STORE', 'PHONE', 'WHATSAPP'] as const;
