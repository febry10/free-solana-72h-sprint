# Free Solana Hourly Bars Sprint — 72h Net PnL

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/febry10/free-solana-72h-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/febry10/free-solana-72h-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

make.fun entry for **Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)** — a
`bars-replay/v1` bot trading hourly Solana bars (FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH, WIF) over a fresh 72h window, ranked by Net PnL against the
buy-and-hold baseline.

## Strategy

Cash is the default: the dev window is a falling tape (all 7 symbols down), so
the bot only buys a dip that has already started turning back up, or a clean
uptrend. Two sleeves share one position ledger (one position per symbol, max 6
open):

- **Dip sleeve (main earner):** enter when the close is ≥ 3% below its 6-bar
  high, the dip is no deeper than −12% (no waterfall), the 24h return is ≥
  −15%, AND the tape turns up (last close above the previous close, or RSI(14)
  ticking up from below 55). 25% of equity per position (the weight cap), max 4
  open. Exits: +3.5% take-profit, −6% stop, 20-bar max hold, trailing exit once
  up ≥ 5% and giving back 1.5% from the peak.
- **Trend sleeve (small, for trade flow in rising tapes):** enter on a confirmed
  uptrend — close above EMA-12, EMA-12 above EMA-26, 6h return > 1%, RSI(14)
  in [50, 70] — at 6% of equity, max 2 open. Exits: +4% take-profit, −3% stop,
  12-bar max hold, same trailing rule.

Risk: sells go out before buys and a sell's proceeds never fund a buy in the
same reply; after a stop-loss the symbol sits out 3 bars. Every order respects
the 25% weight cap, cash on hand and the minimum notional. Long only, no
leverage, fully deterministic (no clock, env reads, randomness or network).

## Dev results (local grade, 136 hourly bars, $10,000 capital)

See `BUILD-STATE.md` in the parent workspace for the sweep table. Final variant:
Net PnL **+$383.81** (+3.84%), max drawdown 1.12%, 25 trades, win rate 30.8%,
90% bootstrap interval +$155.85 to +$608.64 (entirely positive) — vs
buy-and-hold −$869.34 on the same window.

## Files

- `main.ts` — the strategy (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
- `LICENSE` — MIT
- `.makefun/owner.json` — payout-wallet claim file
