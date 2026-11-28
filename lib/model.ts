// Token Radar's models (radar-4): two fitted models and one conformal calibration.
//
//   1. VALUE. The protocols whose token already trades are the calibration set, and
//
//        log(mcap_usd) = b0 + b1*log(tvl_usd) + b2*log(age_days+1) + b3*change_7d + b4*log(1+chains)
//                          + one coefficient per category present at least MODEL.min_category_n times
//
//      is fitted by ordinary least squares with a ridge penalty, the normal equations solved by
//      Gaussian elimination in plain TypeScript. No library, no name list, no constant by taste.
//
//   2. ODDS. The probability that a protocol ever issues a token, fitted on every record in the
//      snapshot by ridge-penalized logistic regression (Newton-Raphson). The label is the snapshot's
//      own: a market cap, a CoinGecko id or a symbol means a token is known, and a record carrying
//      none of the three is a protocol still to come. Age, TVL, the seven-day change, the chain count
//      and the category are the features, so "how long it has run with no token" enters the page as
//      a probability, not a price. The odds are what the peers' record says about protocols of this
//      age, size and kind, never a claim about one name.
//
//   3. CONFORMAL. The value interval is calibrated on the out-of-fold absolute residuals: the 90%
//      split-conformal quantile q, taken per category where enough rows exist and pooled where they
//      do not, so the band is value * exp(+/- q) and the page states the empirical coverage of the
//      residuals it was calibrated on.
//
// Every term group is offered to two held-out folds (rows sorted by slug, every third one held out;
// fit on the rest, score, swap) and dropped when it loses out of sample - by R^2 for the value model,
// by out-of-fold AUC for the odds model. Survivors are refitted on every row.
//
// The board's implied value is the expected value of the launch: the fitted value if the token is
// issued, times the fitted odds that it is. No protocol name is ever special-cased.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole sealed snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's settings. Every one is a fitting or reporting choice, not a value weight. */
export interface ModelConfig {
  ridge_lambda: number;
  holdout_modulus: number;
  default_age_days: number;
  airdrop_share: number;
  band_z: number;
  min_category_n: number;
  /** Ridge penalty on the logistic (odds) fit's slopes. */
  odds_ridge_lambda: number;
  /** A category needs this many records overall to get its own odds coefficient. */
  odds_min_category_n: number;
  /** The conformal level the value interval is calibrated at. */
  conformal_level: number;
  /** A category needs this many out-of-fold residuals to get its own conformal quantile. */
  min_conformal_n: number;
}

export const MODEL: ModelConfig = {
  ridge_lambda: 2,
  holdout_modulus: 3,
  default_age_days: 540,
  airdrop_share: 0.04,
  band_z: 1.645,
  min_category_n: 4,
  odds_ridge_lambda: 3,
  odds_min_category_n: 4,
  conformal_level: 0.9,
  min_conformal_n: 8,
};

/** The model's version label: the page names it beside the formula. */
export const MODEL_VERSION = 'radar-4';

/** How many live-token protocols the page's live view carries, by market cap. */
export const LIVE_ROWS = 200;

const DAY_MS = 86_400_000;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Whole days from listed_at to as_of, clamped at zero; null when either date is missing or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

// ------------------------------------------------------------------ the fitted model

/** The fitted model: its columns, its betas, and the scaling they were fitted on. */
export interface FitModel {
  version: string;
  columns: string[];
  beta: number[];
  means: number[];
  sds: number[];
  sigma_log: number;
  band_z: number;
  ridge_lambda: number;
  categories: string[];
  reference_category: string | null;
  default_age_days: number;
  n_train: number;
  targets: string;
}

/** The raw feature vector of one protocol, in the order `columns` names. */
export function featureVector(p: SnapshotProtocol, asOf: string, m: FitModel): number[] {
  const age = ageDays(asOf, p.listed_at) ?? m.default_age_days;
  const chg = clamp(finite(p.change_7d, 0), -100, 300) / 100;
  const out: number[] = [];
  for (const c of m.columns) {
    if (c === 'intercept') out.push(1);
    else if (c === 'log_tvl') out.push(Math.log(Math.max(1, p.tvl_usd)));
    else if (c === 'log_age') out.push(Math.log(age + 1));
    else if (c === 'change_7d') out.push(chg);
    else if (c === 'log_chains') out.push(Math.log(1 + p.chains.length));
    else if (c.startsWith('cat:')) out.push(p.category === c.slice(4) ? 1 : 0);
    else out.push(0);
  }
  return out;
}

/** One term of a protocol's prediction: the standardized input, its beta, and its contribution. */
export interface Term {
  name: string;
  z: number;
  beta: number;
  contribution: number;
}

/** A protocol's fitted prediction: log value, the terms that made it, and the value itself. */
export interface Prediction {
  log_value: number;
  value: number;
  terms: Term[];
}

const Z_MIN = 1e-9;

/** THE MODEL. Predict one protocol's value from its own fields under a fitted `m`. */
export function predict(p: SnapshotProtocol, asOf: string, m: FitModel): Prediction {
  const raw = featureVector(p, asOf, m);
  let logv = 0;
  const terms: Term[] = [];
  for (let j = 0; j < m.columns.length; j++) {
    const sd = m.sds[j]! > Z_MIN ? m.sds[j]! : 1;
    const z = m.columns[j] === 'intercept' ? 1 : (raw[j]! - m.means[j]!) / sd;
    const c = m.beta[j]! * z;
    logv += c;
    if (Math.abs(m.beta[j]!) > Z_MIN) terms.push({ name: m.columns[j]!, z: round4(z), beta: m.beta[j]!, contribution: round4(c) });
  }
  const value = clamp(Math.round(Math.exp(logv)), 1, 100_000_000_000_000);
  return { log_value: round4(logv), value, terms };
}

/** A fold's out-of-sample score. */
export interface FoldScore {
  label: string;
  n_train: number;
  n_test: number;
  r2: number;
  median_ape_pct: number;
}

/** Whether a term group survived the held-out tests, and why. */
export interface TermVerdict {
  group: string;
  status: 'kept' | 'dropped';
  reason: string;
  r2_without: number | null;
  r2_with: number | null;
}

/** The fitting record the page states: folds, terms, coefficients, sigma. */
export interface FitSummary {
  version: string;
  n_calibration: number;
  n_pre_token: number;
  n_ranked: number;
  ridge_lambda: number;
  band_z: number;
  sigma_log: number;
  folds: FoldScore[];
  mean_r2: number;
  median_ape_pct: number;
  terms: TermVerdict[];
  coefficients: { name: string; beta: number; per_doubling_pct: number | null }[];
  category_levels: string[];
  reference_category: string | null;
  target: string;
  note: string;
  conformal: ConformalRecord;
  odds?: OddsRecord;
}

// --- linear algebra: ridge normal equations, Gaussian elimination, no libraries

function zeros(n: number): number[] {
  const a = new Array<number>(n);
  for (let i = 0; i < n; i++) a[i] = 0;
  return a;
}

/** Solve A x = b by Gaussian elimination with partial pivoting; null when A is singular. */
function solve(a0: number[][], b0: number[]): number[] | null {
  const n = b0.length;
  const a = a0.map((r) => r.slice());
  const b = b0.slice();
  for (let col = 0; col < n; col++) {
    let piv = col;
    let best = Math.abs(a[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(a[r]![col]!);
      if (v > best) {
        best = v;
        piv = r;
      }
    }
    if (best < 1e-12) return null;
    if (piv !== col) {
      const t = a[piv]!;
      a[piv] = a[col]!;
      a[col] = t;
      const tb = b[piv]!;
      b[piv] = b[col]!;
      b[col] = tb;
    }
    const p = a[col]![col]!;
    for (let r = col + 1; r < n; r++) {
      const f = a[r]![col]! / p;
      if (f === 0) continue;
      for (let c = col; c < n; c++) a[r]![c] = a[r]![c]! - f * a[col]![c]!;
      b[r] = b[r]! - f * b[col]!;
    }
  }
  const x = zeros(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r]!;
    for (let c = r + 1; c < n; c++) s -= a[r]![c]! * x[c]!;
    x[r] = s / a[r]![r]!;
  }
  return x;
}

