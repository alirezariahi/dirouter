import { timingSafeEqual } from 'node:crypto';

import { DiRouterError } from '@dirouter/shared';
import { Controller, Get, Headers, Inject, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';

import { ENV, type Env } from '../env.js';
import { SnapshotService } from './snapshot.service.js';

/** Internal gateway endpoint: INTERNAL_TOKEN only, with ETag and 304 (card 3.9). */
@ApiExcludeController()
@Controller('internal/config')
export class SnapshotController {
  constructor(
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get('snapshot')
  async snapshot(
    @Headers('authorization') authorization: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    const expected = Buffer.from(`Bearer ${this.env.INTERNAL_TOKEN}`);
    const given = Buffer.from(authorization ?? '');
    // Without the correct token, the route does not exist.
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      throw new DiRouterError('not_found');
    // Most polls are unchanged: answer those from version and checksum, without the image.
    const head = await this.snapshots.latestHead();
    if (!head) throw new DiRouterError('service_unavailable', { message: 'No snapshot yet' });
    if (ifNoneMatch === snapshotEtag(head)) {
      void reply.header('etag', snapshotEtag(head)).header('cache-control', 'no-cache');
      return reply.status(304).send();
    }
    // A newer version may have landed in between; the ETag always matches the image sent.
    const latest = await this.snapshots.latest();
    if (!latest) throw new DiRouterError('service_unavailable', { message: 'No snapshot yet' });
    void reply.header('etag', snapshotEtag(latest)).header('cache-control', 'no-cache');
    return reply.status(200).send(latest.snapshot);
  }
}

function snapshotEtag(head: { version: number; checksum: string }): string {
  return `"v${String(head.version)}-${head.checksum.slice(0, 16)}"`;
}
