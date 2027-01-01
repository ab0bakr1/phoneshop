import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { ReportsService } from './reports.service';

const day = z.string().date();
const Period = z.object({ from: day, to: day }).strict().refine((p) => p.from <= p.to);

@Controller('reports')
export class ReportsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  @RequirePermissions('reports.financial') @Get('balances')
  balances() { return this.reports.balances(); }

  @RequirePermissions('reports.financial') @Get('profit')
  profit(@Query() query: unknown) {
    const { from, to } = parse(Period, query);
    return this.reports.profit(from, to);
  }
}
