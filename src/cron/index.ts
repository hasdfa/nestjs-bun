import { HandlerDrain } from '../internal/handler-drain.js';
import { Injectable, Logger, Module, SetMetadata } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { requireBun } from '../internal/runtime.js';
import { decoratedMethods } from '../internal/decorated-methods.js';

const cronMetadata = Symbol('BunCron.job');
type CronMetadata = { expression: string; options?: Bun.CronOptions } | { intervalMs: number };

export const Cron = (expression: string, options?: Bun.CronOptions) =>
  SetMetadata(cronMetadata, { expression, options } satisfies CronMetadata);

/** Run once per interval, skipping ticks while the previous call is still running. */
export function Interval(intervalMs: number) {
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError('Interval must be an integer from 1 to 2147483647 milliseconds');
  }
  return SetMetadata(cronMetadata, { intervalMs } satisfies CronMetadata);
}

@Injectable()
class CronRegistry implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly handlers = new HandlerDrain();
  private readonly jobs: { stop(): void }[] = [];
  private readonly logger = new Logger(BunCronModule.name);

  constructor(private readonly discovery: DiscoveryService, private readonly scanner: MetadataScanner) {}

  onApplicationBootstrap() {
    requireBun('BunCronModule');
    try {
      for (const { metadata, name, invoke } of decoratedMethods<CronMetadata>(this.discovery, this.scanner, cronMetadata)) {
        const run = () => this.handlers.run(invoke, error => this.logger.error(`Cron handler ${name} failed`, error));
        if ('expression' in metadata) {
          this.jobs.push(Bun.cron(metadata.expression, run, metadata.options));
          continue;
        }
        let busy = false;
        const timer = setInterval(async () => {
          if (busy) return;
          busy = true;
          try {
            await run();
          } finally {
            busy = false;
          }
        }, metadata.intervalMs);
        this.jobs.push({ stop: () => clearInterval(timer) });
      }
    } catch (error) {
      this.onApplicationShutdown();
      throw error;
    }
  }

  beforeApplicationShutdown() {
    this.onApplicationShutdown();
    return this.handlers.drain(this.logger);
  }

  onApplicationShutdown() {
    for (const job of this.jobs.splice(0)) job.stop();
  }
}

@Module({ imports: [DiscoveryModule], providers: [CronRegistry] })
export class BunCronModule {}
