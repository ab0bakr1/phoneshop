import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { SOFTWARE_STATUSES, SoftwareStatus } from '@phoneshop/shared';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { Consent, Job, JobResult } from './schemas';
import { SoftwareService } from './software.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
const Intake = z.object({ customerId: id, deviceBrand: text(60), deviceModel: text(60), imei: text(32).optional(),
  problemDescription: text(1000), conditionOnIntake: text(1000), accessoriesReceived: text(500) }).strict();
const Estimate = z.object({ currencyCode: z.enum(['YER', 'USD']), validUntil: z.string().datetime({ offset: true }),
  closesAs: z.enum(['REJECTED', 'UNREPAIRABLE', 'CANCELLED']).optional(),
  items: z.array(z.object({ itemType: z.enum(['SERVICE', 'PART']), serviceId: id.optional(), description: text(300),
    quantity: z.number().int().min(1).max(1000), unitPrice: z.string().max(32), discountAmount: z.string().max(32).optional() }).strict()).min(1).max(50) }).strict();
const Approval = z.object({ estimateId: id, approvalChannel: z.enum(['IN_STORE', 'PHONE', 'WHATSAPP']), evidenceReference: text(300).optional() }).strict();
const Diagnosis = z.object({ diagnosis: text(2000, 3) }).strict();
const Move = z.object({ to: z.enum(['IN_PROGRESS', 'TESTING', 'READY']) }).strict();
const Test = z.object({ testName: text(100), result: z.enum(['PASS', 'FAIL']) }).strict();
const Reason = z.object({ reason: text(300, 3) }).strict();
const Close = z.object({ status: z.enum(['REJECTED', 'UNREPAIRABLE', 'CANCELLED']), reason: text(300, 3) }).strict();
const Handover = z.object({ personName: text(100), unpaidReason: text(300, 3).optional() }).strict();
const Status = z.enum(SOFTWARE_STATUSES as [SoftwareStatus, ...SoftwareStatus[]]).optional();
const Page = z.coerce.number().int().min(1).default(1);

@Controller('software-requests')
export class SoftwareController {
  constructor(@Inject(SoftwareService) private readonly software: SoftwareService) {}

  @RequirePermissions('repairs.view') @Get()
  list(@Query('status') status?: string, @Query('q') q?: string, @Query('page') page?: string) {
    return this.software.list(parse(Status, status || undefined), parse(text(40).optional(), q || undefined), parse(Page, page));
  }

  @RequirePermissions('repairs.view') @Get(':id')
  get(@Param('id', uuid) t: string) { return this.software.get(t.toLowerCase()); }

  @RequirePermissions('repairs.intake') @Post()
  intake(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.software.intake(a.userId, key, parse(Intake, body));
  }

  @RequirePermissions('repairs.work') @Post(':id/diagnoses')
  diagnose(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.diagnose(a.userId, key, t.toLowerCase(), parse(Diagnosis, body).diagnosis);
  }

  @RequirePermissions('repairs.work') @Post(':id/assign') @HttpCode(200)
  assign(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string) {
    return this.software.assignSelf(a.userId, key, t.toLowerCase());
  }

  @RequirePermissions('repairs.estimate') @Post(':id/estimates')
  estimate(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.estimate(a.userId, a.permissions, key, t.toLowerCase(), parse(Estimate, body));
  }

  @RequirePermissions('repairs.record_approval') @Post(':id/approve') @HttpCode(200)
  approve(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.approve(a.userId, key, t.toLowerCase(), parse(Approval, body));
  }

  @RequirePermissions('repairs.work') @Post(':id/move') @HttpCode(200)
  move(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.move(a.userId, key, t.toLowerCase(), parse(Move, body).to);
  }

  @RequirePermissions('repairs.work') @Post(':id/tests')
  test(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.test(a.userId, key, t.toLowerCase(), parse(Test, body));
  }

  @RequirePermissions('repairs.work') @Post(':id/jobs')
  job(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.addJob(a.userId, key, t.toLowerCase(), parse(Job, body));
  }

  @RequirePermissions('repairs.record_approval') @Post(':id/jobs/:jobId/consent') @HttpCode(200)
  consent(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string,
    @Param('jobId', uuid) jobId: string, @Body() body: unknown) {
    return this.software.consent(a.userId, key, t.toLowerCase(), jobId.toLowerCase(), parse(Consent, body).consentReference);
  }

  @RequirePermissions('repairs.work') @Post(':id/jobs/:jobId/complete') @HttpCode(200)
  complete(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string,
    @Param('jobId', uuid) jobId: string, @Body() body: unknown) {
    return this.software.completeJob(a.userId, key, t.toLowerCase(), jobId.toLowerCase(), parse(JobResult, body));
  }

  /** The permission depends on the closing status, so the service checks it. */
  @RequirePermissions('repairs.view') @Post(':id/close') @HttpCode(200)
  close(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.close(a.userId, a.permissions, key, t.toLowerCase(), parse(Close, body));
  }

  @RequirePermissions('repairs.intake') @Post(':id/handover') @HttpCode(200)
  handover(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.software.handover(a.userId, a.permissions, key, t.toLowerCase(), parse(Handover, body));
  }
}
