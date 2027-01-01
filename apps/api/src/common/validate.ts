import type { z } from 'zod';
import { DomainError } from './errors';

export function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new DomainError('VALIDATION_FAILED', 400);
  return result.data;
}
