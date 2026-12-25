import type { ValidationPipe } from '@nestjs/common';

type Class = new () => object;
type Scalar = typeof String | typeof Number | typeof Boolean | typeof Date;
type Condition = (object: object, value: unknown) => unknown;
type Constraint = {
  async?: boolean;
  instance: { validate(value: unknown, args: object): unknown };
};

/** The parts of class-validator's metadata that the plan reads. */
type RuleMetadata = {
  type: string;
  propertyName: string;
  constraints: unknown[];
  constraintCls: unknown;
  each?: boolean;
  validateIf?: Condition;
};
export type RuleStorage = {
  getTargetValidationMetadatas(target: Class, schema: undefined, always: boolean, strictGroups: boolean, groups?: string[]): RuleMetadata[];
  getTargetValidatorConstraints(target: unknown): Constraint[];
};

/** The parts of class-transformer's metadata that the plan reads. They are private there. */
type TypeMetadata = {
  reflectedType: unknown;
  typeFunction?: (options?: object) => unknown;
  options?: { discriminator?: unknown };
};
type ByProperty<T> = Map<unknown, Map<string | undefined, T>>;
export type TypeStorage = {
  _typeMetadatas: ByProperty<TypeMetadata>;
  _transformMetadatas: ByProperty<unknown>;
  _exposeMetadatas: ByProperty<unknown>;
  _excludeMetadatas: ByProperty<unknown>;
};

type Rule = { validate: Constraint['instance']; constraints: unknown[]; each: boolean; when?: Condition };
type Property = { conditions: Condition[]; rules: Rule[]; nested: boolean };
type PropertyType =
  | { kind: 'scalar'; type: Scalar }
  | { kind: 'class'; type: Class }
  // Arrays and unions seen through enableImplicitConversion, where primitives stay as they are.
  | { kind: 'primitives' };
type Plan = {
  type: Class;
  properties: Map<string, Property>;
  /** Types from @Type(), which apply in both directions. */
  types: Map<string, PropertyType>;
  /** Types that enableImplicitConversion reads from TypeScript, which apply to the request only. */
  implicit: Map<string, PropertyType>;
};

export type PlanOptions = {
  whitelist: boolean;
  forbidNonWhitelisted: boolean;
  forbidUnknownValues: boolean;
  implicitConversion: boolean;
};

/** Thrown when only the libraries themselves can tell the result. */
const unsupported = new Error('Not covered by the validation plan');
const bail = (): never => { throw unsupported; };

const scalars = new Set<unknown>([String, Number, Boolean, Date]);
const isScalar = (type: unknown): type is Scalar => scalars.has(type);
const nativeClass = (type: Function) => /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(type));

function isPromise(value: unknown): value is Promise<unknown> {
  return value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function';
}

function isPrimitive(value: unknown) {
  switch (typeof value) {
    case 'string': case 'number': case 'boolean': case 'undefined': return true;
    default: return value === null;
  }
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

/** Nest deletes these keys, and class-transformer skips names that every object has. */
function checkKey(key: string) {
  if (key in Object.prototype || key === 'prototype') bail();
}

function mapArray(values: unknown[], convert: (value: unknown) => unknown) {
  const result: unknown[] = [];
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    // Nest closes the gaps of sparse arrays.
    if (value === undefined && !(index in values)) bail();
    result.push(convert(value));
  }
  return result;
}

function copy(value: unknown): unknown {
  if (isPrimitive(value)) return value;
  if (Array.isArray(value)) return mapArray(value, copy);
  if (!isPlain(value)) return bail();
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    checkKey(key);
    result[key] = copy(value[key]);
  }
  return result;
}

function convertScalar(type: Scalar, value: unknown) {
  if (value === null || value === undefined) return value;
  if (type === Date) {
    if (value instanceof Date) return new Date(value.valueOf());
    return isPrimitive(value) ? new Date(value as string) : bail();
  }
  return isPrimitive(value) ? (type as typeof String)(value) : bail();
}

/**
 * Reads the rules of each class once and applies them to plain JSON-like values.
 * Everything else, including a value that breaks a rule, throws, and the caller repeats the work with the libraries.
 */
export class Plans {
  private readonly plans = new Map<Class, Plan | undefined>();

