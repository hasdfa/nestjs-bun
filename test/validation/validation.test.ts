import { expect, spyOn, test } from 'bun:test';
import { Body, Controller, Get, Module, Post, Query, ValidationPipe } from '@nestjs/common';
import type { ArgumentMetadata, ValidationPipeOptions } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { Expose, Transform, Type } from 'class-transformer';
import {
  Allow, ArrayMaxSize, IsArray, IsBoolean, IsDate, IsEmail, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min,
  Validate, ValidateBy, ValidateIf, ValidateNested, ValidatorConstraint, getMetadataStorage, registerDecorator, useContainer,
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

class Conditional {
  @ValidateIf((value: Conditional) => value.on === true) @ValidateNested() @Type(() => Item) item?: Item;
  @ValidateIf((value: Conditional) => value.on === true) @ValidateNested({ each: true }) @Type(() => Item) items?: Item[];
  // Sees the unknown fields of `later`, which is validated after it.
  @ValidateIf((value: Conditional) => !(value.later as { other?: unknown } | undefined)?.other) @IsInt() count?: number;
  @IsOptional() @ValidateNested() @Type(() => Order) later?: Order;
  @Allow() on?: unknown;
}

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
  [Conditional, () => some({
    on: () => pick([true, false]), item: () => ({ ...good(), other: 1 }), items: list(() => ({ ...good(), other: 1 })), count: () => pick<unknown>([1, 'x']),
    later: () => ({ name: 'Ada', items: [{ ...good(), other: 1 }], total: 1, other: random(2) }),
  })],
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

test('unknown fields of a nested object stay when a condition skips its validation', async () => {
  const input = () => ({ on: false, item: { ...good(), other: 1 }, items: [{ sku: 1, other: 1 }], count: 1 });
  for (const options of [{ whitelist: true }, { whitelist: true, transform: true }, { whitelist: true, forbidNonWhitelisted: true }]) {
    const pipe = new BunValidationPipe(options);
    expect(await pipe.transform(input(), { type: 'body', metatype: Conditional })).toMatchObject({ item: { other: 1 }, items: [{ sku: 1, other: 1 }] });
    expect(await usesOriginal(pipe, input(), Conditional)).toBe(false);
  }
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

/** Runs the same steps with both pipes, on fresh classes, and expects the same results. */
async function same(run: (Pipe: typeof ValidationPipe) => unknown) {
  const results: unknown[] = [];
  for (const Pipe of [ValidationPipe, BunValidationPipe]) {
    results.push(await Promise.resolve().then(() => run(Pipe)).catch(error => error.getResponse?.() ?? String(error)));
  }
  expect(describe(results[1])).toEqual(describe(results[0]));
  return results[1];
}
const body = (metatype: new () => object): ArgumentMetadata => ({ type: 'body', metatype });

test('a condition of the parent sees the unknown fields of a nested object', async () => {
  class Child { @IsString() a!: string }
  class Parent {
    @ValidateIf((parent: Parent) => 'other' in parent.child) @IsInt() count!: number;
    @ValidateNested() @Type(() => Child) child!: Child;
  }
  expect(await same(Pipe => new Pipe({ whitelist: true }).transform({ count: 'bad', child: { a: 'x', other: 1 } }, body(Parent))))
    .toMatchObject({ statusCode: 400 });
});

test('options and methods that a subclass sets after super() apply, and so do later changes', async () => {
  class Dto { @IsString({ groups: ['admin'] }) label!: string }
  const send = (pipe: ValidationPipe) => pipe.transform({ label: 'x', extra: 1 }, body(Dto));
  expect(await same(Pipe => send(new class extends Pipe {
    constructor() { super({ transform: true }); Object.assign(this.validatorOptions, { groups: ['user'], forbidUnknownValues: true }); }
  }()))).toMatchObject({ statusCode: 400 });
  expect(await same(Pipe => send(new class extends Pipe {
    protected override validate = () => [{ property: 'label', constraints: { custom: 'rejected' } }];
  }()))).toMatchObject({ message: ['rejected'] });
  class Count { @IsInt() count!: number }
  await same(async Pipe => {
    const transformOptions = { enableImplicitConversion: true };
    const pipe = new Pipe({ transform: true, transformOptions });
    const first = await pipe.transform({ count: '1' }, body(Count));
    transformOptions.enableImplicitConversion = false;
    return [first, await pipe.transform({ count: '2' }, body(Count)).catch(error => error.message)];
  });
  await same(Pipe => new Pipe({ transform: true, transformOptions: { exposeUnsetFields: undefined } }).transform({ count: 1, note: undefined }, body(Count)));
});

test('constraint classes come from the container for each value', async () => {
  @ValidatorConstraint({ name: 'policy' })
  class Policy { constructor(private readonly allowed = false) {} validate() { return this.allowed; } }
  class Dto { @Validate(Policy) input!: string }
  try {
    const result = await same(async Pipe => {
      let requests = 0;
      useContainer({ get: (type: unknown) => type === Policy ? new Policy(++requests === 1) : undefined }, { fallback: true });
      const pipe = new Pipe({ transform: true });
      const send = () => pipe.transform({ input: 'x' }, body(Dto)).then(() => 'accepted', () => 'rejected');
      return [await send(), await send()];
    });
    expect(result).toEqual(['accepted', 'rejected']);
  } finally {
    useContainer(undefined as never);
  }
});

test('a constraint class with the name of the class-validator wrapper comes from the container too', async () => {
  @ValidatorConstraint()
  class CustomConstraint { constructor(private readonly allowed = false) {} validate() { return this.allowed; } }
  class Dto { @Validate(CustomConstraint) input!: string }
  try {
    const result = await same(async Pipe => {
      let requests = 0;
      useContainer({ get: (type: unknown) => type === CustomConstraint ? new CustomConstraint(++requests === 1) : undefined }, { fallback: true });
      const pipe = new Pipe();
      const send = () => pipe.transform({ input: 'x' }, body(Dto)).then(() => 'accepted', () => 'rejected');
      return [await send(), await send()];
    });
    expect(result).toEqual(['accepted', 'rejected']);
  } finally {
    useContainer(undefined as never);
  }
});

test('a rule may return a thenable without catch()', async () => {
  // oxlint-disable-next-line unicorn/no-thenable
  const thenable = (valid: boolean) => ({ then: (resolve: (valid: boolean) => unknown) => Promise.resolve(resolve(valid)) }) as Promise<boolean>;
  for (const valid of [true, false]) {
    class Dto { @ValidateBy({ name: 'lookup', validator: { validate: () => thenable(valid) } }) input!: string }
    await same(async Pipe => {
      const send = () => new Pipe().transform({ input: 'x' }, body(Dto)).then(() => 'accepted', error => error.getResponse?.() ?? String(error));
      return [await send(), await send()];
    });
  }
});

test('an error of a condition is not hidden by a second attempt', async () => {
  expect(await same(Pipe => {
    let calls = 0;
    class Dto { @ValidateIf(() => { if (++calls === 1) throw new Error('lookup failed'); return true; }) @IsString() name!: string }
    return new Pipe().transform({ name: 'Ada' }, body(Dto));
  })).toBe('Error: lookup failed');
});

test('a @Type() function runs for each value', async () => {
  class A { @Allow() n!: unknown }
  class B { @IsInt() n!: number }
  await same(async Pipe => {
    let type: typeof A | typeof B = A;
    class Dto { @ValidateNested() @Type(() => type) item!: unknown }
    const pipe = new Pipe({ transform: true });
    const send = () => pipe.transform({ item: { n: 'x' } }, body(Dto)).catch(error => error.message);
    const first = await send();
    type = B;
    return [first, await send()];
  });
  class ByValue {
    @Allow() @Type((context = undefined as { object: { kind?: string } } | undefined) => context?.object.kind === 'number' ? Number : String) value!: unknown;
  }
  await same(Pipe => new Pipe({ transform: true }).transform({ kind: 'number', value: '4' }, body(ByValue)));
  class Broken { @Allow() note!: string; @Allow() @Type(() => { throw new Error('not ready'); }) plugin?: unknown }
  await same(Pipe => new Pipe({ transform: true }).transform({ note: 'x' }, body(Broken)));
  await same(Pipe => new Pipe({ transform: true }).transform({ plugin: {} }, body(Broken)));
});

test('DTO classes are constructed as often as by the stock pipe', async () => {
  let id = 0;
  class Trimmed { id = ++id; #email = ''; @Allow() set email(value: string) { this.#email = value.trim(); } get email() { return this.#email; } }
  class Labels { id = ++id; @Allow() labels!: { en: string } }
  class Dated { @Allow() stamp = { id: ++id, at: new Date(0) } }
  class Dropped { @Allow() ok = true; @Type(() => Trimmed) other?: Trimmed }
  class Unsupported { @Transform(({ value }) => value) x?: number }
  class First { @Allow() @Type(() => Second) second?: unknown; @Allow() @Type(() => Unsupported) item?: Unsupported }
  class Second { id = ++id; @Allow() @Type(() => First) first?: First }
  const implicit = { transform: true, transformOptions: { enableImplicitConversion: true } };
  for (const [metatype, value, options] of [
    [Trimmed, { email: ' a ' }, { transform: true }], [Labels, { labels: { en: 'x' } }, implicit], [Dated, {}, { whitelist: true }],
    [Dropped, { other: {} }, { whitelist: true }], [First, {}, { transform: true }], [Second, { first: {} }, { transform: true }],
  ] as const) {
    await same(async Pipe => { id = 0; return [await new Pipe(options).transform(structuredClone(value), body(metatype)), id]; });
  }
});

test('collections, numeric names and repeated decorators behave as in the libraries', async () => {
  class Tags extends Array<string> {}
  class Codes extends Set<string> {}
  class Collections { @Allow() @Type(() => Tags) tags!: Tags; @Allow() @Type(() => Codes) codes!: Codes }
  await same(async Pipe => {
    const { tags, codes } = await new Pipe({ transform: true }).transform({ tags: ['a'], codes: ['a', 'a'] }, body(Collections));
    return [tags.constructor.name, codes instanceof Set, [...codes]];
  });
  const visits: string[] = [];
  const visit = (name: string) => ValidateIf(() => { visits.push(name); return true; });
  class Row { @visit('2') @Allow() 2!: string; @visit('1') @Allow() 1!: string }
  class Twice { @ValidateNested() @ValidateNested() @Type(() => Row) row!: Row }
  const append = ValidateBy({ name: 'append', validator: { validate: (item, args) => { if (item === 'a') args!.value.push('b'); visits.push(item); return true; } } }, { each: true });
  class Appended { @append items!: string[] }
  for (const [metatype, value] of [[Row, { 1: 'x', 2: 'y' }], [Twice, { row: { 1: 'x' } }], [Appended, { items: ['a'] }]] as const) {
    await same(async Pipe => { visits.length = 0; await new Pipe({ transform: true }).transform(structuredClone(value), body(metatype)); return [...visits]; });
  }
  class Base { @Type(() => Number) value: unknown = '5' }
  class Derived extends Base { @Type(() => String) override value: unknown = '5' }
  class Form { @Allow() @Type(() => Base) item = new Derived() }
  await same(Pipe => new Pipe({ whitelist: true }).transform({}, body(Form)));
});

type Dto = new () => object;
/** Copies the decorators to a class without a common ancestor, as PartialType() and PickType() of @nestjs/mapped-types do. */
async function mapped(parent: Dto, partial: boolean, picked: (name: string) => boolean): Promise<Dto> {
  const { defaultMetadataStorage: { _typeMetadatas: types } } = await import('class-transformer/cjs/storage.js' as string);
  class Mapped { constructor() { for (const [name, value] of Object.entries(new parent())) if (value !== undefined && picked(name)) Object.assign(this, { [name]: value }); } }
  const rules = getMetadataStorage();
  const found = rules.getTargetValidationMetadatas(parent, undefined as never, false, false).filter(rule => picked(rule.propertyName));
  for (const rule of found) {
    rules.addValidationMetadata({ ...rule, target: Mapped });
    const type: unknown = Reflect.getMetadata('design:type', parent.prototype, rule.propertyName);
    if (type) Reflect.defineMetadata('design:type', type, Mapped.prototype, rule.propertyName);
  }
  if (partial) for (const { propertyName } of found) IsOptional()(Mapped.prototype, propertyName);
  const copied = new Map<string, object>();
  for (let owner: Dto = parent; owner !== Function.prototype as unknown; owner = Object.getPrototypeOf(owner)) {
    for (const [name, type] of types.get(owner) ?? []) if (picked(name) && !copied.has(name)) copied.set(name, { ...type, target: Mapped });
  }
  if (copied.size) types.set(Mapped, copied);
  return Mapped;
}

test('generated classes with inheritance and mapped types match ValidationPipe', async () => {
  const names = ['a', 'b', 'c', 'd', '1', '0', 'name', 'length'];
  type Fields = Map<string, () => unknown>;
  const make = (fields: Fields) => () => some(Object.fromEntries(fields));
  const field = (child?: [Dto, Fields]): [PropertyDecorator[], unknown, () => unknown] => {
    const options = random(6) ? {} : pick([{ always: true }, { groups: ['admin'] }, { each: true }, { validateIf: (object: { a?: unknown }) => object.a !== 1 }]);
    const kinds: (() => [PropertyDecorator[], unknown, () => unknown])[] = [
      () => [[IsString(options), MaxLength(4)], String, () => pick(['a', '5', ''])], () => [[IsInt(options)], Number, () => pick([1, 5])],
      () => [[IsNumber({}, options), Type(() => Number)], Number, () => pick(['5', 5])], () => [[IsDate(options), Type(() => Date)], Date, () => '2026-01-01'],
      () => [[IsString({ each: true }), ArrayMaxSize(3)], Array, list(() => 'a')], () => [[Allow()], pick([Object, String, Array]), odd], () => [[], undefined, leaf],
      () => [[ValidateBy({ name: 'sees', validator: { validate: (_, args) => !(args!.object as { c?: { other?: unknown } }).c?.other } }, options)], Object, leaf],
    ];
    if (!child || random(3)) return pick(kinds)();
    const [type, fields] = child;
    return random(2) ? [[ValidateNested(options), ...random(4) ? [Type(() => type)] : []], type, make(fields)]
      : [[ValidateNested({ each: true }), Type(() => type)], Array, list(make(fields))];
  };
  const original = spyOn(ValidationPipe.prototype, 'transform');
  let fast = 0;
  try {
    for (let round = 0; round < 60; round++) {
      const pool: [Dto, Fields][] = [];
      for (let index = 0; index < 4; index++) {
        const [parent, inherited] = pool.length && random(2) ? pick(pool) : [class {}, new Map<string, () => unknown>()];
        const value = leaf();
        const Generated = random(4) ? class extends parent {} : class extends parent { b = value; };
        const fields: Fields = new Map(inherited);
        for (const name of names.filter(() => !random(3))) {
          const [decorators, design, valid] = field(pool.length ? pick(pool) : undefined);
          const condition = pick([[], [], [IsOptional()], [ValidateIf((_, item) => item !== undefined)], [ValidateIf((object: { d?: { other?: unknown } }) => !object.d?.other)]]);
          if (design) Reflect.defineMetadata('design:type', design, Generated.prototype, name);
          for (const decorate of [...condition, ...decorators]) decorate(Generated.prototype, name);
          fields.set(name, valid);
        }
        pool.push([Generated, fields]);
        const left = names.filter(() => random(3));
        if (!random(3)) pool.push([await mapped(Generated, !random(2), name => left.includes(name)), fields]);
      }
      for (const options of optionSets) {
        const [metatype, fields] = pick(pool);
        const pipes = [new ValidationPipe(options), new BunValidationPipe(options)] as const;
        for (let run = 0; run < 4; run++) {
          const start = seed;
          const first = make(fields)();
          seed = start;
          const second = make(fields)();
          const expected = await outcome(pipes[0], first, body(metatype));
          original.mockClear();
          const actual = await outcome(pipes[1], second, body(metatype));
          expect({ options, round, start, ...actual }).toEqual({ options, round, start, ...expected });
          if (!('error' in (expected.result as object)) && !original.mock.calls.length) fast++;
        }
      }
    }
  } finally {
    original.mockRestore();
  }
  expect(fast).toBeGreaterThan(100);
}, 60_000);

test('request-scoped pipes leave nothing behind', async () => {
  const { defaultMetadataStorage } = await import('class-transformer/cjs/storage.js' as string);
  await new BunValidationPipe().transform({ a: 'x' }, body(Matching)).catch(() => {});
  const before = defaultMetadataStorage._typeMetadatas.size;
  for (let index = 0; index < 5; index++) await new BunValidationPipe().transform({ a: 'x', b: 'x' }, body(Matching));
  expect(defaultMetadataStorage._typeMetadatas.size).toBe(before);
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
