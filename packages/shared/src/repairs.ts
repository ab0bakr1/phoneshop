/** SRS 8.2 — the approved transitions. */
export const REPAIR_TRANSITIONS = {
  REQUESTED: ['RECEIVED', 'CANCELLED'],
  RECEIVED: ['DIAGNOSING', 'CANCELLED'],
  DIAGNOSING: ['AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'REJECTED', 'UNREPAIRABLE', 'CANCELLED'],
  APPROVED: ['IN_REPAIR', 'AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  IN_REPAIR: ['TESTING', 'AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  TESTING: ['READY', 'IN_REPAIR', 'AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  READY: ['DELIVERED'],
  DELIVERED: [], REJECTED: [], UNREPAIRABLE: [], CANCELLED: [],
} as const satisfies Record<string, readonly string[]>;

export type RepairStatus = keyof typeof REPAIR_TRANSITIONS;
export const REPAIR_STATUSES = Object.keys(REPAIR_TRANSITIONS) as RepairStatus[];
export const canMove = (from: RepairStatus, to: RepairStatus) => (REPAIR_TRANSITIONS[from] as readonly string[]).includes(to);
