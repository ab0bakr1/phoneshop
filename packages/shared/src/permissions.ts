/** SRS 3.3, 3.4 — the approved matrix (gap C). */
export const ROLE_CODES = ['ADMIN', 'ACCOUNTANT', 'SALES', 'TECHNICIAN', 'SALES_TECHNICIAN'] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

const A = 'ADMIN' as const, AC = 'ACCOUNTANT' as const, S = 'SALES' as const, T = 'TECHNICIAN' as const, ST = 'SALES_TECHNICIAN' as const;
const ONLY: RoleCode[] = [A], MONEY: RoleCode[] = [A, AC], SELL: RoleCode[] = [A, S, ST];
const ALL: RoleCode[] = [A, AC, S, T, ST], FRONT: RoleCode[] = [A, S, T, ST];

export const PERMISSION_MATRIX = {
  'users.manage': ONLY, 'roles.manage': ONLY, 'settings.manage': ONLY, 'audit.view': ONLY,
  'exchange_rates.manage': ONLY, 'exchange_rates.view': ALL,
  'customers.view': FRONT, 'customers.manage': FRONT, 'customers.merge': ONLY, 'customers.reset_password': SELL,
  'products.view': ALL, 'stock.view': ALL, 'products.manage': ONLY, 'purchases.view': MONEY, 'purchases.manage': ONLY,
  'cost.view': MONEY, 'cost.parts': ONLY,
  'stock.adjust.request': FRONT, 'stock.adjust.approve': ONLY, 'discounts.grant': ONLY,
  'sales.manage': SELL, 'invoices.view': [A, AC, S, ST], 'invoices.cancel': MONEY,
  'payments.record_cash': [A, AC, S, ST], 'payments.verify_transfer': MONEY, 'finance.reverse': ONLY, 'refunds.manage': MONEY,
  'disbursements.manage': MONEY, 'expenses.manage': MONEY, 'reports.financial': MONEY,
  'returns.create': SELL, 'returns.inspect': [A, T, ST],
  'repairs.view': FRONT, 'repairs.intake': FRONT, 'repairs.work': [A, T, ST],
  'repairs.estimate': FRONT, 'repairs.record_approval': FRONT, 'repairs.deliver_unpaid': ONLY,
  'buyback.manage': SELL,
} as const satisfies Record<string, readonly RoleCode[]>;

export type Permission = keyof typeof PERMISSION_MATRIX;
export const PERMISSIONS = Object.keys(PERMISSION_MATRIX) as Permission[];
export const permissionsOf = (role: RoleCode): Permission[] =>
  PERMISSIONS.filter((p) => (PERMISSION_MATRIX[p] as readonly RoleCode[]).includes(role));
