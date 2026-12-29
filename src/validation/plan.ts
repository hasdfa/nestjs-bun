import type { ValidationPipe } from '@nestjs/common';

type Class = new () => object;
type Scalar = typeof String | typeof Number | typeof Boolean | typeof Date;
type Condition = (object: object, value: unknown) => unknown;
type Constraint = {
  async?: boolean;
  /** Asks the class-validator container on every read. */
  readonly instance: { validate(value: unknown, args: object): unknown };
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
  typeFunction?: (options?: { newObject: object; object: object; property: string }) => unknown;
  options?: { discriminator?: unknown };
};
type ByProperty<T> = Map<unknown, Map<string | undefined, T>>;
export type TypeStorage = {
  _typeMetadatas: ByProperty<TypeMetadata>;
  _transformMetadatas: ByProperty<unknown>;
  _exposeMetadatas: ByProperty<unknown>;
  _excludeMetadatas: ByProperty<unknown>;
};

type Rule = { metadata: RuleMetadata; constraints: { readonly instance: Constraint['instance'] }[] };
type Property = { conditions: [Condition][]; rules: Rule[]; nested: boolean };
type PropertyType =
  | { kind: 'scalar'; type: Scalar }
  | { kind: 'class'; type: Class }
  // Seen through enableImplicitConversion.
  | { kind: 'object' | 'array' };
/** A @Type() decorator. Its function runs for each value, as in class-transformer, and may change its answer. */
type DeclaredType = { typeFunction: NonNullable<TypeMetadata['typeFunction']>; reflected: unknown; collection: boolean; last?: unknown; type?: PropertyType };
type Plan = {
  type: Class;
  properties: Map<string, Property>;
  nested: string[];
  /** Types from @Type(), which apply in both directions. */
  types: Map<string, DeclaredType>;
  /** Types that enableImplicitConversion reads from TypeScript, which apply to the request only. */
  implicit: Map<string, PropertyType>;
  /** Classes that the types probably lead to. */
  children: Class[];
};

export type PlanOptions = {
  whitelist: boolean;
  forbidNonWhitelisted: boolean;
  forbidUnknownValues: boolean;
  implicitConversion: boolean;
};

/** Thrown when only the libraries themselves can tell the result. */
export const unsupported = new Error('Not covered by the validation plan');
const bail = (): never => { throw unsupported; };

const scalars = new Set<unknown>([String, Number, Boolean, Date]);
const isScalar = (type: unknown): type is Scalar => scalars.has(type);
const isClass = (type: unknown): type is Class => typeof type === 'function' && !nativeClass(type);
const nativeClass = (type: Function) => /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(type));

/** class-validator wraps rules without a class of their own in this stateless one. An application can have a class of the same name. */
function isRuleWrapper(type: unknown) {
  if (typeof type !== 'function' || type.name !== 'CustomConstraint') return false;
  return /\{\s*return validator\.validate\(value, validationArguments\);?\s*\}$/.test(String((type.prototype as { validate?: unknown }).validate));
}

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

const isBinary = (value: unknown) => ArrayBuffer.isView(value) || value instanceof ArrayBuffer;

/** Finds the plan's equivalent of the class that a @Type() function returned. */
function declaredType(target: unknown, reflected: unknown): PropertyType {
  if (![undefined, Object, Array].includes(reflected as undefined) && reflected !== target) bail();
  if (isScalar(target)) return { kind: 'scalar', type: target };
  return isClass(target) ? { kind: 'class', type: target } : bail();
}

/** The items that a rule with `each` checks. */
function listOf(value: unknown) {
  if (Array.isArray(value)) return value as unknown[];
  return value instanceof Set || value instanceof Map ? [...value.values()] as unknown[] : undefined;
}

