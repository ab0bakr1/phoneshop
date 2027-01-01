import { Inject, Injectable } from '@nestjs/common';
import { canMoveSoftware, SoftwareStatus, SOFTWARE_TRANSITIONS, shopDateKey } from '@phoneshop/shared';
import { paidByInvoice, paymentState } from '../billing/invoices.service';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { lockRows, Tx } from '../common/transaction';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { Approval, CloseStatus, NewEstimate, QuotingService } from '../repairs/quoting.service';
import { JobResult, NewJob, SoftwareJobsService } from './software-jobs.service';

export interface SoftwareIntake {
  customerId: string; deviceBrand: string; deviceModel: string; imei?: string; problemDescription: string;
  conditionOnIntake: string; accessoriesReceived: string;
}
export interface SoftwareHandover { personName: string; unpaidReason?: string }

const state = (status?: string) => new DomainError('SOFTWARE_STATE', 409, { status });
const CLOSED: string[] = ['REJECTED', 'UNREPAIRABLE', 'CANCELLED'];
const WORKING: string[] = ['IN_PROGRESS', 'TESTING'];
type Request = Prisma.SoftwareRequestGetPayload<object>;

/** SRS 8.6: standalone software requests. No warranty. */
@Injectable()
export class SoftwareService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(QuotingService) private readonly quoting: QuotingService,
              @Inject(SoftwareJobsService) private readonly jobs: SoftwareJobsService) {}

  /** Every change is idempotent and runs under the request's row lock (SRS 14.5, 14.11). */
  private change<T>(userId: string, action: string, key: string, id: string, payload: unknown, work: (tx: Tx, request: Request) => Promise<T>) {
    return this.idem.run({ actorKey: userId, scope: `software.${action}:${id}`, key, payload }, async (tx) => {
      await lockRows(tx, 'software_requests', [id]);
      const request = await tx.softwareRequest.findUnique({ where: { id } });
      if (!request) throw new DomainError('NOT_FOUND', 404);
      const result = await work(tx, request);
      await this.audit.record(tx, { userId, action: `software.${action}`, entityType: 'software_request', entityId: id, after: payload as object });
      return result;
    });
  }

  private async setStatus(tx: Tx, userId: string, request: Request, to: SoftwareStatus, closeReason?: string) {
    if (!canMoveSoftware(request.status as SoftwareStatus, to)) throw state(request.status);
    await tx.softwareRequest.update({ where: { id: request.id }, data: { status: to, closeReason } });
    await tx.softwareStatusHistory.create({ data: { softwareRequestId: request.id, fromStatus: request.status, toStatus: to, changedBy: userId } });
    request.status = to;
  }

  intake(userId: string, key: string, input: SoftwareIntake) {
    return this.idem.run({ actorKey: userId, scope: 'software.intake', key, payload: input }, async (tx) => {
      await lockRows(tx, 'customers', [input.customerId]);
      const customer = await tx.customer.findUnique({ where: { id: input.customerId } });
      if (!customer) throw new DomainError('NOT_FOUND', 404);
      if (customer.mergedIntoCustomerId) throw new DomainError('CUSTOMER_MERGED', 409);
      const { id: branchId } = await tx.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
      const year = Number(shopDateKey(new Date()).slice(0, 4));
      const [{ last }] = await tx.$queryRaw<{ last: number }[]>`
        INSERT INTO "software_counters" AS c ("year","last") VALUES (${year}, 1)
        ON CONFLICT ("year") DO UPDATE SET "last" = c."last" + 1 RETURNING "last"`;
      const requestNumber = `SW-${year}-${String(last).padStart(6, '0')}`;
      const row = await tx.softwareRequest.create({ data: { ...input, requestNumber, branchId, channel: 'STORE', status: 'RECEIVED',
        customerNameSnapshot: customer.fullName, contactPhoneSnapshot: customer.phoneNormalized,
        createdBy: userId, receivedBy: userId, receivedAt: new Date() } });
      await tx.softwareStatusHistory.create({ data: { softwareRequestId: row.id, toStatus: 'RECEIVED', changedBy: userId } });
      await this.audit.record(tx, { userId, action: 'software.intake', entityType: 'software_request', entityId: row.id, after: input });
      return { id: row.id, requestNumber };
    });
  }

  diagnose(userId: string, key: string, id: string, diagnosis: string) {
    return this.change(userId, 'diagnose', key, id, { diagnosis }, async (tx, r) => {
      if (r.status === 'RECEIVED') await this.setStatus(tx, userId, r, 'DIAGNOSING');
      else if (r.status !== 'DIAGNOSING' && !WORKING.includes(r.status)) throw state(r.status);
      await tx.softwareDiagnosis.create({ data: { softwareRequestId: id, technicianId: userId, diagnosis } });
      return { id };
    });
  }

  assignSelf(userId: string, key: string, id: string) {
    return this.change(userId, 'assign', key, id, {}, async (tx, r) => {
      if (r.status === 'DELIVERED' || CLOSED.includes(r.status)) throw state(r.status);
      await tx.softwareAssignment.create({ data: { softwareRequestId: id, technicianId: userId, assignedBy: userId } });
      return { id };
    });
  }

  estimate(userId: string, permissions: Set<string>, key: string, id: string, input: NewEstimate) {
    return this.change(userId, 'estimate', key, id, input, async (tx, r) => {
      if (r.status !== 'AWAITING_APPROVAL' && !canMoveSoftware(r.status as SoftwareStatus, 'AWAITING_APPROVAL')) throw state(r.status);
      const row = await this.quoting.create(tx, userId, permissions, { softwareRequestId: id }, input, { free: false, softwareOnly: true });
      if (r.status !== 'AWAITING_APPROVAL') await this.setStatus(tx, userId, r, 'AWAITING_APPROVAL');
      return row;
    });
  }

  approve(userId: string, key: string, id: string, input: Approval) {
    return this.change(userId, 'approve', key, id, input, async (tx, r) => {
      if (r.status !== 'AWAITING_APPROVAL') throw state(r.status);
      const { closesAs, ...invoice } = await this.quoting.approve(tx, userId, { softwareRequestId: id }, r.customerId, input);
      await this.setStatus(tx, userId, r, closesAs ?? 'APPROVED');
      return invoice;
    });
  }

  move(userId: string, key: string, id: string, to: 'IN_PROGRESS' | 'TESTING' | 'READY') {
    return this.change(userId, 'move', key, id, { to }, async (tx, r) => {
      const owner = { softwareRequestId: id };
      if (to === 'IN_PROGRESS' && !(await this.quoting.authorized(tx, owner))) throw new DomainError('SOFTWARE_NOT_AUTHORIZED', 409);
      if (to === 'READY') {
        await this.jobs.assertNonePending(tx, owner);
        const since = await tx.softwareStatusHistory.findFirst({ where: { softwareRequestId: id, toStatus: 'TESTING' }, orderBy: { changedAt: 'desc' } });
        const tests = await tx.softwareTest.findMany({ where: { softwareRequestId: id, createdAt: { gte: since?.changedAt } }, orderBy: { createdAt: 'asc' } });
        const latest = new Map(tests.map((x) => [x.testName, x.result]));
        if (!latest.size || [...latest.values()].includes('FAIL')) throw new DomainError('SOFTWARE_TESTS', 409);
      }
      await this.setStatus(tx, userId, r, to);
      return { id, status: to };
    });
  }

  test(userId: string, key: string, id: string, input: { testName: string; result: 'PASS' | 'FAIL' }) {
    return this.change(userId, 'test', key, id, input, async (tx, r) => {
      if (r.status !== 'TESTING') throw state(r.status);
      await tx.softwareTest.create({ data: { ...input, softwareRequestId: id, createdBy: userId } });
      return { id };
    });
  }

  addJob(userId: string, key: string, id: string, input: NewJob) {
    return this.change(userId, 'job', key, id, input, async (tx, r) => {
      if (!WORKING.includes(r.status)) throw state(r.status);
      return this.jobs.add(tx, userId, { softwareRequestId: id }, input);
    });
  }

  /** Consent may be recorded at any time before the job runs. */
  consent(userId: string, key: string, id: string, jobId: string, consentReference: string) {
    return this.change(userId, 'consent', key, id, { jobId, consentReference }, async (tx, r) => {
      if (r.status === 'DELIVERED' || CLOSED.includes(r.status)) throw state(r.status);
      return this.jobs.consent(tx, { softwareRequestId: id }, jobId, consentReference);
    });
  }

  completeJob(userId: string, key: string, id: string, jobId: string, input: JobResult) {
    return this.change(userId, 'job-complete', key, id, { jobId, ...input }, async (tx, r) => {
      if (!WORKING.includes(r.status)) throw state(r.status);
      return this.jobs.complete(tx, userId, { softwareRequestId: id }, jobId, input);
    });
  }

  /** SRS 8.3: the shop is owed nothing. If a fee is owed, quote it with `closesAs` instead. */
  close(userId: string, permissions: Set<string>, key: string, id: string, input: { status: CloseStatus; reason: string }) {
    const needed = { REJECTED: 'repairs.record_approval', CANCELLED: 'repairs.intake', UNREPAIRABLE: 'repairs.work' }[input.status];
    if (!permissions.has(needed)) throw new DomainError('FORBIDDEN', 403);
    return this.change(userId, 'close', key, id, input, async (tx, r) => {
      await this.setStatus(tx, userId, r, input.status, input.reason);
      await this.quoting.dropOpen(tx, userId, { softwareRequestId: id }, input.reason);
      return { id, status: input.status };
    });
  }

  handover(userId: string, permissions: Set<string>, key: string, id: string, input: SoftwareHandover) {
    return this.change(userId, 'handover', key, id, input, async (tx, r) => {
      const delivery = r.status === 'READY';
      if ((!delivery && !(CLOSED.includes(r.status) && r.receivedAt)) || (await tx.softwareHandover.count({ where: { softwareRequestId: id } })))
        throw state(r.status);
      const unpaid = await this.quoting.hasBalance(tx, { softwareRequestId: id });
      if (unpaid && !(permissions.has('repairs.deliver_unpaid') && input.unpaidReason)) throw new DomainError('SOFTWARE_UNPAID', 409);
      await tx.softwareHandover.create({ data: { softwareRequestId: id, handoverType: delivery ? 'DELIVERY' : 'RETURN_UNREPAIRED',
        personName: input.personName, unpaidReason: unpaid ? input.unpaidReason : null, handledBy: userId } });
      if (!delivery) return { id, status: r.status };
      await this.setStatus(tx, userId, r, 'DELIVERED');
      return { id, status: 'DELIVERED' };
    });
  }

  list(status: string | undefined, q: string | undefined, page: number) {
    return this.prisma.softwareRequest.findMany({
      where: { status, ...(q && { OR: [{ requestNumber: q.toUpperCase() }, { imei: q }, { contactPhoneSnapshot: { contains: q } }] }) },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50 });
  }

  async get(id: string) {
    const db = this.prisma;
    const request = await db.softwareRequest.findUnique({ where: { id } });
    if (!request) throw new DomainError('NOT_FOUND', 404);
    const where = { softwareRequestId: id };
    const invoices = await db.invoice.findMany({ where, orderBy: { issuedAt: 'asc' } });
    const paid = await paidByInvoice(db, invoices.map((i) => i.id));
    return {
      ...request,
      nextStatuses: SOFTWARE_TRANSITIONS[request.status as SoftwareStatus],
      history: await db.softwareStatusHistory.findMany({ where, orderBy: { changedAt: 'asc' } }),
      diagnoses: await db.softwareDiagnosis.findMany({ where, orderBy: { createdAt: 'asc' } }),
      assignments: await db.softwareAssignment.findMany({ where, orderBy: { assignedAt: 'asc' } }),
      estimates: (await db.repairEstimate.findMany({ where, orderBy: { version: 'desc' }, include: { items: { orderBy: { position: 'asc' } }, approval: true } }))
        .map((e) => ({ ...e, totalAmount: e.totalAmount.toFixed(), expired: e.status === 'PENDING' && e.validUntil <= new Date(),
          items: e.items.map((i) => ({ ...i, unitPrice: i.unitPrice.toFixed(), discountAmount: i.discountAmount.toFixed() })) })),
      invoices: invoices.map((i) => {
        const settled = paid.get(i.id) ?? new Prisma.Decimal(0), open = i.status === 'ISSUED';
        return { id: i.id, invoiceNumber: i.invoiceNumber, status: i.status, currencyCode: i.currencyCode, totalAmount: i.totalAmount.toFixed(),
          paidAmount: settled.toFixed(), remainingAmount: open ? Prisma.Decimal.max(i.totalAmount.minus(settled), 0).toFixed() : '0',
          paymentStatus: open ? paymentState(i.totalAmount, settled) : null };
      }),
      jobs: await this.jobs.list(db, where),
      tests: await db.softwareTest.findMany({ where, orderBy: { createdAt: 'asc' } }),
      handover: await db.softwareHandover.findUnique({ where }),
    };
  }
}
