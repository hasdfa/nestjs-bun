import { Logger } from '@nestjs/common';

/** Resolves to undefined, with a warning, when the work fails or takes too long. */
export async function attempt<T>(name: string, work: Promise<T>, timeoutMs = 500): Promise<T | undefined> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    return await Promise.race([work, expired.promise]);
  } catch (error) {
    Logger.warn(`${name}: ${error instanceof Error ? error.message : error}`, 'attempt');
  } finally {
    clearTimeout(timer);
  }
}
