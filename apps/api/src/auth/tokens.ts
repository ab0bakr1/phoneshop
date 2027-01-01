import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';

export const ACCESS_TTL_SECONDS = 15 * 60; // SRS 15.1
export const REFRESH_DAYS = { WEB: 7, MOBILE: 30 } as const;
export type ClientType = keyof typeof REFRESH_DAYS;

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  return s;
}
export const signAccess = (userId: string, familyId: string) =>
  jwt.sign({ sid: familyId }, secret(), { subject: userId, expiresIn: ACCESS_TTL_SECONDS, algorithm: 'HS256' });

export function verifyAccess(token: string): { userId: string; familyId: string } | null {
  try {
    const p = jwt.verify(token, secret(), { algorithms: ['HS256'] }) as jwt.JwtPayload;
    return p.sub && typeof p.sid === 'string' ? { userId: p.sub, familyId: p.sid } : null;
  } catch { return null; }
}
export const newRefreshToken = () => randomBytes(32).toString('base64url');
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
export const csrfFor = (familyId: string) => createHmac('sha256', secret()).update(`csrf:${familyId}`).digest('base64url');
export function csrfMatches(familyId: string, given: unknown): boolean {
  const a = Buffer.from(csrfFor(familyId)), b = Buffer.from(typeof given === 'string' ? given : '');
  return a.length === b.length && timingSafeEqual(a, b);
}
