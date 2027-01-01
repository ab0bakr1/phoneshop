/** SRS 4.3 — store UTC, display in Asia/Aden. */
export const SHOP_TIME_ZONE = 'Asia/Aden';

/** YYYY-MM-DD as seen in the shop (for daily reports). */
export function shopDateKey(utc: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SHOP_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(utc);
}

export function formatShopDateTime(utc: Date, locale: 'ar' | 'en' = 'ar'): string {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-YE' : 'en-GB', {
    timeZone: SHOP_TIME_ZONE, dateStyle: 'medium', timeStyle: 'short',
  }).format(utc);
}
