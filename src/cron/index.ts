import { HandlerDrain } from '../internal/handler-drain.js';
import { Injectable, Logger, Module, SetMetadata } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { requireBun } from '../internal/runtime.js';
import { decoratedMethods } from '../internal/decorated-methods.js';

const cronMetadata = Symbol('BunCron.job');
type CronMetadata = { expression: string; options?: Bun.CronOptions };

export const Cron = (expression: string, options?: Bun.CronOptions) =>
  SetMetadata(cronMetadata, { expression, options } satisfies CronMetadata);

@Injectable()
class CronRegistry implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly handlers = new HandlerDrain();
  private readonly jobs: Bun.CronJob[] = [];
  private readonly logger = new Logger(BunCronModule.name);

  constructor(private readonly discovery: DiscoveryService, private readonly scanner: MetadataScanner) {}

  onApplicationBootstrap() {
    requireBun('BunCronModule');
    try {
      for (const { metadata, name, invoke } of decoratedMethods<CronMetadata>(this.discovery, this.scanner, cronMetadata)) {
        this.jobs.push(Bun.cron(metadata.expression, () =>
          this.handlers.run(invoke, error => this.logger.error(`Cron handler ${name} failed`, error)), metadata.options));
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
