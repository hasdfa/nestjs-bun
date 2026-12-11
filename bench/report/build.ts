import { mkdir, readdir } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Scenario } from '../scenarios.js';
import type { Metrics, Run, Target, Validation } from '../run.js';

type Key = { scenario: Scenario; target: Target };
type Results = {
  complete: boolean;
  quick: boolean;
  stamp: string;
  rounds: number;
  warmupSeconds: number;
  measuredSeconds: number;
  connections: number;
  releaseSha: string;
  experimentSha: string;
  serverCores: number[];
  generatorCores: number[];
  versions: { bun: string; node: string; oha: string; toolSha256: string };
  host: { cpu: string; memory: number; kernel: string };
  settings: { requestTimeoutSeconds: number; defaultNestBodyParser: boolean };
  calibration: { utilization: number; peak: number; headroom: boolean };
  validations: Validation[];
  runs: Run[];
};

const root = fileURLToPath(new URL('../../', import.meta.url));
const resultsDir = resolve(root, 'bench/results');
const input = process.argv[2] ?? (await readdir(resultsDir)).filter(file => !file.startsWith('quick-') && file.endsWith('.json')).sort().at(-1);
if (!input) throw new Error('No full benchmark result found');
const path = process.argv[2] ? resolve(input) : resolve(resultsDir, input);
const data: Results = await Bun.file(path).json();
if (!data.complete || data.quick || data.rounds !== 7 || !data.calibration.headroom || !data.settings?.defaultNestBodyParser) {
  throw new Error('The report requires a completed seven-round run using Nest defaults with successful calibration');
}
const resultName = basename(path);
const eligible = data.validations.filter(entry => entry.eligible);
if (data.runs.length !== eligible.length * data.rounds) throw new Error('Result count does not match the fixed round count');

const order: Scenario[] = ['text', 'json', 'params', 'post', 'validated', 'chain', 'sql', 'redis', 'ws'];
const httpScenarios = order.slice(0, 6);
const scenarioNames: Record<Scenario, string> = {
  text: 'Text', json: 'JSON', params: 'Params + query', post: 'POST JSON', validated: 'POST + ValidationPipe',
  chain: 'Middleware + guard + interceptor', sql: 'Postgres query', redis: 'Redis GET', ws: 'WebSocket fan-out',
};
const integers = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fixed = (value: number, precision = 2) => value.toFixed(precision);
const pct = (value: number) => oneDecimal.format(value * 100) + '%';
const unit = (scenario: Scenario) => scenario === 'ws' ? 'deliveries/s' : 'req/s';

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[index] : (sorted[index - 1] + sorted[index]) / 2;
}

function label(target: Target) {
  const runtime = target.runtime === 'Bun' ? `Bun ${data.versions.bun}` : `Node ${data.versions.node.replace(/^v/, '')}`;
  return [runtime, target.package ?? target.adapter, target.driver].filter(Boolean).join(' · ');
}

function key({ scenario, target }: Key) {
  return [scenario, target.runtime, target.adapter, target.driver ?? ''].join('/');
}

const byKey = new Map<string, Run[]>();
for (const run of data.runs) {
  const id = key(run);
  const runs = byKey.get(id) ?? [];
  if (runs.some(other => other.round === run.round)) throw new Error(`Duplicated round ${run.round} for ${id}`);
  runs.push(run);
  byKey.set(id, runs);
}

function validRuns(entry: Key) {
  return (byKey.get(key(entry)) ?? []).filter((run): run is Run & { metrics: Metrics } => !run.invalid && !!run.metrics);
}

function summary(entry: Key) {
  const runs = validRuns(entry);
  const rates = runs.map(run => run.metrics.rate);
  if (runs.length < 5) return { count: runs.length };
  const total = (metric: keyof Metrics) => median(runs.map(run => run.metrics[metric]));
  return {
    count: runs.length, rate: total('rate'), minimum: Math.min(...rates), maximum: Math.max(...rates),
    p50: total('p50'), p99: total('p99'), startupMs: total('startupMs'),
    idleRss: total('idleRssKiB') / 1024, afterRss: total('afterRssKiB') / 1024,
  };
}

