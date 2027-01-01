/** Admin sidebar. Hiding a link is convenience only; the API enforces permissions (SRS 3.4). */
type Item = readonly [href: string, label: string, ...anyOf: string[]];
export const NAV = [
  ['navDaily', [['/admin/sales', 'sales', 'sales.manage'], ['/admin/orders', 'onlineOrders', 'sales.manage'],
    ['/admin/repairs', 'repairs', 'repairs.view'], ['/admin/software-requests', 'softwareRequests', 'repairs.view'],
    ['/admin/buyback', 'buyback', 'buyback.manage'], ['/admin/returns', 'returns', 'returns.create', 'returns.inspect', 'refunds.manage']]],
  ['navStock', [['/admin/products', 'products', 'products.view'], ['/admin/services', 'services', 'products.view'],
    ['/admin/stock', 'adjustments', 'stock.adjust.approve'], ['/admin/purchases', 'purchases', 'purchases.view'], ['/admin/suppliers', 'suppliers', 'purchases.view']]],
  ['navFinance', [['/admin/invoices', 'invoices', 'invoices.view'], ['/admin/payments', 'payments', 'invoices.view'],
    ['/admin/expenses', 'expenses', 'expenses.manage'], ['/admin/disbursements', 'disbursements', 'disbursements.manage'],
    ['/admin/exchange-rates', 'rates', 'exchange_rates.view'], ['/admin/reports', 'reports', 'reports.financial']]],
  ['navAdmin', [['/admin/customers', 'customers', 'customers.view'], ['/admin/employees', 'employees', 'users.manage'], ['/admin/settings', 'settings', 'settings.manage']]],
] as const satisfies readonly (readonly [string, readonly Item[]])[];

export const visibleNav = (permissions: readonly string[]) => NAV
  .map(([group, items]) => ({ group, items: items.filter(([, , ...anyOf]) => anyOf.some((p) => permissions.includes(p))) }))
  .filter((g) => g.items.length);
