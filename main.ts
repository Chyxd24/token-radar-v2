// Token Radar (radar-3): a launch radar for protocols that record no token yet, priced by a model
// FITTED from the snapshot and tested held-out twice.
//
// main.ts reads the sealed snapshot at /input/snapshot.json (or --input <file|dir>), fits the value
// model in lib/model.ts on the protocols whose token already trades, applies it to the protocols that
// record no token, writes the ranked board to /output/board.json, the page's dataset to /output/data.js,
// copies dashboard/ and screenshots/ into /output, and writes /output/dossier.json with buildDossier
// from vendor/makefun-board.ts - the library the scorer runs, byte for byte, on what we hand in.
//
// Node 22.18+ runs this TypeScript as it is: no build step, no install, no network.
//
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
//   node main.ts --help   prints the flags and the fitted model's record, and exits 0.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, MODEL, MODEL_VERSION, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

function snapshotPath(): string {
  const explicit = arg('input', process.env.MAKEFUN_INPUT_DIR ?? '');
  if (explicit !== '') return explicit.endsWith('.json') ? explicit : join(explicit, 'snapshot.json');
  const mounted = '/input/snapshot.json';
  if (existsSync(mounted)) return mounted;
  for (const candidate of [join(HERE, 'input', 'snapshot.json'), join(HERE, '..', 'input', 'snapshot.json')]) {
    if (existsSync(candidate)) return candidate;
  }
  return mounted;
}

const inputFile = snapshotPath();
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|dir> or mount the sealed /input\n`);
  process.exit(2);
}
const outDir = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot, MODEL);

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  const f = radar.fit;
  const lines = [
    'token radar ' + MODEL_VERSION,
    '',
    'usage: node main.ts [--input <snapshot.json|dir>] [--output <dir>] [--help]',
    '',
    'the implied value is FITTED from the snapshot, not chosen:',
    '  target   log(mcap_usd) of the ' + f.n_calibration + ' protocols whose token already trades',
    '  features log(tvl_usd), log(age_days+1), change_7d, log(1+chains), category one-hot',
    '  solver   ridge lambda ' + f.ridge_lambda + ', normal equations + Gaussian elimination, no libraries',
    '  held out every ' + MODEL.holdout_modulus + 'th calibration row by slug, both directions',
    '',
    'held-out folds:',
    ...f.folds.map((x) => `  ${x.label}: R^2 ${x.r2.toFixed(3)}, median APE ${x.median_ape_pct.toFixed(1)}% (n=${x.n_test})`),
    '  median APE over both folds: ' + f.median_ape_pct.toFixed(1) + '%',
    '  residual sigma in log space: ' + f.sigma_log.toFixed(4) + '  -> 90% band x' + Math.exp(MODEL.band_z * f.sigma_log).toFixed(2),
    '',
    'terms:',
    ...f.terms.map((t) => `  ${t.group}: ${t.status} (${t.reason})`),
    '',
    'coefficients (standardized inputs; per_doubling is the effect of doubling the input):',
    ...f.coefficients.map((c) => `  ${c.name}: beta ${c.beta}${c.per_doubling_pct === null ? '' : `, ${c.per_doubling_pct}% per doubling`}`),
    '',
    'A protocol is pre-token when its record carries no market cap, no CoinGecko id and no symbol.',
    'Every one of the ' + radar.lane_total + ' protocols in the snapshot is in exactly one lane on the page.',
    '',
  ];
  process.stdout.write(lines.join('\n'));
  process.exit(0);
}

const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ board_version: radar.model_version, as_of: radar.as_of, rows: board })}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(radar));

function copyDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dashboardFiles = copyDir(join(HERE, 'dashboard'), join(outDir, 'dashboard'));
if (dashboardFiles.length === 0) {
  process.stderr.write('token radar: dashboard/ is empty: the page is half of what the judge reads\n');
  process.exit(1);
}
const shots = copyDir(join(HERE, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image(s): hand in 3 - the board, a detail view, a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

writeFileSync(
  join(outDir, 'dossier.json'),
  buildDossier(outDir, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS }),
);

const dollars = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`;
const f = radar.fit;
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols in the snapshot, ${snapshot.watchlist.length} on the watchlist, ${board.length} ranked, ${radar.lane_total} accounted for in ${radar.lanes.length} lanes\n` +
    `token radar: value model fitted on ${f.n_calibration} token-bearing rows; held-out R^2 ${f.folds.map((x) => x.r2.toFixed(3)).join(' / ')}, median APE ${f.median_ape_pct.toFixed(1)}%, sigma ${f.sigma_log}\n` +
    `token radar: issuance-odds model fitted on ${radar.odds.n_train} records (base rate ${(radar.odds.base_rate * 100).toFixed(1)}%); held-out AUC ${radar.odds.auc_folds.map((x) => x.auc.toFixed(3)).join(' / ')}\n` +
    `token radar: conformal ${Math.round(f.conformal.level * 100)}% band q=${f.conformal.pooled_q.toFixed(3)} in log space, empirical coverage ${f.conformal.coverage_pct.toFixed(1)}% on ${f.conformal.n_oof} out-of-fold residuals, ${f.conformal.by_category.filter((c) => c.n >= f.conformal.min_category_n).length} categories calibrated on their own residuals\n` +
    `token radar: implied value ${dollars(board[0]!.implied_value_usd)} at rank 1, ${dollars(board[board.length - 1]!.implied_value_usd)} at rank ${board.length}, median ${dollars(radar.totals.median_implied_usd)}\n` +
    `token radar: wrote board.json, data.js, dashboard/ (${dashboardFiles.length} files), screenshots/ (${shots.length} images) and dossier.json to ${outDir}\n`,
);
