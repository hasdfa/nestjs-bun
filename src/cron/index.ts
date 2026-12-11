import { Injectable, Logger, Module, SetMetadata } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { decoratedMethods } from '../internal/decorated-methods.js';

const cronMetadata = Symbol('BunCron.job');
type CronMetadata = { expression: string; options?: Bun.CronOptions };

export const Cron = (expression: string, options?: Bun.CronOptions) =>
  SetMetadata(cronMetadata, { expression, options } satisfies CronMetadata);

@Injectable()
class CronRegistry implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly jobs: Bun.CronJob[] = [];
  private readonly logger = new Logger(BunCronModule.name);

  constructor(private readonly discovery: DiscoveryService, private readonly scanner: MetadataScanner) {}

  onApplicationBootstrap() {
    try {
      for (const { metadata, name, invoke } of decoratedMethods<CronMetadata>(this.discovery, this.scanner, cronMetadata)) {
        this.jobs.push(Bun.cron(metadata.expression, async () => {
          try {
            await invoke();
          } catch (error) {
            this.logger.error(`Cron handler ${name} failed`, error);
          }
        }, metadata.options));
      }
    } catch (error) {
      this.onApplicationShutdown();
      throw error;
    }
  }

  onApplicationShutdown() {
    for (const job of this.jobs.splice(0)) job.stop();
  }
}

@Module({ imports: [DiscoveryModule], providers: [CronRegistry] })
export class BunCronModule {}
