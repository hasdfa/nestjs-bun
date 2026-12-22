import type { Logger } from '@nestjs/common';

export class HandlerDrain {
  private active = 0;
  private stopping?: Promise<void>;
  private finish?: () => void;

  async run(handler: () => unknown, onError: (error: unknown) => void) {
    if (this.stopping) return;
    this.active++;
    try {
      await handler();
    } catch (error) {
      onError(error);
    } finally {
      if (--this.active === 0) this.finish?.();
    }
  }

  drain(logger: Logger, timeoutMs = 5000) {
    return this.stopping ??= new Promise<void>(resolve => {
      if (!this.active) return resolve();
      const timer = setTimeout(() => {
        this.finish = undefined;
        logger.warn(`Shutdown timed out with ${this.active} active handler(s) after ${timeoutMs} ms`);
        resolve();
      }, timeoutMs);
      this.finish = () => {
        clearTimeout(timer);
        this.finish = undefined;
        resolve();
      };
    });
  }
}
