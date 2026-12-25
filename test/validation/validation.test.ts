import { expect, spyOn, test } from 'bun:test';
import { Body, Controller, Get, Module, Post, Query, ValidationPipe } from '@nestjs/common';
import type { ArgumentMetadata, ValidationPipeOptions } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { Expose, Transform, Type } from 'class-transformer';
import {
  Allow, ArrayMaxSize, IsArray, IsBoolean, IsDate, IsEmail, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min,
  ValidateBy, ValidateIf, ValidateNested, registerDecorator,
} from 'class-validator';
import { BunValidationPipe } from '../../src/validation/index.js';
import { httpApps, listen } from '../helpers.js';

const { create } = httpApps();

class Item {
  @IsString() @MaxLength(5) sku!: string;
  @IsInt() @Min(1) qty!: number;
  @IsOptional() @IsBoolean({ groups: ['admin'] }) gift?: boolean;
}
class Base { @IsString() @Length(1, 6, { message: '$property has a bad length' }) name!: string; @IsOptional() @IsIn(['a', 'b']) kind?: string }
class Order extends Base {
  @IsArray() @ArrayMaxSize(3) @ValidateNested({ each: true }) @Type(() => Item) items!: Item[];
  @IsOptional() @ValidateNested() @Type(() => Item) main?: Item | null;
  @IsOptional() @IsString({ each: true }) tags?: string[];
  @ValidateIf((order: Order) => order.kind === 'a') @IsEmail() email?: string;
  @IsInt({ context: { code: 1 } }) @Max(9) total: number = 3;
  @Allow() extra?: unknown;
  internal = 'default';
}
class Typed {
  @Type(() => Number) @IsNumber() price!: number;
  @IsOptional() @Type(() => Date) @IsDate() at?: Date;
  @IsOptional() @Type(() => String) @IsString({ each: true }) codes?: string[];
  @IsOptional() @Type(() => Boolean) flag?: boolean;
  @Allow() @Type(() => Item) raw?: Item;
  @Allow() @Type(() => Number) limit: unknown = '5';
  @Allow() @Type(() => Date) from: unknown = '2026-01-01';
}
class Implicit { @IsInt() page!: number; @IsOptional() @IsBoolean() all?: boolean; @IsOptional() @IsString() q?: string; @IsOptional() @IsArray() ids?: string[]; @IsOptional() @ValidateNested() item?: Item }
class Untyped { @ValidateNested() item!: object; @IsOptional() @IsString() note?: string }
class Empty { free?: string }
class Accessors { @IsOptional() @IsString() name?: string; get upper() { return this.name?.toUpperCase(); } method() { return 1; } call = () => 2; }
class Transformed { @Transform(({ value }) => String(value).trim()) @IsString() name!: string }
class Exposed { @Expose({ name: 'full_name' }) @IsString() name!: string }
class WithTransformed { @ValidateNested() @Type(() => Transformed) child!: Transformed }
class Discriminated { @ValidateNested() @Type(() => Item, { discriminator: { property: 'kind', subTypes: [{ value: Item, name: 'item' }] } }) child!: Item }
class Matching { @IsString() a!: string; @ValidateBy({ name: 'matches', validator: { validate: (value, args) => value === (args!.object as Matching).a } }) b!: string }

const optionSets: ValidationPipeOptions[] = [
  {}, { whitelist: true }, { transform: true }, { transform: true, whitelist: true }, { whitelist: true, forbidNonWhitelisted: true },
  { forbidUnknownValues: true, whitelist: true }, { stopAtFirstError: true, transform: true }, { disableErrorMessages: true },
  { transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } },
  { whitelist: true, transformOptions: { enableImplicitConversion: true } },
  { groups: ['admin'] }, { skipMissingProperties: true }, { transform: true, transformOptions: { exposeDefaultValues: true } },
];

