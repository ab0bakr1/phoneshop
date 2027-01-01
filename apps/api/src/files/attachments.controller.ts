import { Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Post, Res, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { z } from 'zod';
import { Actor, Authenticated, CurrentActor } from '../auth/guard';
import { DomainError } from '../common/errors';
import { parse } from '../common/validate';
import { AttachmentsService, MAX_FILE_BYTES, OWNER_TYPES } from './attachments.service';

const uuid = new ParseUUIDPipe();
const Owner = z.enum(OWNER_TYPES);
interface Upload { buffer: Buffer; originalname: string }

/** Permissions depend on the owner type, so the service checks them. */
@Controller('attachments')
export class AttachmentsController {
  constructor(@Inject(AttachmentsService) private readonly files: AttachmentsService) {}

  @Authenticated() @Post(':ownerType/:ownerId')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 0 } }))
  upload(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('ownerType') type: string,
    @Param('ownerId', uuid) ownerId: string, @UploadedFile() file?: Upload) {
    if (!file) throw new DomainError('VALIDATION_FAILED', 400, { key: 'file' });
    // multer reads the name as latin1; browsers send UTF-8.
    return this.files.upload(a.userId, a.permissions, key, parse(Owner, type), ownerId.toLowerCase(), file.buffer,
      Buffer.from(file.originalname, 'latin1').toString('utf8'));
  }

  @Authenticated() @Get(':ownerType/:ownerId')
  list(@CurrentActor() a: Actor, @Param('ownerType') type: string, @Param('ownerId', uuid) ownerId: string) {
    return this.files.list(a.permissions, parse(Owner, type), ownerId);
  }

  @Authenticated() @Get(':id')
  async content(@CurrentActor() a: Actor, @Param('id', uuid) id: string,
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): void }) {
    const f = await this.files.content(a.permissions, id);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'private, no-store');
    return new StreamableFile(f.data, { type: f.mimeType, disposition: `attachment; filename*=UTF-8''${encodeURIComponent(f.fileName)}` });
  }
}