function paired(scenario: Scenario, target: Target, reference: Target) {
  const left = validRuns({ scenario, target });
  const right = validRuns({ scenario, target: reference });
  const ratios = Array.from({ length: data.rounds }, (_, index) => {
    const round = index + 1;
    const a = left.find(run => run.round === round);
    const b = right.find(run => run.round === round);
    return a && b ? a.metrics.rate / b.metrics.rate : undefined;
  });
  const valid = ratios.filter((ratio): ratio is number => ratio !== undefined);
  return { ratios, valid: valid.length, median: valid.length >= 5 ? median(valid) : undefined };
}

const bun: Target = { runtime: 'Bun', adapter: 'nestjs-bun' };
const native: Target = { runtime: 'Bun', adapter: 'native-routes' };
const withoutParser: Target = { runtime: 'Bun', adapter: 'nestjs-bun/no-parser' };
const nodeFastify: Target = { runtime: 'Node', adapter: 'Fastify' };
const bunFastify: Target = { runtime: 'Bun', adapter: 'Fastify' };
const nativeScenarios = ['text', 'json', 'params'] as const;
const nativePairs = nativeScenarios.map(scenario => ({ scenario, ...paired(scenario, native, withoutParser) }));
const enoughNative = nativePairs.every(item => item.median !== undefined);
const promotion = !enoughNative ? 'Insufficient paired data for the native-route experiment.'
  : nativePairs.every(item => item.median! >= 1.1)
    ? 'All three native-route scenarios reached the 10% paired gain required for the v0.2 roadmap.'
    : `The native-route experiment reached a 10% paired gain in ${nativePairs.filter(item => item.median! >= 1.1).length} of three scenarios. The v0.2 roadmap threshold requires all three.`;

function ratioText(value: number | undefined) {
  if (value === undefined) return 'Insufficient data';
  return `${fixed(value, 3)}× (${value >= 1 ? '+' : ''}${pct(value - 1)})`;
}

function maximumHttpLatency(runtime: Target['runtime'], adapter?: string) {
  let max = 0;
  for (const run of data.runs) {
    if (run.scenario === 'ws' || run.target.runtime !== runtime || (adapter && run.target.adapter !== adapter)) continue;
    const sample = run.measure as { result?: { metrics?: { latency_ms?: { max?: number } } } } | undefined;
    max = Math.max(max, sample?.result?.metrics?.latency_ms?.max ?? 0);
  }
  return max > 0 ? `${fixed(max / 1000, 3)} s` : 'unavailable';
}

const earlierTimeouts = '2026-12-10T15-23-29.165Z.json';
const deadlineNote = 'The per-request deadline rose from 2 s to 5 s after Node targets showed first-byte delays above 2 s. Instrumented handlers stayed under 21 ms. The cause of the first-byte delays remains unconfirmed.';
const latencyNote = `The highest observed HTTP latency in the measured phases was ${maximumHttpLatency('Node', 'Express')} for Express on Node, ${maximumHttpLatency('Node', 'Fastify')} for Fastify on Node, ${maximumHttpLatency('Node', 'platform-node')} for platform-node, ${maximumHttpLatency('Node', 'raw')} for raw node:http, and ${maximumHttpLatency('Bun')} across Bun targets.`;

const methods = [
  `Measured over loopback on a single shared VPS (${data.host.cpu}, Linux ${data.host.kernel}). The server used ${data.serverCores.length} CPUs and the generator used ${data.generatorCores.length} separate CPUs. These CPUs were available to other processes.`,
  `Each of the ${data.rounds} rounds independently shuffled all eligible workloads. Each run used ${data.warmupSeconds} seconds of warmup and ${data.measuredSeconds} seconds of measurement. HTTP used ${data.connections} keep-alive connections, ${data.versions.oha}, ${data.generatorCores.length} generator workers, and a ${data.settings.requestTimeoutSeconds}-second per-request deadline. Oha counts each status and waits for pending requests at the end of the run.`,
  deadlineNote, latencyNote,
  `Against raw Bun.serve, the generator used ${pct(data.calibration.utilization)} of its allotted CPUs overall and peaked at ${pct(data.calibration.peak)} across the one-second samples. The test required a peak below 70%.`,
  'Preflight verifies the status, media type, exact response body, and the middleware header when applicable. Non-expected statuses, errors, or timeouts invalidate the run. Raw results retain invalid runs and per-run load average, CPU utilization, and steal. Shared-host contention is reported for context and does not invalidate a run.',
  'Each table uses the median and range from valid rounds. A result needs at least five valid rounds. Ratios use the median of within-round throughput ratios and require five valid pairs. Latencies are measured at achieved throughput.',
  'HTTP uses one TypeScript-compiled Nest fixture in Node and Bun. All headline Nest targets use the default body parser. The chain scenario adds middleware, a guard, and an interceptor. The explicitly labeled no-parser control and native-route experiment both disable the parser so the same routes can be promoted. Raw targets provide comparable responses and share the DTO validation pipeline for the validated POST.',
  'Postgres clients use the same parameterized query and pool size of 10. Bun SQL and postgres.js disable prepared statements, and pg uses an unnamed statement. Redis clients disable auto-pipelining and return the same GET value.',
  'WebSocket fan-out uses 1,000 connected subscribers, a 256-byte sequence-numbered payload, and compression disabled. The generator waits for subscription acknowledgments, then uses stop-and-wait publication, confirming delivery to every receiver before sending the next message. Latency spans a publication to its final delivery. Socket.IO rooms use their own wire protocol.',
  'Startup is the time from process launch to the first successful GET /text. RSS is sampled after that request and after load.',
];