let seed = Number(process.env.VALIDATION_SEED ?? 7);
const random = (max: number) => (seed = Math.imul(seed, 48271) & 0x7fffffff) % max;
const pick = <T>(values: readonly T[]) => values[random(values.length)]!;
const leaf = () => pick<() => unknown>([
  () => 'a', () => 'abcdefgh', () => '', () => '5', () => 'true', () => 'x@example.com', () => 0, () => 1, () => 7, () => 2.5, () => -1, () => 1e9,
  () => true, () => false, () => null, () => undefined, () => '2026-01-02T03:04:05Z', () => 1767225600000,
])();
const item = (): unknown => random(8) ? { sku: random(5) ? 'ab' : leaf(), qty: random(5) ? 2 : leaf(), ...random(4) ? {} : { gift: leaf() }, ...noise() } : leaf();
const odd = (): unknown => pick<() => unknown>([
  leaf, leaf, item, () => [], () => ({}), () => [leaf(), leaf()], () => [[leaf()]], () => [item(), item()], () => ({ deep: { a: [leaf()] } }),
  () => Object.assign([], { 1: 'a' }), () => new Date(5), () => Buffer.from('ab'), () => new Map([['a', 1]]), () => ({ toString: 'x' }),
  () => JSON.parse('{"__proto__":{"admin":true}}'), () => ({ constructor: 'x' }), () => Object.assign(Object.create(null), { a: 1 }),
])();
const noise = () => random(5) ? {} : { [pick(['other', '__proto__x', 'constructor', 'toString', 'internal', 'upper', 'method', 'call', '1', 'prototype'])]: odd() };
const some = (fields: Record<string, () => unknown>) => {
  const value: Record<string, unknown> = {};
  for (const [name, valid] of Object.entries(fields)) if (random(12)) value[name] = random(9) ? valid() : odd();
  return Object.assign(value, noise());
};
const list = <T>(make: () => T) => () => Array.from({ length: random(4) }, make);
const good = () => ({ sku: 'ab', qty: 1 + random(5) });
const cases: [new () => object, () => unknown][] = [
  [Order, () => some({ name: () => 'Ada', kind: () => pick(['a', 'b', undefined, null]), items: list(good), main: () => pick([good(), null]), tags: list(() => 'x'), email: () => 'x@example.com', total: () => random(12), extra: () => ({ a: [1, { b: 2 }] }) })],
  [Item, item],
  [Typed, () => some({ price: () => pick(['5', 5, 'x']), at: () => '2026-01-01', codes: () => [1, 'a'], flag: () => 'false', limit: () => '6', raw: () => ({ ...good(), more: 1 }) })],
  [Implicit, () => some({ page: () => pick(['3', 3]), all: () => 'false', q: () => 5, ids: () => pick<unknown>([['1', 2], 'a']), item: good })],
  [Untyped, () => some({ item: () => ({ a: 1 }), note: () => 'n' })],
  [Empty, () => some({ free: () => 'x' })],
  [Accessors, () => some({ name: () => 'x' })],
  [Transformed, () => some({ name: () => ' x ' })],
  [Exposed, () => some({ full_name: () => 'x', name: () => 'y' })],
  [WithTransformed, () => some({ child: () => ({ name: ' x ' }) })],
  [Discriminated, () => some({ child: () => ({ kind: 'item', ...good() }) })],
  [Matching, () => some({ a: () => 'a', b: () => 'a' })],
];

/** Describes a value with its classes and key order. */
function describe(value: unknown): unknown {
  if (typeof value === 'function') return 'function';
  if (value === null || typeof value !== 'object') return Object.is(value, -0) ? '-0' : value === undefined ? 'undefined' : value;
  const type = Object.getPrototypeOf(value)?.constructor?.name ?? 'null';
  if (value instanceof Date) return [type, String(value.getTime())];
  if (value instanceof Map) return [type, [...value].map(describe)];
  if (Buffer.isBuffer(value)) return [type, value.toString('hex')];
  return [type, Object.keys(value).map(key => [key, describe((value as Record<string, unknown>)[key])])];
}
async function outcome(pipe: ValidationPipe, value: unknown, metadata: ArgumentMetadata) {
  let result: unknown;
  try {
    const output = await pipe.transform(value, metadata);
    result = { same: output === value, output: describe(output) };
  } catch (error) {
    result = { error: (error as { getResponse?(): unknown }).getResponse?.() ?? String(error) };
  }
  return { result, input: describe(value) };
}

test('results, errors and the request body match ValidationPipe for generated values', async () => {
  const original = spyOn(ValidationPipe.prototype, 'transform');
  let fast = 0;
  try {
    for (const options of optionSets) {
      const stock = new ValidationPipe(options);
      const pipe = new BunValidationPipe(options);
      for (const [metatype, make] of cases) {
        for (let run = 0; run < 250; run++) {
          const start = seed;
          const first = make();
          const end = seed;
          seed = start;
          const second = make();
          expect(seed).toBe(end);
          const metadata: ArgumentMetadata = { type: 'body', metatype };
          const expected = await outcome(stock, first, metadata);
          original.mockClear();
          const actual = await outcome(pipe, second, metadata);
          expect({ options, dto: metatype.name, start, ...actual }).toEqual({ options, dto: metatype.name, start, ...expected });
          if ('error' in (expected.result as object)) continue;
          if (!original.mock.calls.length) fast++;
        }
      }
    }
  } finally {
    original.mockRestore();
  }
  // Guards against a fast path that never runs.
  expect(fast).toBeGreaterThan(2_000);
}, 60_000);

