# Token Radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Chyxd24/token-radar-v2/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard)
[![reward](https://make.fun/badge/token-radar-01/Chyxd24/token-radar-v2/reward.svg)](https://make.fun/bounty/token-radar-01)

A launch radar for DeFi protocols that record no token yet.

`main.ts` reads the sealed snapshot at `/input/snapshot.json`, scores every pre-token protocol with
`impliedValue()` from `lib/model.ts`, writes `/output/board.json` and the page's dataset `/output/data.js`,
copies `dashboard/` and `screenshots/` into `/output`, and writes `/output/dossier.json` with `buildDossier`
from `vendor/makefun-board.ts`.

## The value model (`impliedValue`)

```
implied_value_usd = tvl_usd
                  x 0.30          base: dollars of token value per dollar of locked TVL
                  x category     0.70 .. 1.30, how much fee flow a category's TVL throws off
                  x life         0.70 + 0.55 * min(age_days, 1460) / 1460
                  x momentum     1 + 0.40 * clamp(change_7d, -50, 150) / 100
```

`age_days` is `as_of - listed_at`: how long the protocol has run with no token. Nothing is keyed on a
protocol's name; the same function scores every row. Protocols whose token already trades are never
modelled — they appear in the page's **Live tokens** tab at the market's own market cap, kept out of the
ranked board. A page-side twin of the same arithmetic recomputes every row from its own snapshot inputs,
so the screen and the board cannot drift apart.

## Farm plans

Each row carries six steps derived from its own record — category picks the action, the first chain picks
gas cost and settlement time, TVL picks the capital, age picks the hold window. Every step names a cost
and a duration.

## The page

`dashboard/index.html`, `dashboard/app.css`, `dashboard/app.js` — vanilla DOM, no framework, no build step,
no network. Sortable columns, text + category + chain filters, watchlist-only toggle, a detail sheet per
protocol with its full derivation and plan, a formula panel, and a live-token table.

## Run it

```
MAKEFUN_OUTPUT_DIR=out node main.ts --input /input/snapshot.json
```

Node 22.18+ runs the TypeScript as it is. No dependencies, no install, no network.
