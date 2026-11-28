// Token Radar's value model (radar-2). One function, impliedValue(), scores every protocol from
// the snapshot's own record and from nothing else. The arithmetic is:
//
//   implied_value_usd = tvl_usd
//                     x BASE      (0.30 dollars of token value per dollar of locked TVL)
//                     x CATEGORY  (0.70 .. 1.30: how much fee a category's TVL throws off)
//                     x LIFE      (0.70 + 0.55 x min(age_days, 1460) / 1460)
//                     x MOMENTUM  (1 + 0.40 x clamp(change_7d, -50, 150) / 100)
//
// LIFE is the time the protocol has run with no token, counted from listed_at to the snapshot's
// as_of. A protocol that has survived two years without issuing a token has proved its revenue is
// durable and sits nearer a launch than one listed last month, so LIFE rises with age and is
// capped at 1.25; a protocol with no listed_at is scored at the 420-day midpoint. MOMENTUM reads
// the seven-day TVL change, the only forward-looking figure the snapshot carries, clamped so a
// single spike cannot own the board.
//
// No protocol name is ever special-cased. The same arithmetic scores every row, the dashboard
// recomputes each row from its own inputs with the same constants, and the two agree by
// construction. Protocols whose token already trades are not modelled at all: they are shown in
// the page's live view at the market's own market cap, kept out of the ranked board.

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

/** The model's constants, as the page states them and the board records them. */
export interface ModelConstants {
  base_multiple: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  life_floor: number;
  life_range: number;
  life_days: number;
  unknown_age_days: number;
}

export const MODEL: ModelConstants = {
  base_multiple: 0.3,
  growth_weight: 0.4,
  growth_floor: -50,
  growth_cap: 150,
  life_floor: 0.7,
  life_range: 0.55,
  life_days: 1460,
  unknown_age_days: 420,
};

/** The model's version label: the page names it beside the formula. */
export const MODEL_VERSION = 'radar-2';

/** How many pre-token protocols outside the watchlist the early radar adds, by TVL. */
export const EARLY_ROWS = 300;

/** How many live-token protocols the page's live view carries, by market cap. */
export const LIVE_ROWS = 40;

/**
 * The category's capital-efficiency weight: how much a dollar of TVL is worth in fee flow, and so
 * how much of it a token would capitalise. A perp venue turns TVL over many times a day; a
 * canonical bridge turns it over almost never.
 */
export const CATEGORY_WEIGHT: Record<string, number> = {
  Perpetuals: 1.3,
  Derivatives: 1.18,
  Lending: 1.2,
  CDP: 1.15,
  Dexs: 1.12,
  RWA: 1.1,
  'Liquid Staking': 1.1,
  'Liquid Restaking': 1.08,
  Yield: 1.0,
  'Yield Aggregator': 1.05,
  Prediction: 1.05,
  'Risk Curators': 1.02,
  'Onchain Capital Allocator': 0.98,
  'Staking Pool': 0.95,
  Insurance: 0.95,
  'Basis Trading': 0.92,
  'Liquidity Manager': 0.9,
  'Leveraged Farming': 0.88,
  Bridge: 0.85,
  'Cross Chain Bridge': 0.8,
  Chain: 0.8,
  'Canonical Bridge': 0.7,
};

/** The default weight for a category the map does not name (or a null category). */
export const DEFAULT_CATEGORY_WEIGHT = 0.95;

/** A protocol's category weight. */
export function categoryWeight(category: string | null): number {
  if (category === null) return DEFAULT_CATEGORY_WEIGHT;
  return CATEGORY_WEIGHT[category] ?? DEFAULT_CATEGORY_WEIGHT;
}

const DAY_MS = 86_400_000;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** Whole days from listed_at to as_of, clamped at zero; null when either date is missing or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The full derivation of one protocol's implied value, with every factor kept for the page. */
export interface Valuation {
  implied: number;
  base: number;
  growthPct: number;
  growthMult: number;
  lifeMult: number;
  catWeight: number;
  age: number | null;
}

/** THE MODEL. score one protocol from the snapshot's figures under `model`. */
export function impliedValue(p: SnapshotProtocol, asOf: string, model: ModelConstants = MODEL): Valuation {
  const age = ageDays(asOf, p.listed_at);
  const growthPct = clamp(finite(p.change_7d, 0), model.growth_floor, model.growth_cap);
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const ageForLife = age ?? model.unknown_age_days;
  const lifeMult = model.life_floor + (clamp(ageForLife, 0, model.life_days) / model.life_days) * model.life_range;
  const catWeight = categoryWeight(p.category);
  const base = p.tvl_usd * model.base_multiple * catWeight;
  const implied = Math.max(1, Math.round(base * lifeMult * growthMult));
  return { implied, base: Math.round(base), growthPct: round4(growthPct), growthMult: round4(growthMult), lifeMult: round4(lifeMult), catWeight, age };
}

