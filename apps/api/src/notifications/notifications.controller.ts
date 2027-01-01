import { Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { Actor, Authenticated, CurrentActor } from '../auth/guard';
import { PrismaService } from '../prisma/prisma.service';

@Controller('notifications')
export class NotificationsController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Authenticated() @Get()
  list(@CurrentActor() a: Actor) {
    return this.prisma.notification.findMany({ where: { userId: a.userId }, orderBy: { createdAt: 'desc' }, take: 50 });
  }

  /** Scoped by owner: another user's id changes nothing. */
  @Authenticated() @Post(':id/read') @HttpCode(204)
  async read(@CurrentActor() a: Actor, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.prisma.notification.updateMany({ where: { id, userId: a.userId, readAt: null }, data: { readAt: new Date() } });
  }
}
