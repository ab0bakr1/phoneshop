import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DomainError } from './errors';

/**
 * SRS 15.1. Per client address, per API process (the approved deployment runs one).
 * Limits are generous for login because mobile carriers put many customers behind one address;
 * the per-account lock in AuthService stays the main protection.
 */
const RULES = {
  login: { max: 30, windowMs: 5 * 60_000, env: 'RATE_LOGIN_MAX' },
  register: { max: 10, windowMs: 60 * 60_000, env: 'RATE_REGISTER_MAX' },
} as const;
export type RateRule = keyof typeof RULES;
export const RateLimit = (rule: RateRule) => SetMetadata('rateLimit', rule);

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private sweepAt = 0;

  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const rule = this.reflector.get<RateRule | undefined>('rateLimit', context.getHandler());
    if (!rule) return true;
    const { max, windowMs, env } = RULES[rule];
    const now = Date.now();
    if (now >= this.sweepAt) {
      for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
      this.sweepAt = now + 60_000;
    }
    const http = context.switchToHttp();
    const key = `${rule}:${http.getRequest().ip}`;
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) this.hits.set(key, (entry = { count: 0, resetAt: now + windowMs }));
    if (++entry.count > Number(process.env[env] ?? max)) {
      http.getResponse().setHeader('retry-after', Math.ceil((entry.resetAt - now) / 1000));
      throw new DomainError('RATE_LIMITED', 429);
    }
    return true;
  }
}
