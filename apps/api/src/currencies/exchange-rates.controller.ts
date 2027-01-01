import { Body, Controller, Get, Headers, Inject, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { ExchangeRatesService } from './exchange-rates.service';

// strict: an `effectiveAt` from the client is an error, not silently ignored.
const Rate = z.object({ fromCurrency: z.literal('USD'), rate: z.string().max(32), confirmLargeChange: z.boolean().optional() }).strict();

@Controller('exchange-rates')
export class ExchangeRatesController {
  constructor(@Inject(ExchangeRatesService) private readonly rates: ExchangeRatesService) {}

  @RequirePermissions('exchange_rates.view') @Get('current')
  current() { return this.rates.current(); }

  @RequirePermissions('exchange_rates.manage') @Get()
  history(@Query('page') page?: string) { return this.rates.history(parse(z.coerce.number().int().min(1).default(1), page)); }

  @RequirePermissions('exchange_rates.manage') @Post()
  approve(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.rates.approve(a.userId, key, parse(Rate, body));
  }
}