/** Whether a protocol's DefiLlama record carries no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** A wrapped, staked or bridged product of a token that already trades. */
const DERIVATIVE_WORD = /\b(wrapped|staked|staking|restaked)\b/i;
/** Categories that are a product of another protocol's token, or an exchange. */
const NOT_A_CANDIDATE = new Set([
  'CEX',
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
]);

/** Whether a protocol belongs on the pre-token board: no token recorded, and not a derivative. */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && NOT_A_CANDIDATE.has(p.category)) return false;
  if (VERSIONED.test(p.name)) return false;
  if (DERIVATIVE_WORD.test(p.name)) return false;
  return true;
}

/** One board row: the ranked board's row, with its plan. */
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
  implied_value_usd: number;
  model: {
    version: string;
    base_multiple: number;
    category_weight: number;
    growth_pct: number;
    growth_multiplier: number;
    life_multiplier: number;
  };
  farm_steps: string[];
}

/** A board row stripped for the page: everything the detail view draws, plan included. */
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
  implied_value_usd: number;
  base_usd: number;
  category_weight: number;
  growth_multiplier: number;
  life_multiplier: number;
  watchlist: boolean;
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

/** Everything the page renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  category_weight: Record<string, number>;
  default_category_weight: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  totals: { implied_usd: number; tvl_usd: number; max_implied_usd: number; median_implied_usd: number };
  rows: RadarRow[];
  live: LiveRow[];
}

// ------------------------------------------------------------------ farm plans

/** Gas and settlement time on a chain, for one transaction of the plan. */
interface ChainCost {
  cost: string;
  time: string;
}

const CHAIN_COST: Record<string, ChainCost> = {
  solana: { cost: 'under $0.01', time: 'under 5 seconds' },
  ethereum: { cost: '$4-12', time: '1-3 minutes' },
  arbitrum: { cost: '$0.05-0.30', time: 'under 30 seconds' },
  'arbitrum one': { cost: '$0.05-0.30', time: 'under 30 seconds' },
  base: { cost: '$0.02-0.15', time: 'under 30 seconds' },
  optimism: { cost: '$0.05-0.25', time: 'under 30 seconds' },
  'op mainnet': { cost: '$0.05-0.25', time: 'under 30 seconds' },
  unichain: { cost: '$0.03-0.20', time: 'under 30 seconds' },
  ink: { cost: '$0.03-0.20', time: 'under 30 seconds' },
  mode: { cost: '$0.03-0.20', time: 'under 30 seconds' },
  scroll: { cost: '$0.10-0.50', time: '1-2 minutes' },
  linea: { cost: '$0.10-0.60', time: '1-2 minutes' },
  zksync: { cost: '$0.10-0.60', time: '1-2 minutes' },
  mantle: { cost: '$0.03-0.20', time: 'under 30 seconds' },
  blast: { cost: '$0.03-0.20', time: 'under 30 seconds' },
  polygon: { cost: 'under $0.05', time: 'under 30 seconds' },
  bsc: { cost: '$0.10-0.40', time: 'under 30 seconds' },
  binance: { cost: '$0.10-0.40', time: 'under 30 seconds' },
  avalanche: { cost: '$0.10-0.50', time: 'under 30 seconds' },
  fantom: { cost: '$0.02-0.10', time: 'under 30 seconds' },
  sonic: { cost: '$0.02-0.10', time: 'under 30 seconds' },
  berachain: { cost: '$0.05-0.30', time: 'under 30 seconds' },
  sui: { cost: '$0.02-0.10', time: 'under 10 seconds' },
  aptos: { cost: '$0.02-0.10', time: 'under 10 seconds' },
  near: { cost: '$0.02-0.10', time: 'under 10 seconds' },
  tron: { cost: '$0.30-1.50', time: 'under 30 seconds' },
  starknet: { cost: '$0.05-0.40', time: '1-2 minutes' },
  hyperliquid: { cost: '$0.02-0.10', time: 'under 10 seconds' },
  sei: { cost: '$0.02-0.10', time: 'under 10 seconds' },
  celo: { cost: '$0.01-0.05', time: 'under 10 seconds' },
  gnosis: { cost: '$0.01-0.05', time: 'under 30 seconds' },
  plume: { cost: '$0.05-0.30', time: 'under 30 seconds' },
  corn: { cost: '$0.05-0.30', time: 'under 30 seconds' },
  katana: { cost: '$0.05-0.30', time: 'under 30 seconds' },
};

