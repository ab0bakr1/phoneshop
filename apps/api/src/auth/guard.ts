import { CanActivate, createParamDecorator, ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Permission } from '@phoneshop/shared';
import { DomainError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { csrfMatches, verifyAccess } from './tokens';

export const Public = () => SetMetadata('public', true);
/** Any signed-in user. */
export const Authenticated = () => SetMetadata('permissions', []);
export const RequirePermissions = (...p: Permission[]) => SetMetadata('permissions', p);
/** At least one of these. */
export const RequireAny = (...p: Permission[]) => SetMetadata('anyPermissions', p);
export const AllowTemporaryPassword = () => SetMetadata('temporaryOk', true);

export interface Actor { userId: string; familyId: string; permissions: Set<string>; mustChangePassword: boolean }
export const CurrentActor = createParamDecorator((_: unknown, c: ExecutionContext): Actor => c.switchToHttp().getRequest().actor);
export const readCookie = (header: string | undefined, name: string) =>
  header?.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

/** SRS 3.4, 15.1: session, user and permissions are read on every request. Deny by default. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector,
              @Inject(PrismaService) private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const meta = <T>(k: string) => this.reflector.getAllAndOverride<T>(k, [context.getHandler(), context.getClass()]);
    if (meta<boolean>('public')) return true;
    const required = meta<Permission[]>('permissions'), any = meta<Permission[]>('anyPermissions');
    if (!required && !any) throw new DomainError('FORBIDDEN', 403);

    const req = context.switchToHttp().getRequest();
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const cookie = readCookie(req.headers.cookie, 'access_token');
    const claims = verifyAccess(bearer ?? cookie ?? '');
    if (!claims) throw new DomainError('UNAUTHENTICATED', 401);
    if (!bearer && !['GET', 'HEAD'].includes(req.method) && !csrfMatches(claims.familyId, req.headers['x-csrf-token']))
      throw new DomainError('CSRF_FAILED', 403);

    const user = await this.prisma.user.findFirst({
      where: { id: claims.userId, isActive: true,
        sessions: { some: { familyId: claims.familyId, revokedAt: null, expiresAt: { gt: new Date() } } } },
      include: { roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } } },
    });
    if (!user) throw new DomainError('UNAUTHENTICATED', 401);
    if (user.mustChangePassword && !meta<boolean>('temporaryOk')) throw new DomainError('PASSWORD_CHANGE_REQUIRED', 403);

    const permissions = new Set(user.roles.flatMap((r) => r.role.permissions.map((p) => p.permission.code)));
    if (!(required ?? []).every((p) => permissions.has(p)) || (any && !any.some((p) => permissions.has(p)))) throw new DomainError('FORBIDDEN', 403);
    req.actor = { ...claims, permissions, mustChangePassword: user.mustChangePassword } satisfies Actor;
    return true;
  }
}