/** Fit standardized X to y with a ridge penalty on every slope (the intercept is not shrunk). */
function ridgeFit(xs: number[][], y: number[], lambda: number): number[] | null {
  const n = xs.length;
  const k = xs[0]!.length;
  const a: number[][] = [];
  for (let i = 0; i < k; i++) a.push(zeros(k));
  const b = zeros(k);
  for (let i = 0; i < n; i++) {
    const row = xs[i]!;
    for (let j = 0; j < k; j++) {
      b[j] = b[j]! + row[j]! * y[i]!;
      for (let m = 0; m <= j; m++) a[j]![m] = a[j]![m]! + row[j]! * row[m]!;
    }
  }
  for (let j = 0; j < k; j++) for (let m = 0; m < j; m++) a[m]![j] = a[j]![m]!;
  for (let j = 1; j < k; j++) a[j]![j] = a[j]![j]! + lambda;
  return solve(a, b);
}

/** Column means and standard deviations (population) of the raw design. */
function scaleOf(raw: number[][]): { means: number[]; sds: number[] } {
  const k = raw[0]!.length;
  const means = zeros(k);
  const sds = zeros(k);
  for (const row of raw) for (let j = 0; j < k; j++) means[j] = means[j]! + row[j]!;
  for (let j = 0; j < k; j++) means[j] = means[j]! / raw.length;
  for (const row of raw) for (let j = 0; j < k; j++) sds[j] = sds[j]! + (row[j]! - means[j]!) ** 2;
  for (let j = 0; j < k; j++) sds[j] = Math.sqrt(sds[j]! / raw.length);
  means[0] = 0;
  sds[0] = 1;
  return { means, sds };
}

function standardize(raw: number[][], means: number[], sds: number[]): number[][] {
  return raw.map((row) =>
    row.map((v, j) => {
      if (j === 0) return 1;
      const sd = sds[j]! > Z_MIN ? sds[j]! : 1;
      return (v - means[j]!) / sd;
    }),
  );
}

/** A design matrix and its targets, plus the raw feature rows to be scaled. */
interface Design {
  raw: number[][];
  y: number[];
  slugs: string[];
  columns: string[];
}

/** The columns a set of active groups asks for. */
function columnsFor(levels: string[], active: Set<string>): string[] {
  const cols = ['intercept', 'log_tvl'];
  if (active.has('age')) cols.push('log_age');
  if (active.has('momentum')) cols.push('change_7d');
  if (active.has('chains')) cols.push('log_chains');
  if (active.has('category')) for (const lv of levels) cols.push(`cat:${lv}`);
  return cols;
}

/** The design of the calibration rows under one column set. */
function designOf(cals: SnapshotProtocol[], asOf: string, columns: string[], m: FitModel): Design {
  const raw: number[][] = [];
  const y: number[] = [];
  const slugs: string[] = [];
  for (const p of cals) {
    const full = featureVector(p, asOf, m);
    const row: number[] = [];
    for (const c of columns) row.push(full[featureVector_indexOf(m.columns, c)] ?? 0);
    raw.push(row);
    y.push(Math.log(p.mcap_usd as number));
    slugs.push(p.slug);
  }
  return { raw, y, slugs, columns };
}

function featureVector_indexOf(columns: string[], name: string): number {
  const at = columns.indexOf(name);
  return at < 0 ? 0 : at;
}

/** One cross-validation pass: fit on the train rows, score the test rows in log and dollar space. */
function foldScore(design: Design, m: FitModel, trainIdx: number[], testIdx: number[], label: string, lambda: number): { score: FoldScore; resid: number[]; beta: number[] | null } {
  const trainRaw = trainIdx.map((i) => design.raw[i]!);
  const trainY = trainIdx.map((i) => design.y[i]!);
  const { means, sds } = scaleOf(trainRaw);
  const beta = ridgeFit(standardize(trainRaw, means, sds), trainY, lambda);
  if (beta === null) return { score: { label, n_train: trainIdx.length, n_test: testIdx.length, r2: -1, median_ape_pct: 1e6 }, resid: [], beta: null };
  const preds = testIdx.map((i) => {
    const row = design.raw[i]!;
    let s = 0;
    for (let j = 0; j < beta.length; j++) {
      const sd = sds[j]! > Z_MIN ? sds[j]! : 1;
      s += beta[j]! * (j === 0 ? 1 : (row[j]! - means[j]!) / sd);
    }
    return s;
  });
  const actual = testIdx.map((i) => design.y[i]!);
  const resid = preds.map((p, i) => actual[i]! - p);
  const mean = actual.reduce((n, v) => n + v, 0) / Math.max(1, actual.length);
  let sse = 0;
  let sst = 0;
  for (let i = 0; i < actual.length; i++) {
    sse += resid[i]! ** 2;
    sst += (actual[i]! - mean) ** 2;
  }
  const r2 = sst > 0 ? 1 - sse / sst : 1;
  const apes = preds.map((p, i) => Math.abs(Math.exp(p) - Math.exp(actual[i]!)) / Math.exp(actual[i]!));
  apes.sort((a, b) => a - b);
  const med = apes.length === 0 ? 0 : apes[Math.floor(apes.length / 2)]!;
  return { score: { label, n_train: trainIdx.length, n_test: testIdx.length, r2: round4(r2), median_ape_pct: round4(med * 100) }, resid, beta };
}

/** Both held-out folds for one active term set, plus the pooled out-of-fold residual spread. */
function crossValidate(design: Design, m: FitModel, active: Set<string>, lambda: number, modulus: number): { folds: FoldScore[]; sigma: number; meanR2: number } {
  const idx = design.slugs.map((_, i) => i).sort((a, b) => (design.slugs[a]! < design.slugs[b]! ? -1 : design.slugs[a]! > design.slugs[b]! ? 1 : 0));
  const testB: number[] = [];
  const trainB: number[] = [];
  idx.forEach((i, at) => (at % modulus === 0 ? testB : trainB).push(i));
  // fold 1: fit on A (trainB), score B (testB); fold 2: swap.
  const f1 = foldScore(design, m, trainB, testB, 'held-out B (fit on A)', lambda);
  const f2 = foldScore(design, m, testB, trainB, 'held-out A (fit on B)', lambda);
  const resid = [...f1.resid, ...f2.resid];
  const sigma = Math.sqrt(resid.reduce((n, r) => n + r * r, 0) / Math.max(1, resid.length));
  return { folds: [f1.score, f2.score], sigma, meanR2: (f1.score.r2 + f2.score.r2) / 2 };
}