function resolveType(declared: DeclaredType, newObject: object, object: object, property: string) {
  const target = declared.typeFunction({ newObject, object, property });
  if (declared.type && declared.last === target) return declared.type;
  declared.type = declaredType(target, declared.reflected);
  declared.last = target;
  return declared.type;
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
  private readonly supported = new Map<Class, boolean>();

  constructor(
    private readonly rules: RuleStorage,
    private readonly types: TypeStorage,
    private readonly options: PlanOptions,
  ) {}

  supports(type: unknown): type is Class {
    if (typeof type !== 'function') return false;
    let supported = this.supported.get(type as Class);
    if (supported === undefined) this.supported.set(type as Class, supported = this.covers(type as Class, new Set()));
    return supported;
  }

  /** Looks at all nested classes first, because a request that switches to Nest's pipe midway constructs the class twice. */
  private covers(type: Class, seen: Set<Class>): boolean {
    if (seen.has(type)) return true;
    seen.add(type);
    return this.plan(type)?.children.every(child => this.covers(child, seen)) ?? false;
  }

  /** Returns a validated instance of the class. */
  run(type: Class, value: unknown) {
    // Query strings have no prototype.
    if (!isPlain(value) && !(value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === null)) bail();
    const plan = this.plan(type) ?? bail();
    const entity = this.build(plan, value as Record<string, unknown>);
    this.validate(plan, entity);
    return entity;
  }

  /** Does the work of classToPlain() for an instance that run() returned. */
  toPlain(value: unknown): unknown {
    if (isPrimitive(value)) return value;
    if (Array.isArray(value)) return mapArray(value, item => this.toPlain(item));
    if (value instanceof Date) return new Date(value.valueOf());
    if (isPlain(value)) return copy(value);
    const plan = this.plan((value as object).constructor as Class) ?? bail();
    if (Object.getPrototypeOf(value) !== plan.type.prototype) bail();
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      checkKey(key);
      const declared = plan.types.get(key);
      result[key] = declared ? this.typedToPlain(resolveType(declared, result, source, key), source[key]) : this.toPlain(source[key]);
    }
    return result;
  }

  private typedToPlain(type: PropertyType, value: unknown): unknown {
    if (Array.isArray(value)) return mapArray(value, item => this.typedToPlain(type, item));
    if (type.kind === 'scalar') return convertScalar(type.type, value);
    // A default value can have another class than the one @Type() names.
    if (value !== null && typeof value === 'object' && (type.kind !== 'class' || value.constructor !== type.type)) bail();
    return this.toPlain(value);
  }

  private plan(type: Class): Plan | undefined {
    let plan = this.plans.get(type);
    if (!plan && !this.plans.has(type)) this.plans.set(type, plan = this.compile(type));
    return plan;
  }

  private compile(type: Class): Plan | undefined {
    if (typeof type.prototype !== 'object' || nativeClass(type)) return;
    // class-transformer fills custom collections in its own way.
    if ([Array, Set, Map, Promise, Date].some(base => type.prototype instanceof base)) return;
    const types = new Map<string, DeclaredType>();
    const children: Class[] = [];
    for (let owner: unknown = type; typeof owner === 'function' && owner !== Function.prototype; owner = Object.getPrototypeOf(owner)) {
      const { _transformMetadatas, _exposeMetadatas, _excludeMetadatas, _typeMetadatas } = this.types;
      if ([_transformMetadatas, _exposeMetadatas, _excludeMetadatas].some(metadata => metadata.get(owner)?.size)) return;
      for (const [name, metadata] of _typeMetadatas.get(owner) ?? []) {
        if (name === undefined) return;
        if (types.has(name)) continue;
        const { typeFunction, reflectedType: reflected, options } = metadata;
        // A type function with parameters chooses the type for each value.
        if (!typeFunction || typeFunction.length || options?.discriminator) return;
        types.set(name, {
          typeFunction: value => metadata.typeFunction!(value), reflected, collection: ![undefined, Object, Array].includes(reflected as undefined),
        });
        let target: unknown;
        try {
          target = typeFunction();
        } catch {
          // The function may need the value or an import that is not ready.
        }
        if (target === undefined) continue;
        try {
          const found = declaredType(target, reflected);
          if (found.kind === 'class') children.push(found.type);
        } catch {
          return;
        }
      }
    }

    const found = new Map<string, Property>();
    for (const metadata of this.rules.getTargetValidationMetadatas(type, undefined, false, false)) {
      let property = found.get(metadata.propertyName);
      if (!property) found.set(metadata.propertyName, property = { conditions: [], rules: [], nested: false });
      switch (metadata.type) {
        case 'whitelistValidation': break;
        case 'nestedValidation':
          // class-validator visits the value once for each decorator.
          if (property.nested) return;
          property.nested = true;
          break;
        case 'conditionalValidation': property.conditions.push(metadata.constraints as [Condition]); break;
        case 'customValidation': {
          const constraints = this.rules.getTargetValidatorConstraints(metadata.constraintCls);
          if (constraints.some(constraint => constraint.async)) return;
          // Other constraint classes come from the container each time.
          property.rules.push({ metadata, constraints: isRuleWrapper(metadata.constraintCls) ? constraints.map(({ instance }) => ({ instance })) : constraints });
          break;
        }
        default: return;
      }
    }
    // class-validator reads the properties from an object, where numeric names come first.
    const names = Object.keys(Object.fromEntries(found));
    // class-transformer has its own rules for accessors.
    if ([...names, ...types.keys()].some(name => name in type.prototype)) return;
    if (this.options.implicitConversion) {
      for (const name of names) {
        const reflected: unknown = types.has(name) ? undefined : Reflect.getMetadata('design:type', type.prototype, name);
        if (isClass(reflected)) children.push(reflected);
      }
    }
    return {
      type, types, children, implicit: new Map(), nested: names.filter(name => found.get(name)!.nested),
      properties: new Map(names.map(name => [name, found.get(name)!])),
    };
  }

  private typeOf(plan: Plan, entity: object, value: object, key: string) {
    const declared = plan.types.get(key);
    if (declared) return resolveType(declared, entity, value, key);
    const known = plan.implicit.get(key);
    if (known || !this.options.implicitConversion) return known;
    const reflected: unknown = Reflect.getMetadata('design:type', plan.type.prototype, key);
    // Only declared properties have a type, so requests cannot grow the map.
    if (reflected === undefined) return;
    let type: PropertyType;
    if (isScalar(reflected)) type = { kind: 'scalar', type: reflected };
    else if (reflected === Object) type = { kind: 'object' };
    else if (reflected === Array) type = { kind: 'array' };
    else if (isClass(reflected)) type = { kind: 'class', type: reflected };
    else return bail();
    plan.implicit.set(key, type);
    return type;
  }

  private build(plan: Plan, value: Record<string, unknown>) {
    const entity = new plan.type() as Record<string, unknown>;
    if (Object.getPrototypeOf(entity) !== plan.type.prototype || entity.constructor !== plan.type) bail();
    for (const key of Object.keys(value)) {
      checkKey(key);
      // class-transformer skips methods and getters.
      if (key in plan.type.prototype || typeof entity[key] === 'function') bail();
      const type = this.typeOf(plan, entity, value, key);
      const item = value[key];
      // class-transformer constructs the reflected class for an array.
      if (type && Array.isArray(item) && plan.types.get(key)?.collection) bail();
      entity[key] = type ? this.convert(type, item) : copy(item);
    }
    // Nest looks for binary values before it validates.
    for (const name of plan.nested) if (isBinary(entity[name])) bail();
    return entity;
  }

  private convert(type: PropertyType, value: unknown): unknown {
    if (Array.isArray(value)) {
      if (type.kind === 'scalar' && this.options.implicitConversion) bail();
      return mapArray(value, item => this.convert(type, item));
    }
    if (type.kind === 'scalar') return convertScalar(type.type, value);
    if (isPrimitive(value)) return value;
    if (type.kind === 'object') return copy(value);
    if (type.kind !== 'class' || !isPlain(value)) return bail();
    return this.build(this.plan(type.type) ?? bail(), value);
  }

  private validate(plan: Plan, entity: Record<string, unknown>) {
    if (this.options.forbidUnknownValues && !plan.properties.size) bail();
    // Not earlier, because conditions and rules of the parent see the unknown fields of a nested object.
    if (this.options.whitelist) {
      for (const key of Object.keys(entity)) {
        if (plan.properties.has(key)) continue;
        if (this.options.forbidNonWhitelisted) bail();
        delete entity[key];
      }
    }
    for (const [name, property] of plan.properties) {
      const value = entity[name];
      if (isPromise(value)) bail();
      let applies = true;
      // Both kinds of conditions keep the `this` value that class-validator gives them.
      for (const condition of property.conditions) if (!condition[0](entity, value)) applies = false;
      if (!applies) continue;
      for (const { metadata, constraints } of property.rules) {
        if (metadata.validateIf && !metadata.validateIf(entity, value)) continue;
        const items = metadata.each ? listOf(value) : undefined;
        for (const constraint of constraints) {
          const args = { targetName: plan.type.name, property: name, object: entity, value, constraints: metadata.constraints };
          if (!items) this.check(plan, constraint, value, args);
          // Items that a rule adds are not checked.
          else for (let index = 0, { length } = items; index < length; index++) if (index in items) this.check(plan, constraint, items[index], args);
        }
      }
      if (property.nested && value !== undefined) this.validateNested(value);
    }
  }

  private validateNested(value: unknown) {
    if (Array.isArray(value)) {
      value.forEach(item => { if (item !== undefined) this.validateNested(item); });
      return;
    }
    if (value === null || typeof value !== 'object' || isPlain(value)) return bail();
    const plan = this.plan(value.constructor as Class) ?? bail();
    this.validate(plan, value as Record<string, unknown>);
  }

  private check(plan: Plan, constraint: Rule['constraints'][number], value: unknown, args: object) {
    const valid = constraint.instance.validate(value, args);
    if (isPromise(valid)) {
      // The rule must not run twice for later requests, nor the rules of classes that contain this one.
      this.plans.set(plan.type, undefined);
      this.supported.clear();
      // A thenable may have no catch().
      Promise.resolve(valid).catch(() => {});
      bail();
    }
    if (!valid) bail();
  }
}

/** Methods whose behavior the plan reproduces. A subclass that replaces one of them gets the original path. */
export const reproduced = [
  'validate', 'loadValidator', 'loadTransformer', 'stripProtoKeys', 'toEmptyIfNil', 'isPrimitive', 'closeArrayGaps', 'isBinary',
  'findNestedBinaryValues', 'toNestedBinaryError', 'hasValidationRules',
] as unknown as (keyof ValidationPipe)[];
