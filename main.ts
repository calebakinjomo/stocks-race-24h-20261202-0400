// SlowGrind — a slow trend-following bot for tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea: on 1-minute bars these pools barely move (a 1-minute standard deviation
// is only ~2-9 bps), while a full round trip costs ~40 bps. So the bot ignores
// minute noise entirely and only trades multi-hour trends: it enters when an
// asset's 60-minute return clears +100 bps with its fast EMA above its slow EMA,
// pyramids into the trend in 12.5%-of-equity adds as it keeps climbing, and
// exits in two stages on a 40 bps trailing stop from the peak close. A 30-bar
// cooldown after a full exit keeps it from churning back into the same whipsaw.
// Long only, at most 50% of equity in one asset, deterministic: every decision
// is a pure function of the closes seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tuned constants (bps unless noted) ------------------------------------
const LOOKBACK = 60; // minutes for the momentum return
const ENTRY_BPS = 100; // 60-minute return needed to enter
const TRAIL_BPS = 40; // trailing stop from the peak close since entry
const HARD_STOP_BPS = 120; // hard stop below the entry fill price
const ENTRY_FRAC_NUM = 7n; // entry size: 7/20 (35%) of equity
const ENTRY_FRAC_DEN = 20n;
const ADD_FRAC_NUM = 1n; // pyramid add size: 1/8 of equity
const ADD_FRAC_DEN = 8n;
const PYRAMID_BPS = 30; // add when the close is this far above the last buy
const MAX_ADDS = 2; // at most two adds: 25% + 12.5% + 12.5% = 50% cap
const EMA_FAST = 20;
const EMA_SLOW = 90;
const COOLDOWN_BARS = 30;
const MAX_SLIPPAGE_BPS = 150;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

interface AssetState {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  peak: number; // highest close since entry (raw price units)
  entryPx: number; // first buy fill price (raw price units)
  lastBuyPx: number; // most recent buy fill price
  adds: number;
  staged: boolean; // half sold on the trailing stop; rest goes next bar
  coolUntil: number; // seq before which no re-entry
}

function newAssetState(): AssetState {
  return {
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    peak: 0,
    entryPx: 0,
    lastBuyPx: 0,
    adds: 0,
    staged: false,
    coolUntil: -1,
  };
}

const assets = new Map<string, AssetState>();

function assetState(symbol: string): AssetState {
  let a = assets.get(symbol);
  if (a === undefined) {
    a = newAssetState();
    assets.set(symbol, a);
  }
  return a;
}

function bpsMove(from: number, to: number): number {
  return ((to / from) - 1) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];

    // Fold in the fills of the orders decided on the previous batch so the
    // entry/add prices we track are the prices actually paid.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.side !== 'buy') continue;
      const a = assetState(fill.symbol);
      const px = Number(fill.price);
      if (a.entryPx === 0) {
        a.entryPx = px;
        a.peak = px;
        a.adds = 0;
        a.staged = false;
      } else {
        a.adds += 1;
      }
      a.lastBuyPx = px;
    }

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      const a = assetState(symbol);
      const close = Number(bar.c);
      if (!(close > 0)) continue; // corrupt/empty bar (zero or non-numeric close):
      // it must not reach the indicators — a zero close would drag both EMAs
      // toward 0 and make bpsMove divide by zero (ret60 = Infinity), which
      // could trigger a spurious entry. The bar is dropped and the symbol's
      // state is left exactly as it was for that minute.
      a.closes.push(close);
      if (a.closes.length === 1) {
        a.emaFast = close;
        a.emaSlow = close;
      } else {
        const af = 2 / (EMA_FAST + 1);
        const asl = 2 / (EMA_SLOW + 1);
        a.emaFast = close * af + a.emaFast * (1 - af);
        a.emaSlow = close * asl + a.emaSlow * (1 - asl);
      }
      if (a.closes.length < LOOKBACK + 1) continue;

      const held = state.positions.get(symbol);
      const qty = held === undefined ? 0n : held.qty;
      const ret60 = bpsMove(a.closes[a.closes.length - LOOKBACK - 1], close);

      if (qty > 0n) {
        if (a.entryPx === 0) continue; // position predates our fills; wait it out
        a.peak = Math.max(a.peak, close);
        const trailHit = bpsMove(close, a.peak) >= TRAIL_BPS;
        const hardHit = bpsMove(close, a.entryPx) >= HARD_STOP_BPS;
        const emaExit = a.emaFast < a.emaSlow;
        if (a.staged) {
          // Second half of a staged exit: sell everything left, next bar.
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.coolUntil = state.seq + COOLDOWN_BARS;
        } else if (trailHit) {
          // First stage: sell half now; the rest follows on the next bar.
          const half = qty / 2n;
          if (half > 0n) {
            orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.staged = true;
          } else {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.coolUntil = state.seq + COOLDOWN_BARS;
          }
        } else if (hardHit || emaExit) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.coolUntil = state.seq + COOLDOWN_BARS;
          a.staged = false;
        } else if (
          a.adds < MAX_ADDS &&
          a.lastBuyPx > 0 &&
          bpsMove(a.lastBuyPx, close) >= PYRAMID_BPS &&
          ret60 >= ENTRY_BPS
        ) {
          // Trend still strong and climbing: pyramid one more slice.
          const room = state.weightRoom(symbol);
          let spend = (state.equity * ADD_FRAC_NUM) / ADD_FRAC_DEN;
          if (spend > room) spend = room;
          if (spend > state.cash) spend = state.cash;
          if (spend >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      } else {
        if (a.entryPx !== 0) {
          // Position fully gone (sold or flattened): clear entry tracking.
          a.entryPx = 0;
          a.staged = false;
          a.adds = 0;
        }
        if (state.seq < a.coolUntil) continue;
        if (ret60 >= ENTRY_BPS && a.emaFast > a.emaSlow) {
          const room = state.weightRoom(symbol);
          let spend = (state.equity * ENTRY_FRAC_NUM) / ENTRY_FRAC_DEN;
          if (spend > room) spend = room;
          if (spend > state.cash) spend = state.cash;
          if (spend >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }

    // Buys in one reply may spend at most the cash held when deciding.
    let buyTotal = 0n;
    for (const o of orders) {
      if (o.side === 'buy') buyTotal += BigInt(o.notional_quote_units);
    }
    if (buyTotal > state.cash && buyTotal > 0n) {
      const cash = state.cash > 0n ? state.cash : 0n;
      for (const o of orders) {
        if (o.side === 'buy') {
          o.notional_quote_units = (BigInt(o.notional_quote_units) * cash) / buyTotal;
        }
      }
    }
    return orders;
  },
});