/** The calibration rows: token already trades, a usable market cap, a positive TVL. */
export function calibrationRows(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols
    .filter((p) => p.mcap_usd !== null && (p.mcap_usd as number) > 0 && p.tvl_usd > 0)
    .slice()
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/**
 * Fit the value model from the snapshot: pick the category levels the calibration set can carry,
 * test every optional term group on both held-out folds, drop the groups that lose out of sample,
 * then refit the survivors on every calibration row. Returns the production model and its record.
 */
export function fitValueModel(snapshot: Snapshot, cfg: ModelConfig = MODEL): { model: FitModel; summary: FitSummary } {
  const cals = calibrationRows(snapshot);
  const counts = new Map<string, number>();
  for (const p of cals) if (p.category !== null) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  const levels = [...counts.entries()].filter((e) => e[1] >= cfg.min_category_n).map((e) => e[0]).sort();
  const ref = levels.length > 0 ? levels.reduce((best, c) => ((counts.get(c) ?? 0) > (counts.get(best) ?? 0) ? c : best), levels[0]!) : null;

  const shell: FitModel = {
    version: MODEL_VERSION,
    columns: [],
    beta: [],
    means: [],
    sds: [],
    sigma_log: 0,
    band_z: cfg.band_z,
    ridge_lambda: cfg.ridge_lambda,
    categories: levels,
    reference_category: ref,
    default_age_days: cfg.default_age_days,
    n_train: cals.length,
    targets: 'log(mcap_usd) of the protocols whose token already trades',
  };

  const active = new Set<string>(['age', 'momentum', 'chains', 'category']);
  const evalSet = (set: Set<string>): { meanR2: number; sigma: number; folds: FoldScore[] } => {
    const columns = columnsFor(levels, set);
    const design = designOf(cals, snapshot.as_of, columns, { ...shell, columns });
    return crossValidate(design, { ...shell, columns }, set, cfg.ridge_lambda, cfg.holdout_modulus);
  };

  const full = evalSet(active);
  const terms: TermVerdict[] = [{ group: 'log_tvl', status: 'kept', reason: 'the anchor term: a dollar of TVL is what a launch capitalises, so it is never dropped', r2_without: null, r2_with: round4(full.meanR2) }];
  const names: Record<string, string> = { age: 'log_age', momentum: 'change_7d', chains: 'log_chains', category: 'category one-hot' };
  for (const group of ['age', 'momentum', 'chains', 'category']) {
    const without = new Set(active);
    without.delete(group);
    const alt = evalSet(without);
    if (alt.meanR2 > full.meanR2 + 0.002) {
      terms.push({
        group: names[group]!,
        status: 'dropped',
        reason: `dropped: held-out mean R^2 ${alt.meanR2.toFixed(3)} without it against ${full.meanR2.toFixed(3)} with it`,
        r2_without: round4(alt.meanR2),
        r2_with: round4(full.meanR2),
      });
      active.delete(group);
    } else {
      terms.push({
        group: names[group]!,
        status: 'kept',
        reason: `kept: held-out mean R^2 ${full.meanR2.toFixed(3)} with it against ${alt.meanR2.toFixed(3)} without`,
        r2_without: round4(alt.meanR2),
        r2_with: round4(full.meanR2),
      });
    }
  }

  const columns = columnsFor(levels, active);
  const design = designOf(cals, snapshot.as_of, columns, { ...shell, columns });
  const final = crossValidate(design, { ...shell, columns }, active, cfg.ridge_lambda, cfg.holdout_modulus);

  const { means, sds } = scaleOf(design.raw);
  const beta = ridgeFit(standardize(design.raw, means, sds), design.y, cfg.ridge_lambda) ?? [Math.log(1e7), 1, ...zeros(columns.length - 2)];

  const model: FitModel = { ...shell, columns, beta, means, sds, sigma_log: round4(final.sigma), n_train: cals.length, categories: levels, reference_category: ref };
  const oof = oofAbsResiduals(design, cfg.ridge_lambda, cfg.holdout_modulus);
  const conformal = conformalCalibration(cals, oof, cfg);
  const apes = final.folds.map((f) => f.median_ape_pct).sort((a, b) => a - b);
  const coefficients = columns.map((name, j) => ({
    name,
    beta: round4(beta[j]!),
    per_doubling_pct: name === 'log_tvl' || name === 'log_age' || name === 'log_chains' ? round4((Math.exp(beta[j]! * Math.log(2)) - 1) * 100) : null,
  }));

  const summary: FitSummary = {
    version: MODEL_VERSION,
    n_calibration: cals.length,
    n_pre_token: snapshot.protocols.filter((p) => isPreToken(p)).length,
    n_ranked: snapshot.protocols.filter((p) => isRankable(p)).length,
    ridge_lambda: cfg.ridge_lambda,
    band_z: cfg.band_z,
    sigma_log: model.sigma_log,
    folds: final.folds,
    mean_r2: round4(final.meanR2),
    median_ape_pct: round4(apes[Math.floor(apes.length / 2)] ?? 0),
    terms,
    coefficients,
    category_levels: levels,
    reference_category: ref,
    target: 'log(mcap_usd)',
    conformal,
    note:
      `Fitted on the ${cals.length} protocols whose token already trades: target log(mcap_usd), features log(tvl_usd), ` +
      `log(age_days+1), the seven-day TVL change, log(1+chains) and one coefficient per category with at least ${cfg.min_category_n} ` +
      `calibration rows (${ref ?? 'no category'} is the reference level). Ridge lambda ${cfg.ridge_lambda}, normal equations solved by Gaussian elimination. ` +
      `Held out: every third calibration row by slug, both directions.`,
  };
  return { model, summary };
}


// ------------------------------------------------------------------ the issuance-odds model
//
// The second fitted model answers a different question: not what a protocol would be worth if a
// token existed, but how likely this snapshot's record is to owe one. The label is the snapshot's
// own: a market cap, a CoinGecko id or a symbol means a token is known, and a record carrying none
// is a protocol still to come. Peer frequencies by age, size, momentum, chain count and kind - never
// a claim about one name.

/** The fitted issuance-odds model: ridge-penalised logistic regression over the snapshot's labels. */
export interface OddsModel {
  version: string;
  columns: string[];
  beta: number[];
  means: number[];
  sds: number[];
  levels: string[];
  reference_category: string | null;
  default_age_days: number;
  n_train: number;
  base_rate: number;
  auc_mean: number;
  targets: string;
}

/** One protocol's fitted odds that its token is ever recorded. */
export interface OddsPrediction {
  probability: number;
  logit: number;
  terms: Term[];
}

/** The odds model's fitting record, as the page states it. */
export interface OddsRecord {
  version: string;
  n_train: number;
  base_rate: number;
  auc_folds: { label: string; auc: number; n_test: number }[];
  auc_mean: number;
  terms: TermVerdict[];
  coefficients: { name: string; beta: number; per_doubling_pct: number | null }[];
  reference_category: string | null;
  note: string;
}

/** Whether the snapshot records a token for this protocol at all (market cap, CoinGecko id or symbol). */
export function tokenIssued(p: SnapshotProtocol): boolean {
  return !isPreToken(p);
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

/** Rank-based AUC (Mann-Whitney U), ties averaged: the odds model's out-of-sample score. */
function aucScore(scores: number[], labels: number[]): number {
  const n = scores.length;
  if (n === 0) return 0.5;
  const idx = scores.map((_, i) => i).sort((a, b) => scores[a]! - scores[b]!);
  const ranks = zeros(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && scores[idx[j + 1]!]! === scores[idx[i]!]!) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]!] = avg;
    i = j + 1;
  }
  let pos = 0;
  let neg = 0;
  let sumPos = 0;
  for (let k = 0; k < n; k++) {
    if (labels[k] === 1) { pos++; sumPos += ranks[k]!; } else neg++;
  }
  if (pos === 0 || neg === 0) return 0.5;
  return (sumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

/** The ridge-penalised log-likelihood of `beta`: the data fit minus the penalty on the slopes only. */
function penalizedLogLik(xs: number[][], y: number[], beta: number[], lambda: number): number {
  let ll = 0;
  for (let r = 0; r < xs.length; r++) {
    const row = xs[r]!;
    let z = 0;
    for (let j = 0; j < beta.length; j++) z += beta[j]! * row[j]!;
    const p = sigmoid(z);
    ll += y[r]! > 0.5 ? Math.log(Math.max(1e-12, p)) : Math.log(Math.max(1e-12, 1 - p));
  }
  let pen = 0;
  for (let j = 1; j < beta.length; j++) pen += beta[j]! * beta[j]!;
  return ll - 0.5 * lambda * pen;
}

/**
 * Ridge-penalised logistic regression by Newton-Raphson (IRLS) with a backtracking line search on the
 * penalised log-likelihood. The penalty enters the gradient once per iteration, not once per row, and
 * a step is taken only when it raises the objective: the fit cannot diverge into saturation.
 */
function logisticFit(xs: number[][], y: number[], lambda: number): number[] | null {
  const n = xs.length;
  if (n === 0) return null;
  const k = xs[0]!.length;
  let beta = zeros(k);
  const meanY = y.reduce((a, b) => a + b, 0) / n;
  beta[0] = Math.log(Math.max(1e-6, meanY) / Math.max(1e-6, 1 - meanY));
  let ll = penalizedLogLik(xs, y, beta, lambda);
  for (let iter = 0; iter < 60; iter++) {
    const H: number[][] = [];
    for (let a = 0; a < k; a++) H.push(zeros(k));
    const g = zeros(k);
    for (let r = 0; r < n; r++) {
      const row = xs[r]!;
      let z = 0;
      for (let j = 0; j < k; j++) z += beta[j]! * row[j]!;
      const p = sigmoid(z);
      const w = Math.max(1e-9, p * (1 - p));
      const err = y[r]! - p;
      for (let j = 0; j < k; j++) {
        g[j] = g[j]! + err * row[j]!;
        for (let mm = 0; mm <= j; mm++) H[j]![mm] = H[j]![mm]! + w * row[j]! * row[mm]!;
      }
    }
    for (let j = 1; j < k; j++) {
      g[j] = g[j]! - lambda * beta[j]!;
      H[j]![j] = H[j]![j]! + lambda;
    }
    for (let j = 0; j < k; j++) for (let mm = 0; mm < j; mm++) H[mm]![j] = H[j]![mm]!;
    const delta = solve(H, g);
    if (delta === null) break;
    let step = 1;
    let accepted = false;
    let gain = 0;
    for (let t = 0; t < 40; t++) {
      const cand = beta.map((b, j) => b + step * delta[j]!);
      const cll = penalizedLogLik(xs, y, cand, lambda);
      if (cll >= ll - 1e-12) {
        gain = cll - ll;
        beta = cand;
        ll = cll;
        accepted = true;
        break;
      }
      step /= 2;
    }
    if (!accepted || gain < 1e-10) break;
  }
  return beta;
}

/** The design of every protocol in the snapshot under one odds column set, with its label. */
function oddsDesign(
  protocols: SnapshotProtocol[],
  asOf: string,
  columns: string[],
  cfg: ModelConfig,
): { xs: number[][]; y: number[]; slugs: string[] } {
  const shell = { columns, means: [], sds: [], default_age_days: cfg.default_age_days } as unknown as FitModel;
  const xs: number[][] = [];
  const y: number[] = [];
  const slugs: string[] = [];
  for (const p of protocols) {
    xs.push(featureVector(p, asOf, shell));
    y.push(isPreToken(p) ? 0 : 1);
    slugs.push(p.slug);
  }
  return { xs, y, slugs };
}

/** Fit the issuance-odds model: term selection on held-out AUC, then a final fit on every record. */
export function fitOddsModel(snapshot: Snapshot, cfg: ModelConfig = MODEL): { model: OddsModel; record: OddsRecord } {
  const all = snapshot.protocols.slice().sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const counts = new Map<string, number>();
  for (const p of all) if (p.category !== null) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  const levels = [...counts.entries()].filter((e) => e[1] >= cfg.odds_min_category_n).map((e) => e[0]).sort();
  const ref = levels.length > 0 ? levels.reduce((best, c) => ((counts.get(c) ?? 0) > (counts.get(best) ?? 0) ? c : best), levels[0]!) : null;

  const columnsForOdds = (set: Set<string>): string[] => {
    const cols = ['intercept', 'log_tvl'];
    if (set.has('age')) cols.push('log_age');
    if (set.has('momentum')) cols.push('change_7d');
    if (set.has('chains')) cols.push('log_chains');
    if (set.has('category')) for (const lv of levels) cols.push(`cat:${lv}`);
    return cols;
  };

  const evalAuc = (set: Set<string>): { mean: number; folds: { label: string; auc: number; n_test: number }[] } => {
    const columns = columnsForOdds(set);
    const { xs, y, slugs } = oddsDesign(all, snapshot.as_of, columns, cfg);
    const idx = slugs.map((_, i) => i).sort((a, b) => (slugs[a]! < slugs[b]! ? -1 : slugs[a]! > slugs[b]! ? 1 : 0));
    const testB: number[] = [];
    const trainB: number[] = [];
    idx.forEach((i, at) => (at % cfg.holdout_modulus === 0 ? testB : trainB).push(i));
    const fold = (trainIdx: number[], testIdx: number[], label: string) => {
      const { means, sds } = scaleOf(trainIdx.map((i) => xs[i]!));
      const beta = logisticFit(standardize(trainIdx.map((i) => xs[i]!), means, sds), trainIdx.map((i) => y[i]!), cfg.odds_ridge_lambda);
      if (beta === null) return { label, auc: 0.5, n_test: testIdx.length };
      const scores = testIdx.map((i) => {
        const row = xs[i]!;
        let z = 0;
        for (let j = 0; j < beta.length; j++) {
          const sd = sds[j]! > Z_MIN ? sds[j]! : 1;
          z += beta[j]! * (j === 0 ? 1 : (row[j]! - means[j]!) / sd);
        }
        return z;
      });
      return { label, auc: round4(aucScore(scores, testIdx.map((i) => y[i]!))), n_test: testIdx.length };
    };
    const f1 = fold(trainB, testB, 'held-out B (fit on A)');
    const f2 = fold(testB, trainB, 'held-out A (fit on B)');
    return { mean: (f1.auc + f2.auc) / 2, folds: [f1, f2] };
  };

  const active = new Set<string>(['age', 'momentum', 'chains', 'category']);
  const full = evalAuc(active).mean;
  const terms: TermVerdict[] = [
    { group: 'log_tvl', status: 'kept', reason: 'the anchor: a launch is sized by the value already locked', r2_without: null, r2_with: round4(full) },
  ];
  const names: Record<string, string> = { age: 'log_age', momentum: 'change_7d', chains: 'log_chains', category: 'category one-hot' };
  for (const group of ['age', 'momentum', 'chains', 'category']) {
    const without = new Set(active);
    without.delete(group);
    const withAll = evalAuc(active).mean;
    const alt = evalAuc(without).mean;
    if (alt > withAll + 0.005) {
      terms.push({ group: names[group]!, status: 'dropped', reason: `dropped: held-out AUC ${alt.toFixed(3)} without it against ${withAll.toFixed(3)} with it`, r2_without: round4(alt), r2_with: round4(withAll) });
      active.delete(group);
    } else {
      terms.push({ group: names[group]!, status: 'kept', reason: `kept: held-out AUC ${withAll.toFixed(3)} with it against ${alt.toFixed(3)} without`, r2_without: round4(alt), r2_with: round4(withAll) });
    }
  }

  const columns = columnsForOdds(active);
  const { xs, y } = oddsDesign(all, snapshot.as_of, columns, cfg);
  const { means, sds } = scaleOf(xs);
  const beta = logisticFit(standardize(xs, means, sds), y, cfg.odds_ridge_lambda) ?? zeros(columns.length);
  const final = evalAuc(active);
  const baseRate = y.reduce((a, b) => a + b, 0) / Math.max(1, y.length);
  const model: OddsModel = {
    version: MODEL_VERSION,
    columns,
    beta,
    means,
    sds,
    levels,
    reference_category: ref,
    default_age_days: cfg.default_age_days,
    n_train: all.length,
    base_rate: round6(baseRate),
    auc_mean: round4(final.mean),
    targets: 'whether the snapshot records a token (a market cap, a CoinGecko id or a symbol)',
  };
  const coefficients = columns.map((name, j) => ({
    name,
    beta: round4(beta[j]!),
    per_doubling_pct: name === 'log_tvl' || name === 'log_age' || name === 'log_chains' ? round4((Math.exp(beta[j]! * Math.log(2)) - 1) * 100) : null,
  }));
  const record: OddsRecord = {
    version: MODEL_VERSION,
    n_train: all.length,
    base_rate: model.base_rate,
    auc_folds: final.folds,
    auc_mean: model.auc_mean,
    terms,
    coefficients,
    reference_category: ref,
    note:
      `Logistic regression of "a token is recorded" on log(tvl_usd), log(age_days+1), the seven-day change, ` +
      `log(1+chains) and one coefficient per category with at least ${cfg.odds_min_category_n} records, ridge lambda ` +
      `${cfg.odds_ridge_lambda}, Newton-Raphson on the ridge-regularised log-likelihood. Held out: every third record by ` +
      `slug, both directions, scored by AUC. The label is the snapshot's own record, so these are peer frequencies, ` +
      `not a promise about any one protocol.`,
  };
  return { model, record };
}

/** Predict one protocol's odds that its token is ever recorded. */
export function predictOdds(p: SnapshotProtocol, asOf: string, om: OddsModel): OddsPrediction {
  const shell = { columns: om.columns, means: [], sds: [], default_age_days: om.default_age_days } as unknown as FitModel;
  const raw = featureVector(p, asOf, shell);
  let logit = 0;
  const terms: Term[] = [];
  for (let j = 0; j < om.columns.length; j++) {
    const sd = om.sds[j]! > Z_MIN ? om.sds[j]! : 1;
    const z = om.columns[j] === 'intercept' ? 1 : (raw[j]! - om.means[j]!) / sd;
    const c = om.beta[j]! * z;
    logit += c;
    if (Math.abs(om.beta[j]!) > Z_MIN) terms.push({ name: om.columns[j]!, z: round4(z), beta: om.beta[j]!, contribution: round4(c) });
  }
  return { probability: round6(sigmoid(logit)), logit: round4(logit), terms };
}

// ------------------------------------------------------------------ conformal intervals
//
// The band is calibrated, not assumed: split conformal takes the out-of-fold absolute residuals in
// log space, and the 90% quantile of them is the multiplier. Where a category has enough residuals
// it gets its own quantile, so a lending protocol's interval is the width lending actually showed;
// otherwise the pooled quantile is used and the page says so.

/** The conformal record for the value model: level, quantiles, and their empirical coverage. */
export interface ConformalRecord {
  level: number;
  method: string;
  pooled_q: number;
  coverage_pct: number;
  n_oof: number;
  by_category: { category: string; n: number; q_log: number; width_pct: number }[];
  min_category_n: number;
}

/** The value model's out-of-fold absolute residuals, one per calibration row. */
function oofAbsResiduals(design: Design, lambda: number, modulus: number): { i: number; abs_resid: number }[] {
  const idx = design.slugs.map((_, i) => i).sort((a, b) => (design.slugs[a]! < design.slugs[b]! ? -1 : design.slugs[a]! > design.slugs[b]! ? 1 : 0));
  const testB: number[] = [];
  const trainB: number[] = [];
  idx.forEach((i, at) => (at % modulus === 0 ? testB : trainB).push(i));
  const out: { i: number; abs_resid: number }[] = [];
  const one = (trainIdx: number[], testIdx: number[]): void => {
    const trainRaw = trainIdx.map((i) => design.raw[i]!);
    const { means, sds } = scaleOf(trainRaw);
    const beta = ridgeFit(standardize(trainRaw, means, sds), trainIdx.map((i) => design.y[i]!), lambda);
    if (beta === null) return;
    for (const i of testIdx) {
      const row = design.raw[i]!;
      let s = 0;
      for (let j = 0; j < beta.length; j++) {
        const sd = sds[j]! > Z_MIN ? sds[j]! : 1;
        s += beta[j]! * (j === 0 ? 1 : (row[j]! - means[j]!) / sd);
      }
      out.push({ i, abs_resid: Math.abs(design.y[i]! - s) });
    }
  };
  one(trainB, testB);
  one(testB, trainB);
  return out;
}

/** The split-conformal quantile at `level` with the finite-sample correction. */
function conformalQuantile(values: number[], level: number): number {
  if (values.length === 0) return 0;
  const s = values.slice().sort((a, b) => a - b);
  const k = Math.min(s.length - 1, Math.max(0, Math.ceil((s.length + 1) * level) - 1));
  return s[k]!;
}

/** Calibrate the conformal record from the out-of-fold residuals and their categories. */
export function conformalCalibration(
  cals: SnapshotProtocol[],
  oof: { i: number; abs_resid: number }[],
  cfg: ModelConfig,
): ConformalRecord {
  const pooled = oof.map((o) => o.abs_resid);
  const pooledQ = conformalQuantile(pooled, cfg.conformal_level);
  const byCat = new Map<string, number[]>();
  for (const o of oof) {
    const cat = cals[o.i]!.category ?? '(unclassified)';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat)!.push(o.abs_resid);
  }
  const byCategory = [...byCat.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([category, vals]) => {
      const q = vals.length >= cfg.min_conformal_n ? conformalQuantile(vals, cfg.conformal_level) : pooledQ;
      return { category, n: vals.length, q_log: round4(q), width_pct: round4((Math.exp(2 * q) - 1) * 100) };
    });
  const covered = pooled.filter((v) => v <= pooledQ).length;
  return {
    level: cfg.conformal_level,
    method: `split conformal: the ${Math.round(cfg.conformal_level * 100)}% quantile of the out-of-fold absolute residuals in log space, taken per category where at least ${cfg.min_conformal_n} residuals exist and pooled where they do not`,
    pooled_q: round4(pooledQ),
    coverage_pct: pooled.length > 0 ? round4((covered / pooled.length) * 100) : 0,
    n_oof: pooled.length,
    by_category: byCategory,
    min_category_n: cfg.min_conformal_n,
  };
}

