// Where an order or a service request stands. Side statuses have no position on the path.
export type Tone = 'success' | 'warning' | 'danger' | undefined;

const ORDER = ['PENDING_CONFIRMATION', 'CONFIRMED', 'COMPLETED'];
const REQUEST = {
  repair: ['REQUESTED', 'RECEIVED', 'DIAGNOSING', 'AWAITING_APPROVAL', 'APPROVED', 'IN_REPAIR', 'TESTING', 'READY', 'DELIVERED'],
  software: ['REQUESTED', 'RECEIVED', 'DIAGNOSING', 'AWAITING_APPROVAL', 'APPROVED', 'IN_PROGRESS', 'TESTING', 'READY', 'DELIVERED'],
};

function steps(path: string[], status: string) {
  const at = path.indexOf(status);
  return at < 0 ? [] : path.map((s, i) => ({ status: s, done: i < at, current: i === at }));
}
export const orderSteps = (status: string) => steps(ORDER, status);
export const requestSteps = (kind: 'repair' | 'software', status: string) => steps(REQUEST[kind], status);

export function tone(status: string): Tone {
  if (['COMPLETED', 'DELIVERED', 'READY', 'PAID', 'APPROVED', 'CONFIRMED'].includes(status)) return 'success';
  if (['PENDING_CONFIRMATION', 'AWAITING_APPROVAL', 'PENDING', 'PARTIALLY_PAID', 'UNPAID'].includes(status)) return 'warning';
  if (['CANCELLED', 'EXPIRED', 'REJECTED', 'UNREPAIRABLE', 'FAILED'].includes(status)) return 'danger';
  return undefined;
}