// The measured revisions are published as tags; the SHAs in the results file predate the public history.
const benchTag = `bench-${resultName.slice(0, 10)}`;
const buildSteps = [
  `git checkout ${benchTag}-release`,
  'mkdir -p .tmp',
  `git worktree add --detach .tmp/native-routes ${benchTag}-native-routes`,
  '"$BUN" install --frozen-lockfile',
  'for vendor in tsgonest nathapp zaki; do "$BUN" install --frozen-lockfile --omit peer --cwd "bench/prior-art/$vendor"; done',
  '(cd .tmp/native-routes && "$BUN" install --frozen-lockfile && "$BUN" run build)',
  'mkdir -p bench/.artifacts/native',
  'cp -a .tmp/native-routes/dist/. bench/.artifacts/native/',
  'git -C .tmp/native-routes rev-parse HEAD > bench/.artifacts/native-sha',
  '"$BUN" run build',
  '"$BUN" bench/listener-parity.ts',
  './scripts/services.sh up',
  "trap './scripts/services.sh down' EXIT",
  'set -a',
  'source "${PLATFORM_BUN_STATE_DIR:-.tmp}/.service-env"',
  'set +a',
  '"$BUN" bench/run.ts --quick',
  '"$BUN" bench/run.ts',
  '"$BUN" bench/report/build.ts',
];