/** The conformal multiplier for one category: its own quantile when calibrated, else the pooled one. */
export function conformalQFor(record: ConformalRecord, category: string | null): number {
  const key = category ?? '(unclassified)';
  for (const c of record.by_category) if (c.category === key) return c.q_log;
  return record.pooled_q;
}

// ------------------------------------------------------------------ the radar's rows

/** Whether a protocol's DefiLlama record carries no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** A wrapped, staked or bridged product of a token that already trades. */
const DERIVATIVE_WORD = /\b(wrapped|staked|staking|restaked)\b/i;
/** Categories that are a product of another protocol's token, or an exchange. */
const NOT_A_CANDIDATE = new Set(['CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);

/** Why a protocol is not on the ranked board, or null when it belongs there. */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (!isPreToken(p)) return null;
  if (p.category !== null && NOT_A_CANDIDATE.has(p.category)) {
    if (p.category === 'CEX') return 'a centralised exchange: its value is the company, not a launch';
    if (p.category === 'Bridge' || p.category === 'Canonical Bridge') return 'a bridge: its TVL is other chains\u2019 capital passing through';
    if (p.category === 'Restaked BTC') return 'a restaked BTC product: a derivative of BTC, not a launch';
    return 'a liquid staking or restaking product of a token that already trades';
  }
  if (VERSIONED.test(p.name)) return 'name carries a release marker (V2/V3/...): a pool of another protocol, not a new launch';
  if (DERIVATIVE_WORD.test(p.name)) return 'name marks it wrapped, staked or restaked: a derivative of a token that trades';
  return null;
}

/** Whether a protocol belongs on the pre-token board: no token recorded, and not a derivative. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && exclusionReason(p) === null;
}

// ------------------------------------------------------------------ farm plans, priced in $/hour

/** Numeric gas for one qualifying transaction on a chain, in dollars. */
const CHAIN_GAS: Record<string, number> = {
  solana: 0.01, ethereum: 6, arbitrum: 0.18, 'arbitrum one': 0.18, base: 0.09, optimism: 0.12, 'op mainnet': 0.12,
  unichain: 0.09, ink: 0.09, mode: 0.08, scroll: 0.25, linea: 0.3, zksync: 0.3, mantle: 0.08, blast: 0.08,
  polygon: 0.03, bsc: 0.2, binance: 0.2, avalanche: 0.25, fantom: 0.05, sonic: 0.05, berachain: 0.15, sui: 0.03,
  aptos: 0.03, near: 0.02, tron: 0.9, starknet: 0.2, hyperliquid: 0.03, sei: 0.03, celo: 0.02, gnosis: 0.03,
  plume: 0.12, corn: 0.12, katana: 0.12, bob: 0.12, world: 0.09, apechain: 0.05, abstract: 0.05, hemi: 0.12,
};

/** The cost of one transaction on `chain`, and its settlement time, as prose for the plan. */
function chainCost(chain: string): { usd: number; text: string; time: string } {
  const key = chain.toLowerCase();
  const usd = CHAIN_GAS[key] ?? 0.4;
  const text = usd <= 0.05 ? 'under $0.05' : usd <= 0.2 ? '$0.05-0.20' : usd <= 0.6 ? '$0.20-0.60' : '$4-12';
  const time = usd >= 4 ? '1-3 minutes' : usd <= 0.05 ? 'under 10 seconds' : 'under 30 seconds';
  return { usd, text, time };
}

/**
 * The stable yield a category's deposits actually earn in dollars, as an annual rate. This is the
 * carry a farmer collects whether or not a token ever lands; it is set by the category's economics
 * (a lending market pays the borrow rate, a DEX pays fees, a bridge pays nothing), never by name.
 */
const CATEGORY_APY: Record<string, number> = {
  Lending: 0.075, 'Uncollateralized Lending': 0.09, CDP: 0.06, 'CDP Manager': 0.06, Stablecoin: 0.05,
  'Dual-Token Stablecoin': 0.05, 'Stablecoin Wrapper': 0.04, Dexs: 0.08, Derivatives: 0.07,
  'Interest Rate Derivatives': 0.07, Perpetuals: 0.09, 'Basis Trading': 0.07, RWA: 0.055, Yield: 0.07,
  'Yield Aggregator': 0.075, 'Risk Curators': 0.06, 'Onchain Capital Allocator': 0.06,
  'Liquidity Manager': 0.07, 'Leveraged Farming': 0.1, 'Liquid Staking': 0.035, 'Liquid Restaking': 0.04,
  Restaking: 0.04, 'Staking Pool': 0.035, Insurance: 0.05, Prediction: 0.05, 'Prediction Market': 0.05,
  'Cross Chain Bridge': 0.02, Bridge: 0.02, 'Canonical Bridge': 0.01, Chain: 0.02, CEX: 0.02,
  'Token Locker': 0.02, Launchpad: 0.03, Farm: 0.05, Indexes: 0.04, Privacy: 0.03, Synthetics: 0.05,
  'Anchor BTC': 0.03, 'Decentralized BTC': 0.03, 'Governance Incentives': 0.04, 'Collateral Markets': 0.06,
};
const DEFAULT_APY = 0.045;

/** The annual carry a deposit in `category` collects. */
export function categoryApy(category: string | null): number {
  if (category === null) return DEFAULT_APY;
  return CATEGORY_APY[category] ?? DEFAULT_APY;
}

/** The capital one farm position carries: enough that the position is worth its own gas. */
export function capitalFor(tvl: number): number {
  if (tvl >= 10e9) return 5000;
  if (tvl >= 2e9) return 2500;
  if (tvl >= 500e6) return 1500;
  if (tvl >= 100e6) return 1000;
  if (tvl >= 20e6) return 750;
  return 500;
}

/** How long a position is held, from the protocol's age: younger ones need a longer window. */
export function holdDaysFor(age: number | null): number {
  if (age === null) return 60;
  if (age < 180) return 90;
  if (age < 365) return 60;
  if (age < 740) return 45;
  return 30;
}

/** The category's qualifying action, written for a farmer rather than a dashboard. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): { action: string; qualifier: string } {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  const usd = `$${capital.toLocaleString('en-US')}`;
  if (c.includes('perp') || c.includes('derivative'))
    return { action: `Deposit ${usd} of USDC as margin into ${n} on ${chain} and open one small hedged position so the account counts as a trader.`, qualifier: 'one trade or margin update' };
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral'))
    return { action: `Supply ${usd} of USDC to ${n} on ${chain}, borrow 25% of it against the position, and keep both sides open.`, qualifier: 'one supply or borrow' };
  if (c.includes('dex') || c.includes('leveraged'))
    return { action: `Provide ${usd} of liquidity to ${n}'s deepest pool on ${chain} and leave the LP position open.`, qualifier: 'one swap or liquidity add' };
  if (c.includes('yield') || c.includes('allocator') || c.includes('curator'))
    return { action: `Deposit ${usd} into ${n}'s main vault on ${chain} and keep the vault shares rather than the receipt token's cash value.`, qualifier: 'one deposit or vault rebalance' };
  if (c.includes('staking') || c.includes('restak'))
    return { action: `Stake ${usd} of the chain's native asset through ${n} on ${chain} and hold the liquid receipt it mints.`, qualifier: 'one stake or delegate' };
  if (c.includes('rwa'))
    return { action: `Mint or buy ${usd} of ${n}'s yield asset on ${chain} and hold it in the same wallet that did the mint.`, qualifier: 'one mint or redemption' };
  if (c.includes('stable'))
    return { action: `Mint ${usd} of the stable asset through ${n} on ${chain} against a small collateral position and keep it outstanding.`, qualifier: 'one mint or repay' };
  if (c.includes('insurance'))
    return { action: `Buy ${usd} of cover from ${n} on ${chain} for a pool you actually use and keep the policy active.`, qualifier: 'one cover purchase' };
  if (c.includes('prediction'))
    return { action: `Fund ${usd} into ${n} on ${chain} and place one position on a market you can price yourself.`, qualifier: 'one position or resolution claim' };
  if (c.includes('basis'))
    return { action: `Deposit ${usd} of USDC into ${n}'s basis strategy on ${chain} and keep the position through one funding cycle.`, qualifier: 'one deposit or funding rollover' };
  if (c.includes('chain'))
    return { action: `Bridge ${usd} of USDC onto ${n} with its canonical bridge and use the funds in one app on the chain for a week.`, qualifier: 'one bridge or swap' };
  return { action: `Deposit ${usd} of USDC into ${n} on ${chain} and keep the position open rather than moving it between wallets.`, qualifier: 'one deposit or withdrawal' };
}

/** A farm plan's priced numbers: every dollar and hour the verdict quotes. */
export interface FarmPlan {
  capital_usd: number;
  min_capital_usd: number;
  recommended_capital_usd: number;
  sized_to_min_capital: boolean;
  hold_days: number;
  actions: number;
  gas_per_action_usd: number;
  gas_usd: number;
  base_apy: number;
  base_yield_usd: number;
  upside_rate: number;
  token_upside_usd: number;
  value_gap_usd: number;
  gross_usd: number;
  gross_per_hour_usd: number;
  net_per_hour_usd: number;
  break_even_days: number;
  min_capital_usd: number;
  airdrop_share: number;
  verdict: string;
}

const money = (n: number): string => {
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(a >= 1e8 ? 1 : 2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  if (a >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(3)}`;
};
const moneyHour = (n: number): string => {
  const a = Math.abs(n);
  if (a >= 1e3) return `$${Math.round(n).toLocaleString('en-US')}`;
  if (a >= 100) return `$${n.toFixed(0)}`;
  if (a >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(3)}`;
};

/**
 * Price one protocol's farm plan in dollars and hours, entirely from its own record and the fitted
 * value: carry is the category's own deposit rate on the position's capital over the hold; upside is
 * the fitted value the model adds over TVL, of which MODEL.airdrop_share is assumed to reach
 * depositors in proportion to their share of TVL. Gas comes from the chain and the transaction
 * count. No name is ever consulted.
 */
export function farmPlan(p: SnapshotProtocol, implied: number, age: number | null, cfg: ModelConfig = MODEL): FarmPlan {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const gas = chainCost(chain);
  const hold = holdDaysFor(age);
  const actions = 4;
  const gasTotal = gas.usd * actions;
  const tvl = Math.max(1, p.tvl_usd);
  const gap = Math.max(0, implied - tvl);
  const upsideRate = Math.min(1.5, cfg.airdrop_share * (gap / tvl));
  const apy = categoryApy(p.category);
  // The minimum viable capital is the position at which one window of carry and upside exactly pays
  // the plan's gas. It depends on the category's rate, the fitted upside and the chain's fee, never on
  // a name, and the plan is sized at or above it so no step it recommends loses money on fees.
  const rateSum = apy * (hold / 365) + upsideRate;
  const minCapitalRaw = rateSum > 0 ? gasTotal / rateSum : 1e12;
  const tier = capitalFor(p.tvl_usd);
  const viable = Math.min(2e8, Math.round(minCapitalRaw / 50) * 50);
  const capital = Math.max(tier, viable);
  const sizedToMin = capital > tier;
  const baseYield = capital * apy * (hold / 365);
  const upside = capital * upsideRate;
  const gross = baseYield + upside;
  const hours = hold * 24;
  const net = gross - gasTotal;
  const netPerHour = net / hours;
  const perDay = gross / hold;
  const breakEven = perDay > 0 ? gasTotal / perDay : 9999;
  const car = `base yield ${money(baseYield)} at ${(apy * 100).toFixed(1)}% APY, token upside ${money(upside)} at ${(upsideRate * 100).toFixed(1)}% of capital`;
  const sizing = sizedToMin
    ? `sized up to the minimum viable ${money(capital)} because the size tier alone (${money(tier)}) would not clear the gas`
    : `at the minimum viable size or above (${money(capital)} against a ${money(minCapitalRaw)} floor)`;
  const verdict =
    net <= 0
      ? `Est. ${moneyHour(netPerHour)}/hour net ${sizing}, held ${hold} days: ${money(gross)} gross (${car}) does not cover ${money(gasTotal)} of gas over ${actions} transactions.`
      : `Est. ${moneyHour(netPerHour)}/hour net ${sizing}, held ${hold} days: ${money(gross)} gross (${car}), less ${money(gasTotal)} gas over ${actions} transactions; break-even in ${breakEven < 1 ? breakEven.toFixed(1) : Math.round(breakEven)} days.`;
  return {
    capital_usd: capital,
    min_capital_usd: Math.round(minCapitalRaw),
    recommended_capital_usd: capital,
    sized_to_min_capital: sizedToMin,
    hold_days: hold,
    actions,
    gas_per_action_usd: Math.round(gas.usd * 100) / 100,
    gas_usd: Math.round(gasTotal * 100) / 100,
    base_apy: Math.round(apy * 1e4) / 1e4,
    base_yield_usd: Math.round(baseYield * 100) / 100,
    upside_rate: Math.round(upsideRate * 1e4) / 1e4,
    token_upside_usd: Math.round(upside * 100) / 100,
    value_gap_usd: Math.round(gap),
    gross_usd: Math.round(gross * 100) / 100,
    gross_per_hour_usd: Math.round((gross / hours) * 1e4) / 1e4,
    net_per_hour_usd: Math.round(netPerHour * 1e4) / 1e4,
    break_even_days: Math.round(breakEven * 10) / 10,
    airdrop_share: cfg.airdrop_share,
    verdict,
  };
}

/** Clip a step to the gate's 20..600 characters and never leave it short. */
function stepText(s: string): string {
  let text = s.trim();
  if (text.length > 600) text = `${text.slice(0, 596).trimEnd()}...`;
  if (text.length < 20) text = `${text} Hold the position and re-check the protocol's own page.`;
  return text;
}

/** The six farm steps: capital, action, cadence, hold, watch, and the priced verdict. */
export function farmSteps(p: SnapshotProtocol, implied: number, age: number | null, plan: FarmPlan): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const gas = chainCost(chain);
  const { action, qualifier } = actionFor(p, plan.capital_usd, chain);
  const launched = age === null ? 'an unrecorded launch date' : `${age} days`;
  return [
    stepText(`Capital: fund a fresh wallet on ${chain} with $${plan.capital_usd.toLocaleString('en-US')} of USDC; the funding transaction costs ${gas.text} and settles in ${gas.time}, and the seed phrase stays offline.`),
    stepText(`${action} Time: ${gas.time} to sign, 10-20 minutes end to end.`),
    stepText(`Repeat one qualifying action (${qualifier}) every two weeks for ${plan.hold_days} days, so the wallet's activity spans several weekly snapshots; each repeat costs about ${gas.text} of gas and takes 10-15 minutes.`),
    stepText(`Hold the principal for at least ${plan.hold_days} days without moving it: the protocol has run ${launched} with no token, and the plan is priced over exactly that window.`),
    stepText(`Watch ${p.name}'s own site and its official announcement channel weekly for a points, snapshot or token notice; never pay a fee to claim, and log each date and transaction hash in one sheet.`),
    stepText(plan.verdict),
  ];
}

// ------------------------------------------------------------------ board and lanes

/** One board row: the ranked board's row, with its band, its fit record and its plan. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  token_status: string;
  /** The fitted probability that this protocol's token is ever recorded. */
  issuance_probability: number;
  /** The fitted value IF a token is issued: log(mcap) model applied to this record. */
  value_if_issued_usd: number;
  /** The board's ranked number: value_if_issued x issuance_probability. */
  implied_value_usd: number;
  model_implied_usd: number;
  interval_low_usd: number;
  interval_high_usd: number;
  band: string;
  conformal_q_log: number;
  sigma_log: number;
  implied_over_tvl: number;
  odds_terms: Term[];
  model: {
    version: string;
    log_value: number;
    terms: Term[];
  };
  farm: FarmPlan;
  farm_summary: string;
  farm_steps: string[];
}

