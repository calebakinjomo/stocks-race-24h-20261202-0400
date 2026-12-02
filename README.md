# SlowGrind — tokenized-stock trend bot

[![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/calebakinjomo/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/calebakinjomo/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) — a bot trading NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute on-chain bars, starting from $1,000 of paper money.

## Strategy

On 1-minute bars these pools barely move (a 1-minute standard deviation is only
~2–9 bps) while a full round trip costs ~40 bps in fees, slippage and impact.
So SlowGrind ignores minute noise entirely and only trades multi-hour trends:

- **Enter** when an asset's 60-minute return clears +100 bps *and* its 20-bar EMA
  sits above its 90-bar EMA, buying 35% of equity.
- **Pyramid** into a running trend: +12.5% of equity each time the close climbs
  another 30 bps above the last buy, up to the 50%-of-equity cap.
- **Exit in two stages** on a 40 bps trailing stop from the peak close since
  entry: sell half at the trigger, the rest on the next bar. A 120 bps hard
  stop below the entry price and an EMA cross-down also exit in full.
- **Cooldown**: 30 bars after a full exit before re-entering the same asset,
  so it can't churn back into the same whipsaw.

Long only, at most 50% of equity in one asset, fully deterministic — every
decision is a pure function of the closes seen so far. No randomness, no clock.

## Dev-window result (kit grade-local, process driver, two runs)

- Net PnL: **+$8.61** (21 trades, max drawdown 0.73%, fees $4.43)
- Both runs byte-identical action logs; per-asset: NVDAX +$8.96, TSLAX −$0.35,
  QQQX and SPYX never cleared the entry threshold on this window.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied unchanged

## License

MIT — see `LICENSE`.