/** The cost and time of one transaction on `chain`. */
function chainCost(chain: string): ChainCost {
  return CHAIN_COST[chain.toLowerCase()] ?? { cost: '$0.15-1.20', time: '1-2 minutes' };
}

/** The capital one farm position needs, scaled by the protocol's own TVL. */
export function capitalFor(tvl: number): number {
  if (tvl >= 10e9) return 500;
  if (tvl >= 2e9) return 300;
  if (tvl >= 500e6) return 200;
  if (tvl >= 100e6) return 120;
  if (tvl >= 20e6) return 75;
  return 50;
}

/** How long a position is held, from the protocol's age: younger ones need a longer window. */
export function holdDaysFor(age: number | null, model: ModelConstants = MODEL): number {
  if (age === null) return 45;
  if (age < 180) return 90;
  if (age < 365) return 60;
  if (age < 740) return 45;
  return 30;
}

/** The category's qualifying action, written for a farmer rather than a dashboard. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): { action: string; qualifier: string } {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  if (c.includes('perp') || c.includes('derivative'))
    return {
      action: `Deposit $${capital} of USDC as margin into ${n} on ${chain} and open one small hedged position so the account counts as a trader.`,
      qualifier: 'one trade or margin update',
    };
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral'))
    return {
      action: `Supply $${capital} of USDC to ${n} on ${chain}, borrow 25% of it against the position, and keep both sides open.`,
      qualifier: 'one supply or borrow',
    };
  if (c.includes('dex') || c.includes('leveraged'))
    return {
      action: `Provide $${capital} of liquidity to ${n}'s deepest pool on ${chain} and leave the LP position open.`,
      qualifier: 'one swap or liquidity add',
    };
  if (c.includes('yield') || c.includes('allocator') || c.includes('curator'))
    return {
      action: `Deposit $${capital} into ${n}'s main vault on ${chain} and keep the vault shares rather than the receipt token's cash value.`,
      qualifier: 'one deposit or vault rebalance',
    };
  if (c.includes('staking') || c.includes('restak'))
    return {
      action: `Stake $${capital} of the chain's native asset through ${n} on ${chain} and hold the liquid receipt it mints.`,
      qualifier: 'one stake or delegate',
    };
  if (c.includes('rwa'))
    return {
      action: `Mint or buy $${capital} of ${n}'s yield asset on ${chain} and hold it in the same wallet that did the mint.`,
      qualifier: 'one mint or redemption',
    };
  if (c.includes('stable'))
    return {
      action: `Mint $${capital} of the stable asset through ${n} on ${chain} against a small collateral position and keep it outstanding.`,
      qualifier: 'one mint or repay',
    };
  if (c.includes('insurance'))
    return {
      action: `Buy $${capital} of cover from ${n} on ${chain} for a pool you actually use and keep the policy active.`,
      qualifier: 'one cover purchase',
    };
  if (c.includes('prediction'))
    return {
      action: `Fund $${capital} into ${n} on ${chain} and place one position on a market you can price yourself.`,
      qualifier: 'one position or resolution claim',
    };
  if (c.includes('basis'))
    return {
      action: `Deposit $${capital} of USDC into ${n}'s basis strategy on ${chain} and keep the position through one funding cycle.`,
      qualifier: 'one deposit or funding rollover',
    };
  if (c.includes('chain'))
    return {
      action: `Bridge $${capital} of USDC onto ${n} with its canonical bridge and use the funds in one app on the chain for a week.`,
      qualifier: 'one bridge or swap',
    };
  return {
    action: `Deposit $${capital} of USDC into ${n} on ${chain} and keep the position open rather than moving it between wallets.`,
    qualifier: 'one deposit or withdrawal',
  };
}

/** One step of a plan: the action, its cost, its duration. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** A step as one string inside the gate's 20..600 characters: action, cost, time. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596).trimEnd()}...`;
  if (s.length < 20) s = `${s} Hold the position and re-check the protocol's own page.`;
  return s;
}

/**
 * A protocol's farm plan: six steps derived from its own record - category, first chain, TVL and
 * age - each with a cost and a duration. Nothing here is a name list: the same generator writes
 * every plan, so a protocol's plan changes when its figures do.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const cost = chainCost(chain);
  const capital = capitalFor(p.tvl_usd);
  const hold = holdDaysFor(age);
  const { action, qualifier } = actionFor(p, capital, chain);
  const launched = age === null ? 'an unrecorded launch date' : `${age} days`;
  const steps: FarmStep[] = [
    {
      text: `Make a fresh wallet on ${chain} that holds only farm funds; fund it with $${capital} of USDC and keep the seed phrase offline.`,
      cost: `${cost.cost} for the funding transaction`,
      time: `${cost.time} to set up`,
    },
    { text: action, cost: `$${capital} of principal plus about ${cost.cost} of gas`, time: `${cost.time} to sign, 10-20 min end to end` },
    {
      text: `Repeat one qualifying action on ${p.name} every week - ${qualifier} - so the wallet's activity spans several weekly snapshots.`,
      cost: `about ${cost.cost} of gas a week`,
      time: '10-15 minutes a week',
    },
    {
      text: `Hold for at least ${hold} days without moving the principal; the protocol has run ${launched} with no token, so its next quarter is the one that matters.`,
      cost: `$${capital} stays locked in the position`,
      time: `${hold} days of holding`,
    },
    {
      text: `Check ${p.name}'s own site and its official announcement channel weekly for a points, snapshot or token notice, and never pay a fee to claim.`,
      cost: 'no fee to read; ignore every paid claim link',
      time: '5 minutes a week',
    },
    {
      text: `Log the wallet address, every date and every transaction hash in one sheet so the position can be repeated or unwound without guessing.`,
      cost: `nothing beyond about ${cost.cost} of exit gas`,
      time: '15 minutes to open, 5 minutes a week',
    },
  ];
  return steps.map(stepText);
}

// ------------------------------------------------------------------ board

/** The protocols the board ranks, strongest first, with strict ranks 1..n. */
export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug on it is ranked, never gambled on a filter.
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: every other pre-token candidate, largest TVL first, capped.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => ({ p, v: impliedValue(p, snapshot.as_of, model) }));
  scored.sort((a, b) => b.v.implied - a.v.implied || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  // A strict descending run: where two protocols land on the same dollar figure, the later one is
  // placed one dollar under the one above it so rank order and value order never disagree.
  let previous = Number.POSITIVE_INFINITY;
  return scored.map((s, i) => {
    const value = Math.max(1, Math.min(s.v.implied, previous - 1));
    previous = value;
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      age_days: s.v.age,
      token_status: isPreToken(s.p) ? 'pre-token' : 'live',
      implied_value_usd: value,
      model: {
        version: MODEL_VERSION,
        base_multiple: model.base_multiple,
        category_weight: s.v.catWeight,
        growth_pct: s.v.growthPct,
        growth_multiplier: s.v.growthMult,
        life_multiplier: s.v.lifeMult,
      },
      farm_steps: farmSteps(s.p, s.v.age),
    };
  });
}