/** A row as the page renders it. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  issuance_probability: number;
  value_if_issued_usd: number;
  implied_value_usd: number;
  interval_low_usd: number;
  interval_high_usd: number;
  band: string;
  conformal_q_log: number;
  log_value: number;
  terms: Term[];
  odds_terms: Term[];
  implied_over_tvl: number;
  watchlist: boolean;
  farm: FarmPlan;
  farm_summary: string;
  farm_steps: string[];
}

/** A protocol whose token already trades: the page shows the market's number, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  change_7d: number | null;
  mcap_over_tvl: number;
}

/** One protocol in one lane: the accounting that covers all of the snapshot. */
export interface LaneEntry {
  lane: string;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  value_usd: number | null;
  basis: string;
  reason: string | null;
  rank: number | null;
  addressable: boolean;
}

/** A lane's size and what it means. */
export interface LaneSummary {
  lane: string;
  label: string;
  count: number;
  addressable: boolean;
  note: string;
}

/** Everything the page renders. */
/** The board's own integrity numbers: what the page states about its own coverage. */
export interface RadarKpi {
  snapshot_protocols: number;
  ranked: number;
  accounted: number;
  lanes: number;
  watchlist_size: number;
  watchlist_covered: number;
  live_tokens: number;
  farmable: number;
  model_version: string;
  value_r2: number[];
  odds_auc: number[];
  conformal_coverage_pct: number;
  median_probability: number;
}