  constructor(
    private readonly rules: RuleStorage,
    private readonly types: TypeStorage,
    private readonly options: PlanOptions,
  ) {}

  supports(type: unknown): type is Class {
    return typeof type === 'function' && this.plan(type as Class) !== undefined;
  }

  /** Returns a validated instance of the class. */
  run(type: Class, value: unknown) {
    // Query strings have no prototype.
    if (!isPlain(value) && !(value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === null)) bail();
    const plan = this.plan(type) ?? bail();
    const entity = this.build(plan, value as Record<string, unknown>, true);
    this.validate(plan, entity);
    return entity;
  }

  /** Does the work of classToPlain() for an instance that run() returned. */
  toPlain(value: unknown): unknown {
    if (isPrimitive(value)) return value;
    if (Array.isArray(value)) return mapArray(value, item => this.toPlain(item));
    if (value instanceof Date) return new Date(value.valueOf());
    if (isPlain(value)) return copy(value);
    const plan = this.plans.get((value as object).constructor as Class) ?? bail();
    if (Object.getPrototypeOf(value) !== plan.type.prototype) bail();
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      checkKey(key);
      const type = plan.types.get(key);
      result[key] = type ? this.typedToPlain(type, source[key]) : this.toPlain(source[key]);
    }
    return result;
  }

  private typedToPlain(type: PropertyType, value: unknown): unknown {
    if (Array.isArray(value)) return mapArray(value, item => this.typedToPlain(type, item));
    if (type.kind === 'scalar') return convertScalar(type.type, value);
    // A default value can be a plain object where @Type() names a class.
    return isPlain(value) ? bail() : this.toPlain(value);
  }

  private plan(type: Class): Plan | undefined {
    if (this.plans.has(type)) return this.plans.get(type);
    const plan = this.compile(type);
    this.plans.set(type, plan);
    for (const property of plan?.types.values() ?? []) {
      if (property.kind !== 'class' || this.plan(property.type)) continue;
      this.plans.set(type, undefined);
      return;
    }
    return plan;
  }

  private compile(type: Class): Plan | undefined {
    if (typeof type.prototype !== 'object' || nativeClass(type)) return;
    const types = new Map<string, PropertyType>();
    for (let owner: unknown = type; typeof owner === 'function' && owner !== Function.prototype; owner = Object.getPrototypeOf(owner)) {
      const { _transformMetadatas, _exposeMetadatas, _excludeMetadatas, _typeMetadatas } = this.types;
      if ([_transformMetadatas, _exposeMetadatas, _excludeMetadatas].some(metadata => metadata.get(owner)?.size)) return;
      for (const [name, metadata] of _typeMetadatas.get(owner) ?? []) {
        if (name === undefined) return;
        if (types.has(name)) continue;
        const { typeFunction, reflectedType, options } = metadata;
        // A type function with parameters chooses the type for each value.
        if (!typeFunction || typeFunction.length || options?.discriminator) return;
        const target = typeFunction();
        if (![undefined, Object, Array].includes(reflectedType as undefined) && reflectedType !== target) return;
        if (isScalar(target)) types.set(name, { kind: 'scalar', type: target });
        else if (typeof target === 'function' && !nativeClass(target)) types.set(name, { kind: 'class', type: target as Class });
        else return;
      }
    }

    const properties = new Map<string, Property>();
    for (const metadata of this.rules.getTargetValidationMetadatas(type, undefined, false, false)) {
      let property = properties.get(metadata.propertyName);
      if (!property) properties.set(metadata.propertyName, property = { conditions: [], rules: [], nested: false });
      switch (metadata.type) {
        case 'whitelistValidation': break;
        case 'nestedValidation': property.nested = true; break;
        case 'conditionalValidation': property.conditions.push(metadata.constraints[0] as Condition); break;
        case 'customValidation':
          for (const constraint of this.rules.getTargetValidatorConstraints(metadata.constraintCls)) {
            if (constraint.async) return;
            property.rules.push({
              validate: constraint.instance, constraints: metadata.constraints, each: !!metadata.each, when: metadata.validateIf,
            });
          }
          break;
        default: return;
      }
    }
    return { type, properties, types, implicit: new Map() };
  }

  private typeOf(plan: Plan, key: string) {
    const declared = plan.types.get(key) ?? plan.implicit.get(key);
    if (declared || !this.options.implicitConversion) return declared;
    const reflected: unknown = Reflect.getMetadata('design:type', plan.type.prototype, key);
    // Only declared properties have a type, so requests cannot grow the map.
    if (reflected === undefined) return;
    let type: PropertyType;
    if (isScalar(reflected)) type = { kind: 'scalar', type: reflected };
    else if (reflected === Array || reflected === Object) type = { kind: 'primitives' };
    else if (typeof reflected === 'function' && !nativeClass(reflected)) type = { kind: 'class', type: reflected as Class };
    else return bail();
    plan.implicit.set(key, type);
    return type;
  }

  private build(plan: Plan, value: Record<string, unknown>, validated: boolean) {
    const entity = new plan.type() as Record<string, unknown>;
    if (Object.getPrototypeOf(entity) !== plan.type.prototype || entity.constructor !== plan.type) bail();
    const whitelist = validated && this.options.whitelist;
    for (const key of Object.keys(value)) {
      checkKey(key);
      // class-transformer skips methods and getters.
      if (key in plan.type.prototype || typeof entity[key] === 'function') bail();
      const item = value[key];
      const property = plan.properties.get(key);
      if (whitelist && !property) {
        if (this.options.forbidNonWhitelisted) bail();
        // The value is dropped, but Nest also removes unsafe keys from the request body.
        copy(item);
        continue;
      }
      const type = this.typeOf(plan, key);
      entity[key] = type ? this.convert(type, item, validated && !!property?.nested) : copy(item);
    }
    if (whitelist) {
      // Fields with a default value are not in the request.
      for (const key of Object.keys(entity)) {
        if (plan.properties.has(key)) continue;
        if (this.options.forbidNonWhitelisted) bail();
        delete entity[key];
      }
    }
    return entity;
  }

  private convert(type: PropertyType, value: unknown, validated: boolean): unknown {
    if (Array.isArray(value)) {
      if (type.kind === 'scalar' && this.options.implicitConversion) bail();
      return mapArray(value, item => this.convert(type, item, validated));
    }
    if (type.kind === 'scalar') return convertScalar(type.type, value);
    if (isPrimitive(value)) return value;
    if (type.kind !== 'class' || !isPlain(value)) return bail();
    return this.build(this.plan(type.type) ?? bail(), value, validated);
  }

  private validate(plan: Plan, entity: Record<string, unknown>) {
    if (this.options.forbidUnknownValues && !plan.properties.size) bail();
    for (const [name, property] of plan.properties) {
      const value = entity[name];
      if (isPromise(value)) bail();
      let applies = true;
      for (const condition of property.conditions) if (!condition(entity, value)) applies = false;
      if (!applies) continue;
      for (const rule of property.rules) {
        if (rule.when && !rule.when(entity, value)) continue;
        const args = { targetName: plan.type.name, property: name, object: entity, value, constraints: rule.constraints };
        if (!rule.each || !(Array.isArray(value) || value instanceof Set || value instanceof Map)) this.check(plan, rule, value, args);
        else for (const item of value.values()) this.check(plan, rule, item, args);
      }
      if (property.nested && value !== undefined) this.validateNested(value);
    }
  }

  private validateNested(value: unknown) {
    if (Array.isArray(value)) {
      for (const item of value) if (item !== undefined) this.validateNested(item);
      return;
    }
    if (value === null || typeof value !== 'object' || isPlain(value)) return bail();
    const plan = this.plans.get(value.constructor as Class) ?? bail();
    this.validate(plan, value as Record<string, unknown>);
  }

  private check(plan: Plan, rule: Rule, value: unknown, args: object) {
    const valid = rule.validate.validate(value, args);
    if (isPromise(valid)) {
      // The rule must not run twice for later requests.
      this.plans.set(plan.type, undefined);
      valid.catch(() => {});
      bail();
    }
    if (!valid) bail();
  }
}

/** Methods whose behavior the plan reproduces. A subclass that replaces one of them gets the original path. */
export const reproduced = [
  'validate', 'loadValidator', 'loadTransformer', 'stripProtoKeys', 'toEmptyIfNil', 'isPrimitive', 'closeArrayGaps', 'isBinary',
  'findNestedBinaryValues', 'hasValidationRules',
] as unknown as (keyof ValidationPipe)[];
