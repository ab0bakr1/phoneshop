import { Inject, Injectable } from '@nestjs/common';
import { JobType, needsConsent } from '@phoneshop/shared';
import { DomainError } from '../common/errors';
import { Tx } from '../common/transaction';
import { Owner } from '../repairs/quoting.service';

export interface NewJob { serviceType: JobType; serviceId?: string; description: string; consentReference?: string }
export interface JobResult { status: 'DONE' | 'FAILED' }

/** SRS 8.6. The caller holds the owner's row lock and has checked that work is allowed. */
@Injectable()
export class SoftwareJobsService {
  async add(tx: Tx, userId: string, owner: Owner, input: NewJob) {
    if (input.serviceId) {
      const service = await tx.service.findUnique({ where: { id: input.serviceId } });
      if (!service) throw new DomainError('NOT_FOUND', 404);
      if (!service.isActive) throw new DomainError('ITEM_INACTIVE', 409);
      if (service.serviceType !== 'SOFTWARE') throw new DomainError('VALIDATION_FAILED', 400, { key: 'serviceId' });
    }
    const row = await tx.softwareJob.create({ data: { ...owner, ...input, createdBy: userId,
      dataConsentAt: input.consentReference ? new Date() : null } });
    return { id: row.id };
  }

  private async pending(tx: Tx, owner: Owner, id: string) {
    const job = await tx.softwareJob.findFirst({ where: { ...owner, id } });
    if (!job) throw new DomainError('NOT_FOUND', 404);
    if (job.status !== 'PENDING') throw new DomainError('SOFTWARE_JOB', 409);
    return job;
  }

  async consent(tx: Tx, owner: Owner, id: string, consentReference: string) {
    const job = await this.pending(tx, owner, id);
    if (job.dataConsentAt) throw new DomainError('SOFTWARE_JOB', 409);
    await tx.softwareJob.update({ where: { id }, data: { consentReference, dataConsentAt: new Date() } });
    return { id };
  }

  async complete(tx: Tx, userId: string, owner: Owner, id: string, { status }: JobResult) {
    const job = await this.pending(tx, owner, id);
    if (status === 'DONE' && needsConsent(job.serviceType as JobType) && !job.dataConsentAt) throw new DomainError('SOFTWARE_CONSENT', 409);
    await tx.softwareJob.update({ where: { id }, data: { status, completedBy: userId, completedAt: new Date() } });
    return { id, status };
  }

  async assertNonePending(tx: Tx, owner: Owner) {
    if (await tx.softwareJob.count({ where: { ...owner, status: 'PENDING' } })) throw new DomainError('SOFTWARE_JOBS_PENDING', 409);
  }

  list(tx: Tx, owner: Owner) {
    return tx.softwareJob.findMany({ where: owner, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  }
}