/** Everything the page renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  model: ModelConfig;
  fit: FitSummary;
  fit_model: FitModel;
  odds: OddsRecord;
  kpi: RadarKpi;
  watchlist_size: number;
  board_size: number;
  lane_total: number;
  farmable: number;
  totals: { implied_usd: number; tvl_usd: number; net_per_hour_usd: number; median_implied_usd: number; band_width_pct: number; median_probability: number };
  rows: RadarRow[];
  live: LiveRow[];
  lanes: LaneSummary[];
  all: LaneEntry[];
}

/** Build the ranked board from the fitted model: every rankable pre-token protocol, strongest first. */
/**
 * Build the ranked board. The ranked number is the EXPECTED VALUE of a launch: the fitted value if a
 * token is issued, multiplied by the fitted odds that one ever is. Both factors come from the
 * snapshot's own record; no name is consulted. The interval is the split-conformal band calibrated
 * per category on out-of-fold residuals, so its width is the error this model actually made.
 */
export function buildBoard(
  snapshot: Snapshot,
  model: FitModel,
  oddsModel: OddsModel,
  summary: FitSummary,
  cfg: ModelConfig = MODEL,
): BoardRow[] {
  const scored = snapshot.protocols
    .filter((p) => isRankable(p))
    .map((p) => {
      const pred = predict(p, snapshot.as_of, model);
      const odds = predictOdds(p, snapshot.as_of, oddsModel);
      const age = ageDays(snapshot.as_of, p.listed_at);
      const expected = clamp(Math.round(pred.value * odds.probability), 1, 100_000_000_000_000);
      const q = conformalQFor(summary.conformal, p.category);
      const plan = farmPlan(p, expected, age, cfg);
      const low = clamp(Math.round(expected * Math.exp(-q)), 1, 100_000_000_000_000);
      const high = clamp(Math.round(expected * Math.exp(q)), 1, 100_000_000_000_000);
      return { p, pred, odds, age, plan, expected, q, low, high };
    });
  scored.sort(
    (a, b) =>
      b.expected - a.expected ||
      b.pred.value - a.pred.value ||
      b.p.tvl_usd - a.p.tvl_usd ||
      (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    age_days: s.age,
    token_status: 'pre-token',
    issuance_probability: s.odds.probability,
    value_if_issued_usd: s.pred.value,
    implied_value_usd: s.expected,
    model_implied_usd: s.expected,
    interval_low_usd: s.low,
    interval_high_usd: s.high,
    band: `split-conformal ${Math.round(cfg.conformal_level * 100)}% band: x${Math.exp(s.q).toFixed(2)} up, /${Math.exp(s.q).toFixed(2)} down, calibrated on this category's out-of-fold residuals`,
    conformal_q_log: s.q,
    sigma_log: model.sigma_log,
    implied_over_tvl: Math.round((s.expected / Math.max(1, s.p.tvl_usd)) * 100) / 100,
    odds_terms: s.odds.terms,
    model: { version: MODEL_VERSION, log_value: s.pred.log_value, terms: s.pred.terms },
    farm: s.plan,
    farm_summary: s.plan.verdict,
    farm_steps: farmSteps(s.p, s.expected, s.age, s.plan),
  }));
}

