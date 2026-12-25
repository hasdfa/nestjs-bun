// Usage: bun summarize.ts <result directory>...
import { readFileSync, readdirSync } from 'node:fs';
import type { Load, Run } from './run.js';
import { variantNames } from './src/variants.js';
import type { Variant } from './src/variants.js';

type Meta = {
  scenario: string; smoke: boolean; commit: string; mix?: Record<string, number>; calibration: Load;
  settings: { rounds: number; warmupSeconds: number; measuredSeconds: number; connections: number };
  versions: Record<string, string>; host: { cpu: string };
};
const read = <T>(path: string) => JSON.parse(readFileSync(path, 'utf8')) as T;

const metrics = {
  'Requests/s': run => run.load!.rate,
  'p50 ms': run => run.load!.p50,
  'p95 ms': run => run.load!.p95,
  'p99 ms': run => run.load!.p99,
  'CPU ms per 1,000 requests': run => run.serverCpuSeconds! * 1e6 / run.load!.requests,
  'Peak RSS MiB': run => run.peakRssMiB!,
} satisfies Record<string, (run: Run) => number>;
const compared = ['Requests/s', 'p50 ms', 'p99 ms', 'CPU ms per 1,000 requests', 'Peak RSS MiB'] as const;

const pairs: [Variant, Variant][] = [
  ...variantNames.filter(name => name !== 'node-express').map((name): [Variant, Variant] => [name, 'node-express']),
  ...variantNames.filter(name => !name.startsWith('node-')).map((name): [Variant, Variant] => [name, 'node-fastify']),
  ['nestjs-bun', 'bun-express'],
  ['nestjs-bun-native', 'nestjs-bun'],
];

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
const show = (value: number) => value >= 100 ? Math.round(value).toLocaleString('en-US') : value.toFixed(value >= 10 ? 1 : 2);
const row = (cells: (string | number)[]) => console.log(`| ${cells.join(' | ')} |`);
function header(cells: string[]) {
  row(cells);
  row(cells.map((_, index) => index ? '---:' : '---'));
}

for (const directory of process.argv.slice(2)) {
  const { scenario, smoke, commit, mix, settings, versions, host, calibration } = read<Meta>(`${directory}/meta.json`);
  const runs = readdirSync(`${directory}/runs`).sort().map(name => read<Run>(`${directory}/runs/${name}`));
  const valid = runs.filter(run => !run.invalid);
  const of = (variant: Variant) => valid.filter(run => run.variant === variant);

  console.log(`\n## ${scenario}${smoke ? ' (smoke check, not a result)' : ''}\n`);
  if (mix) console.log(`Mix: ${Object.entries(mix).map(([kind, share]) => `${share}% ${kind}`).join(', ')}.\n`);
  console.log(`${valid.length} of ${settings.rounds * variantNames.length} runs valid. ${settings.rounds} rounds, ${settings.warmupSeconds} s warmup, `
    + `${settings.measuredSeconds} s measured, ${settings.connections} connections. ${host.cpu}, Node ${versions.node}, Bun ${versions.bun}, commit ${commit.slice(0, 7)}. `
    + `The generator reached ${show(calibration.rate)} requests/s against a static server.\n`);

  console.log('Median across rounds:\n');
  header(['Variant', ...Object.keys(metrics), 'Server CPU use', 'Errors', 'Valid runs']);
  for (const variant of variantNames) {
    const all = runs.filter(run => run.variant === variant);
    const good = of(variant);
    const errors = all.reduce((total, run) => total + (run.load?.errors ?? 0), 0);
    row([variant, ...Object.values(metrics).map(metric => good.length ? show(median(good.map(metric))) : '–'),
      good.length ? `${Math.round(median(good.map(run => run.serverCpuSeconds! / run.load!.seconds)) * 100)}%` : '–',
      errors, `${good.length}/${all.length}`]);
  }

  console.log('\nMedian of the ratios within each round, with the lowest and highest round:\n');
  header(['Compared', ...compared, 'Pairs']);
  for (const [variant, baseline] of pairs) {
    const matched = of(variant).flatMap(run => {
      const other = of(baseline).find(({ round }) => round === run.round);
      return other ? [[run, other] as const] : [];
    });
    row([`${variant} ÷ ${baseline}`, ...compared.map(name => {
      const ratios = matched.map(([run, other]) => metrics[name](run) / metrics[name](other));
      return ratios.length ? `${median(ratios).toFixed(2)} (${Math.min(...ratios).toFixed(2)}–${Math.max(...ratios).toFixed(2)})` : '–';
    }), matched.length]);
  }
  for (const run of runs) if (run.invalid) console.log(`\nInvalid: round ${run.round}, ${run.variant}: ${run.invalid}`);
}
