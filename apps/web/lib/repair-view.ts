import type { RepairStatus } from '@phoneshop/shared';

/** SRS 8.2 — the main path. Side statuses have no position on it. */
const PATH: readonly RepairStatus[] = ['RECEIVED', 'DIAGNOSING', 'AWAITING_APPROVAL', 'APPROVED', 'IN_REPAIR', 'TESTING', 'READY', 'DELIVERED'];

export function repairSteps(status: RepairStatus) {
  const path: readonly RepairStatus[] = status === 'REQUESTED' ? ['REQUESTED', ...PATH] : PATH;
  const at = path.indexOf(status);
  return path.map((s, i) => ({ status: s, done: i < at, current: i === at }));
}

export const statusTone = (s: RepairStatus) =>
  s === 'READY' || s === 'DELIVERED' ? 'success' : s === 'AWAITING_APPROVAL' ? 'warning'
    : s === 'REJECTED' || s === 'UNREPAIRABLE' || s === 'CANCELLED' ? 'danger' : undefined;

export const estimateTone = (s: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED') =>
  ({ PENDING: 'warning', APPROVED: 'success', REJECTED: 'danger', SUPERSEDED: undefined })[s];
