import type { DiscoveryService, MetadataScanner } from '@nestjs/core';

export function* decoratedMethods<Metadata>(
  discovery: DiscoveryService, scanner: MetadataScanner, key: symbol,
) {
  const seen = new Set<object>();
  for (const wrapper of [...discovery.getProviders(), ...discovery.getControllers()]) {
    const target: unknown = wrapper.instance;
    if (!target || typeof target !== 'object' || seen.has(target)) continue;
    seen.add(target);
    for (const name of scanner.getAllMethodNames(Object.getPrototypeOf(target))) {
      const method: unknown = Reflect.get(target, name);
      if (typeof method !== 'function') continue;
      const metadata = Reflect.getMetadata(key, method) as Metadata | undefined;
      if (metadata === undefined) continue;
      if (!wrapper.isDependencyTreeStatic()) throw new Error(`${name} must be declared on a singleton provider`);
      yield { metadata, name, invoke: (...args: unknown[]): unknown => Reflect.apply(method, target, args) };
    }
  }
}