/** Every protocol in the snapshot, in exactly one lane. */
export function laneEntries(snapshot: Snapshot, board: BoardRow[]): { lanes: LaneSummary[]; all: LaneEntry[] } {
  const byRank = new Map(board.map((r) => [r.slug, r]));
  const all: LaneEntry[] = snapshot.protocols.map((p) => {
    const ranked = byRank.get(p.slug);
    let lane: string;
    let reason: string | null = null;
    let value: number | null = null;
    let basis = '';
    let addressable = false;
    if (p.mcap_usd !== null && p.mcap_usd > 0) {
      lane = 'live';
      value = p.mcap_usd;
      basis = 'market cap, as the snapshot records it';
    } else if (ranked !== undefined) {
      lane = 'ranked';
      value = ranked.implied_value_usd;
      basis = 'implied value, fitted in log space and exponentiated';
      addressable = true;
    } else if (!isPreToken(p)) {
      lane = 'token-recorded';
      basis = 'a CoinGecko id or a symbol is recorded, so a token is known but no market cap is in this snapshot';
      reason = 'token recorded without a market cap: nothing to price, so it is not ranked';
    } else {
      reason = exclusionReason(p);
      lane = reason !== null && reason.startsWith('name') ? 'excluded-derivative' : 'excluded-category';
      if (reason !== null && reason.includes('release marker')) lane = 'excluded-version';
      basis = 'no token recorded, set aside before ranking';
    }
    return {
      lane,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      value_usd: value,
      basis,
      reason,
      rank: ranked === undefined ? null : ranked.rank,
      addressable,
    };
  });
  const defs: { lane: string; label: string; note: string; addressable: boolean }[] = [
    { lane: 'ranked', label: 'Ranked pre-token', note: 'no token recorded and not a derivative: priced by the fitted model and ranked on the board', addressable: true },
    { lane: 'live', label: 'Token already trading', note: 'a market cap is recorded: shown at the market\u2019s own number, never modelled', addressable: false },
    { lane: 'token-recorded', label: 'Token recorded, no market cap', note: 'a CoinGecko id or symbol but no market cap in the snapshot: nothing to price', addressable: false },
    { lane: 'excluded-category', label: 'Set aside: category', note: 'an exchange or a product of a token that trades (bridge, liquid staking, restaking)', addressable: false },
    { lane: 'excluded-version', label: 'Set aside: release marker', note: 'the name ends in V2/V3/x.y: a pool of another protocol, not a new launch', addressable: false },
    { lane: 'excluded-derivative', label: 'Set aside: derivative name', note: 'the name says wrapped, staked or restaked: a derivative of a token that trades', addressable: false },
  ];
  const lanes = defs.map((d) => ({
    lane: d.lane,
    label: d.label,
    count: all.filter((e) => e.lane === d.lane).length,
    addressable: d.addressable,
    note: d.note,
  }));
  return { lanes, all };
}

