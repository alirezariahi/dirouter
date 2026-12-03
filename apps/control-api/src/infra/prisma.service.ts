import { createPrismaClient, type PrismaClient } from '@dirouter/db';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';

import { ENV, type Env } from '../env.js';
import { within } from './bounded.js';

/** How long a shutdown waits for the database pool to close. */
export const DISCONNECT_MS = 5_000;

@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly client: PrismaClient;

  constructor(@Inject(ENV) env: Env) {
    this.client = createPrismaClient({ databaseUrl: env.DATABASE_URL });
  }

  async ping(): Promise<void> {
    await this.client.$queryRaw`SELECT 1`;
  }

  /**
   * Closes the pool, waiting at most a few seconds: queries still running (a slow database) would
   * otherwise hold the shutdown. The process ends right after, which closes what is left.
   */
  async onModuleDestroy(): Promise<void> {
    await within(
      this.client.$disconnect().catch(() => undefined),
      DISCONNECT_MS,
    );
  }
}
