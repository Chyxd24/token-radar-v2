# Token Radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Chyxd24/token-radar-v2/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard)
[![reward](https://make.fun/badge/token-radar-01/Chyxd24/token-radar-v2/reward.svg)](https://make.fun/bounty/token-radar-01)

A launch radar for DeFi protocols that record no token yet. `main.ts` reads the sealed snapshot at
`/input/snapshot.json`, fits two models plus a conformal calibration on it, writes `/output/board.json`
and the page's dataset `/output/data.js`, copies `dashboard/` and `screenshots/` into `/output`, and
writes `/output/dossier.json` with `buildDossier` from `vendor/makefun-board.ts`.

## Two fitted models, one calibrated interval

**Value.** `log(mcap_usd)` of the protocols whose token already trades (128 rows), regressed on
`log(tvl_usd)`, `log(age_days+1)`, the 7-day TVL change, `log(1+chains)` and one coefficient per
category, by ridge-penalised OLS (lambda 2), the normal equations solved by Gaussian elimination.
Every term group is offered to two held-out folds (every third row by slug, both directions) and
dropped when it loses out of sample. Held-out R² 0.102 / 0.079; `log_age`, `log_chains` and the
category one-hots were rejected as value features and the page says so.

**Issuance odds.** Ridge-penalised logistic regression (Newton-Raphson with a backtracking line
search on the penalised log-likelihood) of "a token is recorded" on the same features across all 758
records. This is where `age` earns its place: the odds model keeps `log_age` (+38% per doubling),
`log_tvl`, the 7-day change and `log_chains`. Held-out AUC 0.718 / 0.701 against a 54.9% base rate.
The label is the snapshot's own record, so the odds are peer frequencies, not a claim about a name.

**The ranked number** is the expected value of a launch: fitted value × fitted odds. Separately
reported on every row and in the detail sheet as `value_if_issued_usd` and `issuance_probability`.

**The interval** is split conformal: the 90% quantile of the out-of-fold absolute residuals in log
space, taken per category where at least 8 residuals exist and pooled where they do not, with the
finite-sample `ceil((n+1)*level)` index. Empirical coverage on those residuals: 91.4%.

## Farm plans sized to minimum viable capital

Each row's plan is generated from its own record — category picks the action and the stable yield,
the first chain picks gas and settlement time, age picks the hold window. The capital is
`max(size tier, minimum viable capital)`, where the minimum viable is the position at which one
window of carry plus fitted upside exactly pays the plan's gas. Plans that must be sized up say so.
Every plan states net **$/hour** and the minimum capital that makes a step worth doing.

## The page

`dashboard/index.html`, `dashboard/app.css`, `dashboard/app.js` — vanilla DOM, no framework, no build
step, no network. A KPI/integrity strip states the snapshot size, ranked rows, protocols accounted
for in lanes, watchlist coverage, farm plans priced, model version, both held-out metrics for both
models and the conformal coverage. Sortable columns, text/category/chain filters, watchlist toggle,
per-protocol detail sheet that recomputes the row's value from its own fitted terms and shows the
odds derivation and the conformal band.

## Run it

```
MAKEFUN_OUTPUT_DIR=out node main.ts --input /input/snapshot.json
```

Node 22.18+ runs the TypeScript as it is. No dependencies, no install, no network.
