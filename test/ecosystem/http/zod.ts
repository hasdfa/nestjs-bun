import { expect, test } from 'bun:test';
import * as common from '@nestjs/common';
import { BadRequestException, Body, Controller, Module, Post } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import { z } from 'zod';
import { httpApps, listen } from '../../helpers.js';

const { create } = httpApps();
const CreateOrder = z.object({ name: z.string().max(80), items: z.array(z.object({ sku: z.string(), qty: z.number().int().min(1) })) });
type CreateOrder = z.infer<typeof CreateOrder>;

class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: z.ZodType<T>) {}

  transform(value: unknown) {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw new BadRequestException(result.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`));
  }
}

@Controller()
class PipeOrders {
  @Post() create(@Body(new ZodPipe(CreateOrder)) order: CreateOrder) { return order; }
}
@Module({ controllers: [PipeOrders] })
class PipeModule {}

async function check(module: common.Type, pipe?: PipeTransform) {
  const app = await create(module);
  if (pipe) app.useGlobalPipes(pipe);
  const call = await listen(app);
  const post = (body: unknown) => call('/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const valid = await post({ name: 'Ada', items: [{ sku: 'a', qty: 1, extra: true }], extra: true });
  expect([valid.status, await valid.json()]).toEqual([201, { name: 'Ada', items: [{ sku: 'a', qty: 1 }] }]);
  const invalid = await post({ name: 'Ada', items: [{ sku: 'a', qty: 0 }] });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: 'Bad Request', message: [expect.stringMatching(/^items\.0\.qty: /)] });
}

test('a pipe validates the body with a Zod schema', () => check(PipeModule));

test.if('StandardSchemaValidationPipe' in common)('StandardSchemaValidationPipe reads the schema from @Body()', async () => {
  @Controller()
  class Orders {
    @Post() create(@Body({ schema: CreateOrder }) order: CreateOrder) { return order; }
  }
  @Module({ controllers: [Orders] })
  class OrdersModule {}
  await check(OrdersModule, new common.StandardSchemaValidationPipe());
});