async function usesOriginal(pipe: ValidationPipe, value: unknown, metatype: new () => object) {
  await pipe.transform(value, { type: 'body', metatype }).catch(() => {});
  const original = spyOn(ValidationPipe.prototype, 'transform');
  try {
    await pipe.transform(value, { type: 'body', metatype }).catch(() => {});
    return original.mock.calls.length > 0;
  } finally {
    original.mockRestore();
  }
}

test('valid values take the fast path, and unsupported features take the original one', async () => {
  const order = { name: 'Ada', items: [good()], total: 1, tags: ['x', 'y'] };
  for (const options of [{}, { whitelist: true }, { transform: true }, { transform: true, transformOptions: { enableImplicitConversion: true } }]) {
    expect(await usesOriginal(new BunValidationPipe(options), order, Order)).toBe(false);
  }
  expect(await usesOriginal(new BunValidationPipe(), { ...order, total: 'x' }, Order)).toBe(true);
  expect(await usesOriginal(new BunValidationPipe({ groups: ['admin'] }), order, Order)).toBe(true);
  for (const [value, metatype] of [[{ name: 'x' }, Transformed], [{ name: 'x' }, Exposed], [{ child: { name: 'x' } }, WithTransformed]] as const) {
    expect(await usesOriginal(new BunValidationPipe(), value, metatype)).toBe(true);
  }
  class Custom extends BunValidationPipe { protected override validate() { return []; } }
  expect(await new Custom().transform({ name: 1 }, { type: 'body', metatype: Base })).toEqual({ name: 1 });
});

test('asynchronous rules run once per request and still reject', async () => {
  let calls = 0;
  const free = (async: boolean): PropertyDecorator => (target, propertyName) => registerDecorator({
    name: 'free', target: target.constructor, propertyName: String(propertyName), async,
    options: { message: 'taken' }, validator: { validate: async value => { calls++; return value !== 'taken'; } },
  });
  class Marked { @free(true) name!: string }
  class Unmarked { @free(false) name!: string }
  const pipe = new BunValidationPipe();
  for (const metatype of [Marked, Unmarked]) {
    const send = (name: string) => pipe.transform({ name }, { type: 'body', metatype });
    await send('first');
    calls = 0;
    await send('free');
    expect(calls).toBe(1);
    await expect(send('taken')).rejects.toMatchObject({ response: { message: ['taken'] } });
    expect(calls).toBe(2);
  }
});

test('the pipe works as a global provider, on a parameter and for query strings', async () => {
  class Search { @Type(() => Number) @IsInt() page!: number; @IsOptional() @IsString() q?: string }
  @Controller()
  class Routes {
    @Post() add(@Body() body: Order) { return { order: body instanceof Order, item: body.items[0] instanceof Item, body }; }
    @Get() find(@Query(new BunValidationPipe({ transform: true, whitelist: true })) query: Search) { return query; }
  }
  @Module({
    controllers: [Routes],
    providers: [{ provide: APP_PIPE, useClass: BunValidationPipe }, { provide: 'pipe', useFactory: () => new BunValidationPipe() }],
  })
  class App {}
  const app = await create(App);
  app.useGlobalPipes(new BunValidationPipe({ transform: true, whitelist: true }));
  const call = await listen(app);
  const post = (body: unknown) => call('/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(await (await call('/?page=2&q=x&z=1')).json()).toEqual({ page: 2, q: 'x' });
  expect(await (await post({ name: 'Ada', items: [{ ...good(), z: 1 }], z: 1 })).json()).toMatchObject({ order: true, item: true, body: { name: 'Ada', total: 3 } });
  const invalid = await post({ name: 'Ada', items: [{ sku: 'ab', qty: 0 }] });
  expect([invalid.status, await invalid.json()]).toEqual([400, { message: ['items.0.qty must not be less than 1'], error: 'Bad Request', statusCode: 400 }]);
});