function escapeHtml(text: string | number) {
  return String(text).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function text(value: unknown) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function mdTable(headers: string[], rows: (string | number)[][]) {
  return ['| ' + headers.join(' | ') + ' |', '| ' + headers.map(() => '---').join(' | ') + ' |',
    ...rows.map(row => '| ' + row.map(text).join(' | ') + ' |')].join('\n');
}

function htmlTable(headers: string[], rows: (string | number)[][]) {
  return `<div class="table-wrap"><table><thead><tr>${headers.map(value => `<th scope="col">${escapeHtml(value)}</th>`).join('')}</tr></thead><tbody>${
    rows.map(row => `<tr>${row.map((cell, index) => index ? `<td>${escapeHtml(cell)}</td>` : `<th scope="row">${escapeHtml(cell)}</th>`).join('')}</tr>`).join('')
  }</tbody></table></div>`;
}

function resultRows(entries: Validation[]) {
  return entries.map(item => {
    const { target } = item;
    const values = summary(item);
    if (values.rate === undefined) return [label(target), `${values.count}/${data.rounds}`, 'Insufficient data', '—', '—', '—', '—'];
    const span = [values.minimum, values.maximum].map(value => integers.format(value!)).join('–');
    return [label(target), `${values.count}/${data.rounds}`, `${integers.format(values.rate)} (${span})`,
      fixed(values.p50!), fixed(values.p99!), oneDecimal.format(values.startupMs!),
      `${oneDecimal.format(values.idleRss!)} / ${oneDecimal.format(values.afterRss!)}`];
  });
}

const workloadGroups = order.flatMap(scenario => {
  const entries = eligible.filter(item => item.scenario === scenario && item.target.adapter !== 'Socket.IO');
  const headers = ['Target', 'Runs', `Median ${unit(scenario)} (min–max)`, 'p50 ms', 'p99 ms', 'Startup ms', 'RSS MiB idle / load'];
  return entries.length ? [{ heading: scenarioNames[scenario], headers, rows: resultRows(entries), slug: scenario }] : [];
});
const socketIO = eligible.filter(item => item.target.adapter === 'Socket.IO');
if (socketIO.length) workloadGroups.push({
  heading: 'Socket.IO rooms', headers: workloadGroups.find(group => group.slug === 'ws')!.headers,
  rows: resultRows(socketIO), slug: 'ws',
});

const referenceHeaders = ['Workload', 'Comparison', 'Valid pairs', 'Paired median', 'Round range', 'Outcome'];
// A lead or a deficit is claimed only when every paired round agrees; otherwise the pair is on par.
function comparisonRow(scenario: Scenario, comparison: string, result: ReturnType<typeof paired>) {
  const ratios = result.ratios.filter(ratio => ratio !== undefined);
  const low = Math.min(...ratios);
  const high = Math.max(...ratios);
  const outcome = result.median === undefined ? 'insufficient data' : high < 1 ? 'trailed' : low > 1 ? 'led' : 'on par';
  const range = ratios.length ? `${fixed(low, 3)}–${fixed(high, 3)}×` : '—';
  return { outcome, range, row: [scenarioNames[scenario], comparison, `${result.valid}/${data.rounds}`, ratioText(result.median), range, outcome] };
}
const references = httpScenarios.flatMap(scenario => [
  { comparison: `nestjs-bun on Bun ${data.versions.bun} vs Fastify on Node ${data.versions.node.replace(/^v/, '')}`,
    ...paired(scenario, bun, nodeFastify) },
  { comparison: `nestjs-bun vs Fastify on Bun ${data.versions.bun}`, ...paired(scenario, bun, bunFastify) },
].map(item => comparisonRow(scenario, item.comparison, item).row));
const priorArtOutcomes = new Map<string, Record<string, string[]>>();
function addComparison(scenario: Scenario, target: Target, reference: Target) {
  if (!eligible.some(entry => key(entry) === key({ target, scenario }))) return;
  const result = paired(scenario, target, reference);
  const { outcome, range, row } = comparisonRow(scenario, `${label(target)} vs ${label(reference)}`, result);
  references.push(row);
  if (reference.package && result.median !== undefined) {
    const outcomes = priorArtOutcomes.get(reference.package) ?? {};
    (outcomes[outcome] ??= []).push(`${scenarioNames[scenario]} ${ratioText(result.median)} (${range})`);
    priorArtOutcomes.set(reference.package, outcomes);
  }
}
for (const scenario of httpScenarios) {
  for (const { target } of data.validations.filter(entry => entry.scenario === scenario)) {
    if (target.runtime === 'Bun' && (target.adapter === 'raw' || target.package)) addComparison(scenario, bun, target);
  }
}
for (const driver of ['pg', 'postgres']) addComparison('sql', { ...bun, driver: 'bun-sql' }, { ...bun, driver });
addComparison('sql', { ...nodeFastify, driver: 'pg' }, { ...nodeFastify, driver: 'postgres' });
addComparison('redis', { ...bun, driver: 'bun-redis' }, { ...bun, driver: 'ioredis' });
for (const runtime of ['Node', 'Bun'] as const) {
  addComparison('ws', { ...bun, driver: 'native topics' }, { runtime, adapter: 'platform-ws', driver: 'loop' });
}
for (const { target } of data.validations.filter(entry => entry.scenario === 'ws' && entry.target.package)) {
  addComparison('ws', { ...bun, driver: 'native topics' }, target);
}
const priorArtNotes = [...priorArtOutcomes].map(([vendor, outcomes]) => `Against ${vendor}, nestjs-bun ` +
  ['trailed', 'led', 'on par'].filter(outcome => outcomes[outcome])
    .map(outcome => `${outcome === 'on par' ? 'was on par' : outcome} on ${outcomes[outcome]!.join(', ')}`).join('; ') + '.');

const nativeHeaders = ['Workload', 'Valid pairs', 'Paired median', ...Array.from({ length: data.rounds }, (_, index) => `R${index + 1}`)];
const nativeRows = nativePairs.map(item => [
  scenarioNames[item.scenario], `${item.valid}/${data.rounds}`, ratioText(item.median),
  ...item.ratios.map(value => value === undefined ? '—' : `${fixed(value, 3)}×`),
]);

const failed = data.validations.filter(row => !row.eligible);
const failedRows = failed.map(row => [scenarioNames[row.scenario], label(row.target), row.reason ?? 'Failed']);
const invalidRows = data.runs.filter(run => run.invalid).map(run => [run.round, scenarioNames[run.scenario], label(run.target), run.invalid!]);
const load = data.runs.flatMap(run => run.context.map(sample => sample.load[0]));
const steals = data.runs.flatMap(run => run.context.flatMap(sample => Object.values(sample.cores).map(core => core.steal)));
const maximum = (values: number[]) => values.reduce((largest, value) => Math.max(largest, value), 0);
const hostContext = `The sampled one-minute load average had a median of ${fixed(median(load))} and a maximum of ${fixed(maximum(load))}. The highest sampled steal on a measured CPU was ${pct(maximum(steals))}.`;
const outcome = `${data.runs.length - invalidRows.length} of ${data.runs.length} timed runs were valid. ${failedRows.length} workload preflights were ineligible.`;
const nativeNote = 'The experiment and the shipped router both ran with body parsing disabled for this comparison.';
const reproduce = `Set BUN to the absolute path of Bun ${data.versions.bun}. On Linux with at least six available CPUs, install Node ${data.versions.node.replace(/^v/, '')}, Docker, OpenSSL, util-linux, and ${data.versions.oha}. Put oha on PATH or set OHA to its executable. Oha SHA-256 was ${data.versions.toolSha256}. Service state defaults to .tmp and can be overridden with PLATFORM_BUN_STATE_DIR. The native build defaults to bench/.artifacts/native with its SHA in the sibling native-sha file. You can override the native build path with PLATFORM_BUN_NATIVE_DIST.`;

const markdown = [
  '# nestjs-bun benchmark',
  outcome,
  promotion,
  `Source [${resultName}](bench/results/${resultName}) · [HTML report](report/index.html)`,
  '## Method',
  ...methods, hostContext,
  `The 39 invalid runs from the 2-second-deadline benchmark remain in [${earlierTimeouts}](bench/results/${earlierTimeouts}).`,
  `The measured trees are tagged \`${benchTag}-release\` and \`${benchTag}-native-routes\`; the commit SHAs inside the results file predate the public history.`,
  '## Paired comparisons',
  'Ratios below 1.000× indicate lower throughput for the first target. A comparison counts as led or trailed only when every paired round agrees; otherwise it is on par.',
  ...priorArtNotes,
  mdTable(referenceHeaders, references),
  '## Native routes on Bun',
  nativeNote,
  mdTable(nativeHeaders, nativeRows),
  ...workloadGroups.flatMap(group => [`## ${group.heading}`, mdTable(group.headers, group.rows)]),
  '## Failed preflight',
  failedRows.length ? mdTable(['Workload', 'Target', 'Reason'], failedRows) : 'All preflight checks passed.',
  '## Invalid timed runs',
  invalidRows.length ? mdTable(['Round', 'Workload', 'Target', 'Reason'], invalidRows) : 'Every timed round passed response-status validation.',
  '## Reproduce',
  reproduce,
  '\x60\x60\x60sh\n' + buildSteps.join('\n') + '\n\x60\x60\x60',
].join('\n\n') + '\n';

function chart(scenario: Scenario) {
  const entries = data.validations.filter(item => item.scenario === scenario && item.target.adapter !== 'Socket.IO');
  const rows = entries.map(item => ({ target: item.target, rate: summary(item).rate, eligible: item.eligible }));
  if (!rows.length) return '';
  const max = Math.max(1, ...rows.map(item => item.rate ?? 0));
  return `<section class="plot"><h3>${scenarioNames[scenario]} <small>${unit(scenario)}</small></h3>${
    rows.map(({ target, rate, eligible }) => {
      const name = escapeHtml(label(target));
      const bar = rate === undefined ? '<span></span>' : `<meter min="0" max="${max}" value="${rate}" aria-label="${name}"></meter>`;
      const value = rate === undefined ? (eligible ? 'Insufficient data' : 'Failed preflight') : integers.format(rate);
      return `<div class="bar-row"><span>${name}</span>${bar}<strong>${value}</strong></div>`;
    }).join('')
  }</section>`;
}

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>nestjs-bun benchmark</title>
<style>
:root{font-family:"Instrument Sans",system-ui,sans-serif;color:#142938;background:#f3f5f4;line-height:1.55}
body{margin:0}main{max-width:76rem;margin:auto;padding:clamp(1rem,3vw,3rem)}
header{background:#12322c;color:#f5fbf4;border-radius:1rem;padding:clamp(1.3rem,4vw,3.8rem)}
h1,h2,h3{line-height:1.15;letter-spacing:-.03em}h1{font-size:clamp(2.2rem,7vw,5.25rem);margin:.1em 0}
h2{font-size:clamp(1.5rem,4vw,2.4rem);margin-top:2rem}h3{margin:0 0 .85rem}
p{max-width:76ch}a{color:inherit;text-underline-offset:.2em}small{font-size:.67em;font-weight:400}
.plots{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,30rem),1fr));gap:1rem}
.plot,.table-wrap{background:white;border:1px solid #d6e0db;border-radius:.75rem}
.plot{padding:1rem}.bar-row{display:grid;grid-template-columns:minmax(8rem,1.3fr) minmax(3rem,1fr) 5rem;gap:.55rem;align-items:center;margin:.44rem 0;font-size:.81rem}
.bar-row span{overflow-wrap:anywhere}
meter{width:100%;height:.85rem;accent-color:#28755c}meter::-webkit-meter-optimum-value{background:#28755c}
strong,td{font-variant-numeric:tabular-nums}.bar-row strong{text-align:right}
.table-wrap{overflow:auto}table{border-collapse:collapse;width:100%;font-size:.88rem;text-align:left}
th,td{padding:.55rem .8rem;vertical-align:top;border-bottom:1px solid #e6ece9}thead{background:#e8f2ed}
tbody tr:last-child>*{border-bottom:0}tbody th{font-weight:550}
pre{font: .85rem "IBM Plex Mono",monospace;overflow:auto;background:#182a36;color:#edf5f2;padding:1rem;border-radius:.6rem}
</style>
</head><body><main>
<header><h1>nestjs-bun benchmark</h1><p>${escapeHtml(outcome)} ${escapeHtml(promotion)}</p><p>Source <a href="../bench/results/${encodeURIComponent(resultName)}">${escapeHtml(resultName)}</a></p></header>
<h2>Measured throughput</h2><div class="plots">${[...httpScenarios, 'ws' as const].map(chart).join('')}</div>
<h2>Paired comparisons</h2><p>Ratios below 1.000× indicate lower throughput for the first target. A comparison counts as led or trailed only when every paired round agrees; otherwise it is on par.</p>${priorArtNotes.map(note => `<p>${escapeHtml(note)}</p>`).join('')}${htmlTable(referenceHeaders, references)}
<h2>Native routes on Bun</h2><p>${escapeHtml(nativeNote)}</p>${htmlTable(nativeHeaders, nativeRows)}
${workloadGroups.map(group => `<h2>${escapeHtml(group.heading)}</h2>${htmlTable(group.headers, group.rows)}`).join('')}
<h2>Method</h2>${[...methods, hostContext].map(paragraph => `<p>${escapeHtml(paragraph)}</p>`).join('')}
<p>The 39 invalid runs from the 2-second-deadline benchmark remain in <a href="../bench/results/${earlierTimeouts}">${earlierTimeouts}</a>.</p>
<h2>Failed preflight</h2>${failedRows.length ? htmlTable(['Workload', 'Target', 'Reason'], failedRows) : '<p>All preflight checks passed.</p>'}
<h2>Invalid timed runs</h2>${invalidRows.length ? htmlTable(['Round', 'Workload', 'Target', 'Reason'], invalidRows) : '<p>Every timed round passed response-status validation.</p>'}
<h2>Reproduce</h2><p>${escapeHtml(reproduce)}</p><pre><code>${escapeHtml(buildSteps.join('\n'))}</code></pre>
</main></body></html>\n`;

await mkdir(resolve(root, 'report'), { recursive: true });
await Promise.all([
  Bun.write(resolve(root, 'report/index.html'), html),
  Bun.write(resolve(root, 'BENCHMARKS.md'), markdown),
]);
console.log(`Built report/index.html and BENCHMARKS.md from ${resultName}`);
