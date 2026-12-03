import { connectValkey } from '@dirouter/shared';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';

import { ENV, type Env } from '../env.js';
import { within } from './bounded.js';

/** How long a shutdown waits for Valkey to answer QUIT. */
export const QUIT_MS = 2_000;

@Injectable()
export class ValkeyService implements OnModuleDestroy {
  readonly client: Redis;

  constructor(@Inject(ENV) env: Env) {
    this.client = connectValkey(Redis, env.VALKEY_URL, {
      lazyConnect: false,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
    });
    // Connection errors are reported in readyz; the error event must not kill the process.
    this.client.on('error', () => undefined);
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }

  /**
   * QUIT waits for the answers to everything sent before it; a slow or blocked server gets two
   * seconds, then the connection is closed without waiting.
   */
  async onModuleDestroy(): Promise<void> {
    if (
      !(await within(
        this.client.quit().catch(() => undefined),
        QUIT_MS,
      ))
    )
      this.client.disconnect();
  }
}
