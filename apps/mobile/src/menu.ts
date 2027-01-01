import type { Permission } from '../../../packages/shared/src/permissions';

/** Display only. The API enforces every permission (SRS 3.4). */
const STAFF: { key: string; ar: string; en: string; any: Permission[] }[] = [
  { key: 'sales', ar: 'المبيعات', en: 'Sales', any: ['sales.manage'] },
  { key: 'repairs', ar: 'الصيانة والبرمجة', en: 'Repairs & software', any: ['repairs.view'] },
  { key: 'stock', ar: 'المنتجات والمخزون', en: 'Products & stock', any: ['stock.view'] },
  { key: 'customers', ar: 'العملاء', en: 'Customers', any: ['customers.view'] },
  { key: 'buyback', ar: 'شراء المستعمل', en: 'Buyback', any: ['buyback.manage'] },
  { key: 'finance', ar: 'الفواتير والمدفوعات', en: 'Invoices & payments', any: ['invoices.view'] },
];
const CUSTOMER = [
  { key: 'shop', ar: 'المتجر', en: 'Shop' },
  { key: 'orders', ar: 'طلباتي', en: 'My orders' },
  { key: 'requests', ar: 'طلبات الصيانة والبرمجة', en: 'Repair requests' },
];

/** Customers have no roles, so no permissions. */
export const menuFor = (permissions: string[]) =>
  permissions.length === 0 ? CUSTOMER : STAFF.filter((i) => i.any.some((p) => permissions.includes(p)));

/** SRS 3.1: a visitor browses products and services; everything else needs an account. */
export const customerTabs = (guest: boolean) => (guest ? ['shop', 'services'] as const : ['shop', 'services', 'orders', 'requests', 'notifications'] as const);
