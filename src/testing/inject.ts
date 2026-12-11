import type { INestApplication } from '@nestjs/common';
import { BunAdapter } from '../http/bun-adapter.js';

export async function inject(app: INestApplication, request: Request): Promise<Response> {
  const adapter: unknown = app.getHttpAdapter();
  if (!(adapter instanceof BunAdapter)) throw new TypeError('inject() requires a BunAdapter');
  await app.init();
  return adapter.dispatch(request);
}
