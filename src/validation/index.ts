import { Injectable, Logger, Optional, ValidationPipe } from '@nestjs/common';
import type { ArgumentMetadata, ValidationPipeOptions } from '@nestjs/common';
import { Plans, reproduced } from './plan.js';
import type { RuleStorage, TypeStorage } from './plan.js';

type Transformer = { Type(type: () => unknown): PropertyDecorator };

const validatorOptions = new Set([
  'whitelist', 'forbidNonWhitelisted', 'forbidUnknownValues', 'stopAtFirstError', 'dismissDefaultMessages',
  'enableDebugMessages', 'validationError',
]);

/** Finds the metadata storage behind the class-transformer that Nest loaded. A second copy would hide decorators. */
async function typeStorage({ Type }: Transformer): Promise<TypeStorage | undefined> {
  class Probe {}
  Type(() => Probe)(Probe.prototype, 'probe');
  const modules: { defaultMetadataStorage?: TypeStorage }[] = await Promise.all([
    // @ts-expect-error class-transformer does not type this file.
    import('class-transformer/cjs/storage.js').catch(() => ({})),
    // Bundlers prefer this build.
    // @ts-expect-error class-transformer does not type this file.
    import('class-transformer/esm5/storage.js').catch(() => ({})),
  ]);
  return modules.map(module => module.defaultMetadataStorage).find(storage => storage?._typeMetadatas?.get(Probe)
    && storage._transformMetadatas && storage._exposeMetadatas && storage._excludeMetadatas);
}

/**
 * A ValidationPipe that reads the rules of each class once instead of on every request.
 * Invalid values and features outside the fast path go through Nest's own pipe, so errors stay the same.
 */
@Injectable()
export class BunValidationPipe extends ValidationPipe {
  private plans?: Plans | false;
  private loading?: Promise<Plans | false>;

  constructor(@Optional() options?: ValidationPipeOptions) {
    super(options);
    const { validatorPackage, transformerPackage } = options ?? {};
    const { enableImplicitConversion: _, ...transformOptions } = this.transformOptions ?? {};
    const supported = !validatorPackage && !transformerPackage
      && !Object.values(transformOptions).some(value => value !== undefined)
      && Object.entries(this.validatorOptions).every(([name, value]) => value === undefined || validatorOptions.has(name))
      && reproduced.every(name => this[name] === ValidationPipe.prototype[name]);
    if (!supported) this.plans = false;
  }

  override async transform(value: unknown, metadata: ArgumentMetadata) {
    const plans = this.plans ?? await (this.loading ??= this.load());
    if (plans) {
      const metatype: unknown = this.expectedType ?? metadata.metatype;
      if (metatype && this.toValidate({ ...metadata, metatype: metatype as ArgumentMetadata['metatype'] }) && plans.supports(metatype)) {
        try {
          const entity = plans.run(metatype, value);
          if (this.isTransformEnabled) return entity;
          // Nest returns the original value when no option can change it.
          return Object.keys(this.validatorOptions).length > 1 ? plans.toPlain(entity) : value;
        } catch {
          // Nest's pipe reports the errors.
        }
      }
    }
    return super.transform(value, metadata);
  }

  private async load() {
    const { getMetadataStorage } = await this.loadValidator() as unknown as { getMetadataStorage(): RuleStorage };
    const types = await typeStorage(await this.loadTransformer() as unknown as Transformer);
    const { whitelist, forbidNonWhitelisted, forbidUnknownValues } = this.validatorOptions;
    if (!types) new Logger(BunValidationPipe.name).warn('Unknown class-transformer build. Validation works at its usual speed.');
    return this.plans = types ? new Plans(getMetadataStorage(), types, {
      whitelist: !!whitelist, forbidNonWhitelisted: !!forbidNonWhitelisted, forbidUnknownValues: forbidUnknownValues !== false,
      implicitConversion: !!this.transformOptions?.enableImplicitConversion,
    }) : false;
  }
}
