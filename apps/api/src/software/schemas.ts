import { JOB_TYPES } from '@phoneshop/shared';
import { z } from 'zod';

const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
export const Job = z.object({ serviceType: z.enum(JOB_TYPES), serviceId: z.string().uuid().toLowerCase().optional(),
  description: text(300), consentReference: text(300, 3).optional() }).strict();
export const Consent = z.object({ consentReference: text(300, 3) }).strict();
export const JobResult = z.object({ status: z.enum(['DONE', 'FAILED']) }).strict();
