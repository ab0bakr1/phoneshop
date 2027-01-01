import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { DomainError } from '../common/errors';
import { parse } from '../common/validate';
import { AuthService } from './auth.service';
import { Actor, AllowTemporaryPassword, Authenticated, CurrentActor, Public, readCookie } from './guard';
import { RateLimit } from '../common/rate-limit';
import { ACCESS_TTL_SECONDS, ClientType, csrfFor } from './tokens';

const password = z.string().min(8).max(128);
const Login = z.object({ phone: z.string().max(32), password: z.string().max(128),
  clientType: z.enum(['WEB', 'MOBILE']), deviceName: z.string().max(100).optional() });
const COOKIE = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' } as const;

@Controller('auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Public() @RateLimit('login') @Post('login') @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const b = parse(Login, body);
    // A custom header cannot be sent cross-site without CORS, which is off (login CSRF).
    if (b.clientType === 'WEB' && req.headers['x-client-type'] !== 'WEB') throw new DomainError('CSRF_FAILED', 403);
    return this.reply(res, b.clientType, await this.auth.login(b.phone, b.password, b.clientType, b.deviceName));
  }

  @Public() @Post('refresh') @HttpCode(200)
  async refresh(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { refreshToken } = parse(z.object({ refreshToken: z.string().max(100).optional() }), body ?? {});
    const type: ClientType = refreshToken ? 'MOBILE' : 'WEB';
    const token = refreshToken ?? readCookie(req.headers.cookie, 'refresh_token');
    if (!token) throw new DomainError('UNAUTHENTICATED', 401);
    return this.reply(res, type, await this.auth.refresh(token, type, req.headers['x-csrf-token']));
  }

  @Authenticated() @AllowTemporaryPassword() @Post('logout') @HttpCode(204)
  async logout(@CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(actor.userId, actor.familyId);
    for (const name of ['access_token', 'refresh_token', 'csrf_token']) res.clearCookie(name, { path: '/' });
  }

  @Authenticated() @AllowTemporaryPassword() @Post('change-password') @HttpCode(204)
  async change(@CurrentActor() actor: Actor, @Body() body: unknown) {
    const b = parse(z.object({ currentPassword: z.string().max(128), newPassword: password }), body);
    await this.auth.changePassword(actor.userId, actor.familyId, b.currentPassword, b.newPassword);
  }

  @Authenticated() @AllowTemporaryPassword() @Get('me')
  me(@CurrentActor() actor: Actor) {
    return { userId: actor.userId, mustChangePassword: actor.mustChangePassword, permissions: [...actor.permissions] };
  }

  /** Web tokens go in cookies only, never in the body. */
  private reply(res: Response, type: ClientType, t: Awaited<ReturnType<AuthService['login']>>) {
    if (type === 'MOBILE') return { accessToken: t.accessToken, refreshToken: t.refreshToken };
    res.cookie('access_token', t.accessToken, { ...COOKIE, maxAge: ACCESS_TTL_SECONDS * 1000 });
    res.cookie('refresh_token', t.refreshToken, { ...COOKIE, expires: t.expiresAt });
    res.cookie('csrf_token', csrfFor(t.familyId), { ...COOKIE, httpOnly: false, expires: t.expiresAt });
    return { ok: true };
  }
}
