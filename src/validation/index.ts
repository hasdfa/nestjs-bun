import { Injectable, Logger, Optional, ValidationPipe } from '@nestjs/common';
import type { ArgumentMetadata, ValidationPipeOptions } from '@nestjs/common';
import { Plans, reproduced, unsupported } from './plan.js';
import type { RuleStorage, TypeStorage } from './plan.js';

type Transformer = {
  Type(type: () => unknown): PropertyDecorator;
  classToPlain(value: object, options?: object): unknown;
};
type Libraries = { rules: RuleStorage; types: TypeStorage; transformer: Transformer };

const supportedOptions = new Set([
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
  const found = modules.map(module => module.defaultMetadataStorage).find(storage => storage?._typeMetadatas?.get(Probe)
    && storage._transformMetadatas && storage._exposeMetadatas && storage._excludeMetadatas);
  found?._typeMetadatas.delete(Probe);
  return found;
}

// Request-scoped pipes would otherwise read the rules again on every request.
const shared: Plans[] = [];
let libraries: Promise<Libraries | undefined> | undefined;

/**
 * A ValidationPipe that reads the rules of each class once instead of on every request.
 * Invalid values and features outside the fast path go through Nest's own pipe, so errors stay the same.
 */
@Injectable()
export class BunValidationPipe extends ValidationPipe {
  private libraries?: Libraries | false;

  constructor(@Optional() options?: ValidationPipeOptions) {
    super(options);
    if (options?.validatorPackage != null || options?.transformerPackage != null) this.libraries = false;
  }

  override async transform(value: unknown, metadata: ArgumentMetadata) {
    const libraries = this.libraries ??= await this.load();
    const plans = libraries && this.plansFor(libraries);
    if (plans) {
      const metatype: unknown = this.expectedType ?? metadata.metatype;
      if (metatype && this.toValidate({ ...metadata, metatype: metatype as ArgumentMetadata['metatype'] }) && plans.supports(metatype)) {
        let entity: object | undefined;
        try {
          entity = plans.run(metatype, value);
          if (this.isTransformEnabled) return entity;
          // Nest returns the original value when no option can change it.
          return Object.keys(this.validatorOptions).length > 1 ? plans.toPlain(entity) : value;
        } catch (error) {
          // An error of a condition, rule or constructor must not disappear in a second attempt.
          if (error !== unsupported) throw error;
          if (entity) return libraries.transformer.classToPlain(entity, this.transformOptions);
          // Nest's pipe reports the errors.
        }
      }
    }
    return super.transform(value, metadata);
  }

  /** Subclasses and shared option objects can change the options at any time. */
  private plansFor(libraries: Libraries) {
    const { validatorOptions, transformOptions } = this;
    for (const name in validatorOptions) {
      if (!supportedOptions.has(name) && validatorOptions[name as keyof typeof validatorOptions] !== undefined) return;
    }
    for (const name in transformOptions) if (name !== 'enableImplicitConversion') return;
    const { whitelist, forbidNonWhitelisted, forbidUnknownValues } = validatorOptions;
    const implicitConversion = !!transformOptions?.enableImplicitConversion;
    const key = (whitelist ? 1 : 0) + (forbidNonWhitelisted ? 2 : 0) + (forbidUnknownValues !== false ? 4 : 0) + (implicitConversion ? 8 : 0);
    return shared[key] ??= new Plans(libraries.rules, libraries.types, {
      whitelist: !!whitelist, forbidNonWhitelisted: !!forbidNonWhitelisted, forbidUnknownValues: forbidUnknownValues !== false, implicitConversion,
    });
  }

  private async load() {
    // Checked here and not in the constructor, because class fields of a subclass are set after it.
    if (!reproduced.every(name => this[name] === ValidationPipe.prototype[name])) return false;
    libraries ??= this.find().catch(error => {
      new Logger(BunValidationPipe.name).warn(error);
      return undefined;
    });
    return await libraries ?? false;
  }

  private async find(): Promise<Libraries | undefined> {
    const { getMetadataStorage } = await this.loadValidator() as unknown as { getMetadataStorage(): RuleStorage };
    const transformer = await this.loadTransformer() as unknown as Transformer;
    const types = await typeStorage(transformer);
    if (types) return { rules: getMetadataStorage(), types, transformer };
    new Logger(BunValidationPipe.name).warn('Unknown class-transformer build. Validation works at its usual speed.');
  }
}