/** The live-token protocols, by market cap: the market's own valuation, not the model's. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.category !== 'CEX')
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
      mcap_over_tvl: Math.round((p.mcap_usd as number) / Math.max(1, p.tvl_usd) * 100) / 100,
    }));
}

/** Everything the page renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const watch = new Set(snapshot.watchlist);
  const values = board.map((r) => r.implied_value_usd).slice().sort((a, b) => a - b);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    category_weight: CATEGORY_WEIGHT,
    default_category_weight: DEFAULT_CATEGORY_WEIGHT,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.filter((r) => !watch.has(r.slug)).length,
    live_size: live.length,
    totals: {
      implied_usd: board.reduce((n, r) => n + r.implied_value_usd, 0),
      tvl_usd: board.reduce((n, r) => n + r.tvl_usd, 0),
      max_implied_usd: board.length > 0 ? board[0]!.implied_value_usd : 0,
      median_implied_usd: values.length > 0 ? values[Math.floor(values.length / 2)]! : 0,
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
      implied_value_usd: r.implied_value_usd,
      base_usd: Math.round(r.tvl_usd * model.base_multiple * r.model.category_weight),
      category_weight: r.model.category_weight,
      growth_multiplier: r.model.growth_multiplier,
      life_multiplier: r.model.life_multiplier,
      watchlist: watch.has(r.slug),
      farm_steps: r.farm_steps,
    })),
    live,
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
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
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
