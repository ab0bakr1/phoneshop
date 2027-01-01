import type { NextFunction, Request, Response } from 'express';

/** SRS 15.1. The API serves JSON and files only. HSTS is set by the proxy that terminates HTTPS. */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('cache-control', 'no-store'); // a handler may override for public content
  next();
}
