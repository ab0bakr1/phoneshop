/** SRS 8.6 — the repair cycle with IN_PROGRESS, plus quoting straight after intake. */
export const SOFTWARE_TRANSITIONS = {
  REQUESTED: ['RECEIVED', 'CANCELLED'],
  RECEIVED: ['DIAGNOSING', 'AWAITING_APPROVAL', 'CANCELLED'],
  DIAGNOSING: ['AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'REJECTED', 'UNREPAIRABLE', 'CANCELLED'],
  APPROVED: ['IN_PROGRESS', 'AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  IN_PROGRESS: ['TESTING', 'AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  TESTING: ['READY', 'IN_PROGRESS', 'AWAITING_APPROVAL', 'UNREPAIRABLE', 'CANCELLED'],
  READY: ['DELIVERED'],
  DELIVERED: [], REJECTED: [], UNREPAIRABLE: [], CANCELLED: [],
} as const satisfies Record<string, readonly string[]>;

export type SoftwareStatus = keyof typeof SOFTWARE_TRANSITIONS;
export const SOFTWARE_STATUSES = Object.keys(SOFTWARE_TRANSITIONS) as SoftwareStatus[];
export const canMoveSoftware = (from: SoftwareStatus, to: SoftwareStatus) => (SOFTWARE_TRANSITIONS[from] as readonly string[]).includes(to);

export const JOB_TYPES = ['OS_INSTALL', 'BOOT_FIX', 'DATA_TRANSFER', 'FACTORY_RESET', 'SETUP'] as const;
export type JobType = (typeof JOB_TYPES)[number];
/** Everything that may wipe or copy customer data. */
export const needsConsent = (type: JobType) => type !== 'SETUP';
