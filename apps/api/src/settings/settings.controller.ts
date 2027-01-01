import { Body, Controller, Get, HttpCode, Inject, Put } from '@nestjs/common';
import { SETTING_KEYS, SettingKey } from '@phoneshop/shared';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { SettingsService } from './settings.service';

const value = z.string().max(1000).optional();
const Changes = z.object(Object.fromEntries(SETTING_KEYS.map((k) => [k, value])) as Record<SettingKey, typeof value>).strict();

@Controller('settings')
export class SettingsController {
  constructor(@Inject(SettingsService) private readonly settings: SettingsService) {}

  @RequirePermissions('settings.manage') @Get()
  list() { return this.settings.list(); }

  @RequirePermissions('settings.manage') @Put() @HttpCode(204)
  async update(@CurrentActor() a: Actor, @Body() body: unknown) {
    await this.settings.update(a.userId, parse(Changes, body));
  }
}