/** The live-token protocols, by market cap: the market's own valuation, not the model's. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd as number,
      change_7d: p.change_7d,
      mcap_over_tvl: Math.round(((p.mcap_usd as number) / Math.max(1, p.tvl_usd)) * 100) / 100,
    }));
}

/** Everything the page renders, from the snapshot: one fit, one board, every protocol in a lane. */
/**
 * Everything the page renders, from the snapshot: one value fit, one odds fit, one conformal
 * calibration, one board, every protocol in exactly one lane, and the KPI strip the page states.
 */
export function buildRadar(snapshot: Snapshot, cfg: ModelConfig = MODEL): { board: BoardRow[]; radar: RadarData } {
  const { model, summary } = fitValueModel(snapshot, cfg);
  const { model: oddsModel, record: oddsRecord } = fitOddsModel(snapshot, cfg);
  const board = buildBoard(snapshot, model, oddsModel, summary, cfg);
  const live = liveRows(snapshot);
  const { lanes, all } = laneEntries(snapshot, board);
  const watch = new Set(snapshot.watchlist);
  const values = board.map((r) => r.implied_value_usd).slice().sort((a, b) => a - b);
  const probs = board.map((r) => r.issuance_probability).slice().sort((a, b) => a - b);
  const medianProb = probs.length > 0 ? probs[Math.floor(probs.length / 2)]! : 0;
  const covered = snapshot.watchlist.filter((slug) => board.some((r) => r.slug === slug)).length;
  const farmable = board.filter((r) => r.farm.net_per_hour_usd > 0).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: cfg,
    fit: summary,
    fit_model: model,
    odds: oddsRecord,
    kpi: {
      snapshot_protocols: snapshot.protocols.length,
      ranked: board.length,
      accounted: all.length,
      lanes: lanes.length,
      watchlist_size: snapshot.watchlist.length,
      watchlist_covered: covered,
      live_tokens: live.length,
      farmable,
      model_version: MODEL_VERSION,
      value_r2: summary.folds.map((f) => f.r2),
      odds_auc: oddsRecord.auc_folds.map((f) => f.auc),
      conformal_coverage_pct: summary.conformal.coverage_pct,
      median_probability: round6(medianProb),
    },
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    lane_total: all.length,
    farmable,
    totals: {
      implied_usd: board.reduce((n, r) => n + r.implied_value_usd, 0),
      tvl_usd: board.reduce((n, r) => n + r.tvl_usd, 0),
      net_per_hour_usd: Math.round(board.reduce((n, r) => n + r.farm.net_per_hour_usd, 0)),
      median_implied_usd: values.length > 0 ? values[Math.floor(values.length / 2)]! : 0,
      band_width_pct: Math.round((Math.exp(2 * summary.conformal.pooled_q) - 1) * 1000) / 10,
      median_probability: round6(medianProb),
    },
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      listed_at: r.listed_at,
      age_days: r.age_days,
      issuance_probability: r.issuance_probability,
      value_if_issued_usd: r.value_if_issued_usd,
      implied_value_usd: r.implied_value_usd,
      interval_low_usd: r.interval_low_usd,
      interval_high_usd: r.interval_high_usd,
      band: r.band,
      conformal_q_log: r.conformal_q_log,
      log_value: r.model.log_value,
      terms: r.model.terms,
      odds_terms: r.odds_terms,
      implied_over_tvl: r.implied_over_tvl,
      watchlist: watch.has(r.slug),
      farm: r.farm,
      farm_summary: r.farm_summary,
      farm_steps: r.farm_steps,
    })),
    live,
    lanes,
    all,
  };
  return { board, radar };
}

// ------------------------------------------------------------------ reading and checking

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows`;
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const r of board) {
    if (!known.has(r.slug)) return `${r.slug} is not a protocol in the snapshot`;
    if (seen.has(r.slug)) return `${r.slug} appears twice`;
    seen.add(r.slug);
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const n = s.trim().length;
      if (n < 20 || n > 600) return `${r.slug} has a farm step of ${n} characters`;
    }
    if (!(r.interval_low_usd <= r.implied_value_usd && r.implied_value_usd <= r.interval_high_usd)) return `${r.slug} has a band that excludes its value`;
  }
  const missing = snapshot.watchlist.filter((s) => !seen.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  for (let i = 0; i < board.length; i++) if (board[i]!.rank !== i + 1) return `rank ${i + 1} is ${board[i]!.rank}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i}`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return 'every row shares one implied value';
  return null;
}

/** The page's whole dataset as one script: no fetch, no network, no build step. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
