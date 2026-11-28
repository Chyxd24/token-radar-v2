// Token Radar (radar-2): a launch radar for protocols that record no token yet.
//
// main.ts reads the sealed snapshot at /input/snapshot.json (or --input <file|dir>), scores every
// pre-token protocol with impliedValue() from lib/model.ts, writes the ranked board to
// /output/board.json, writes the page's dataset to /output/data.js, copies dashboard/ and
// screenshots/ into /output, and writes /output/dossier.json with buildDossier from
// vendor/makefun-board.ts - the library the scorer runs, byte for byte, on what we hand in.
//
// Node 22.18+ runs this TypeScript as it is: no build step, no install, no network.
//
// Outside the grader's container:
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
//
//   node main.ts --help   prints the flags and the model's formula, and exits 0.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, MODEL, MODEL_VERSION, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The dossier's caps: the text cap shapes the bytes, the rest only refuse a bad hand-in. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of argv, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

/** The formula, as the page states it and the code computes it. */
function helpText(): string {
  return [
    'token radar ' + MODEL_VERSION,
    '',
    'usage: node main.ts [--input <snapshot.json|dir>] [--output <dir>] [--help]',
    '',
    'implied_value_usd = tvl_usd x base x category x life x momentum',
    '  base     = ' + MODEL.base_multiple + '  (token value per dollar of locked TVL)',
    '  category = 0.70 .. 1.30  (how much fee a category\'s TVL throws off)',
    '  life     = ' + MODEL.life_floor + ' + ' + MODEL.life_range + ' x min(age_days, ' + MODEL.life_days + ') / ' + MODEL.life_days,
    '  momentum = 1 + ' + MODEL.growth_weight + ' x clamp(change_7d, ' + MODEL.growth_floor + ', ' + MODEL.growth_cap + ') / 100',
    '',
    'A protocol is pre-token when its record carries no market cap, no CoinGecko id and no symbol.',
    'Protocols whose token trades are listed on the page\'s live tab at the market\'s own market cap.',
    '',
  ].join('\n');
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(helpText());
  process.exit(0);
}

/**
 * The snapshot to score: --input, else /input, else this repository's own copy beside the kit. The
 * last fallbacks are what makes `node main.ts` work on a laptop with no /input mounted.
 */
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
const { board, radar } = buildRadar(snapshot);

const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ board_version: radar.model_version, as_of: radar.as_of, rows: board })}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(radar));

/** Copy a directory's regular files into `to`, skipping dot-names. Returns the names copied. */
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

// The dossier is written last, from the bytes now on disk: the scorer rebuilds it and compares.
writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS }));

const dollars = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`;
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols in the snapshot, ${snapshot.watchlist.length} on the watchlist, ${board.length} ranked (${radar.early_size} found below the floor), ${radar.live_size} live-token protocols set aside\n` +
    `token radar: implied value ${dollars(radar.totals.max_implied_usd)} at rank 1, ${dollars(board[board.length - 1]!.implied_value_usd)} at rank ${board.length}, median ${dollars(radar.totals.median_implied_usd)}\n` +
    `token radar: wrote board.json, data.js, dashboard/ (${dashboardFiles.length} files), screenshots/ (${shots.length} images) and dossier.json to ${outDir}\n`,
);
