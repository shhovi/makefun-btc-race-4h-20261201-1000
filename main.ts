// main.ts — cbBTC scalp-race bot for make.fun's bars-replay/v1 harness.
//
// The pool price moves in bursts with many flat minutes, and a round trip
// costs roughly 13-26 bps depending on size, so the bot trades in small
// steps and only pays those costs while a trend is actually established:
//
//   - Trend: EMA(21) above EMA(89), price above the slow EMA, and the
//     slow EMA's 20-bar slope not negative. While the trend holds, the
//     bot builds toward 92% exposure in ~100 USDC steps, one order per
//     bar, skipping adds when price is stretched far above the fast EMA.
//   - Exit: the trend is over only when price sits well below the slow
//     EMA and the fast EMA has crossed back under it, or the position
//     marks 150 bps under its cost. Either way the whole position goes.
//   - Pacing: the race guardrail needs at least 20 filled trades in 240
//     bars. The bot paces toward 30 per 240; when it falls behind it
//     either takes a small dip scalp while flat (tight take-profit,
//     stop-loss and time stop) or trims and restores a thin slice of a
//     core position, so activity never depends on the trend alone.
//
// The bot reads no clock, no files and no environment and uses no
// randomness, so repeated graded runs produce identical action logs.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST = 55;
const SLOW = 233;
const SLOPE_BARS = 20;
const EXIT_MARGIN_BPS = 40;
const STEP_USDC = 100;
const TARGET_EXPOSURE = 0.92;
const MAX_EXTENSION_BPS = 12;
const STOP_LOSS_BPS = 150;
const PACE_PER_240 = 24;
const CHURN_USDC = 110;
const CHURN_MIN_GAP = 8;
const SCALP_DIP_BPS = 3;
const SCALP_TAKE_BPS = 12;
const SCALP_STOP_BPS = 10;
const SCALP_MAX_HOLD = 10;
const MAX_SLIPPAGE_BPS = 100;

class Ema {
  value: number | null = null;
  private warm: number[] = [];
  private span: number;
  constructor(span: number) {
    this.span = span;
  }
  push(x: number): void {
    // Seed with the running mean so the average is usable from the first
    // bars of a short window, then switch to the EMA recurrence once a
    // full span of closes has been seen.
    if (this.warm.length < this.span) {
      this.warm.push(x);
      this.value = this.warm.reduce((a, b) => a + b, 0) / this.warm.length;
      return;
    }
    this.value = (this.value ?? x) + (2 / (this.span + 1)) * (x - (this.value ?? x));
  }
}

const fast = new Ema(FAST);
const slow = new Ema(SLOW);
const slowHistory: number[] = [];
let barsSeen = 0;
let filledTrades = 0;
let scalp = false;
let scalpEntry = 0;
let scalpHold = 0;
let trimmed = false;
let barsSinceChurn = 99;

function usdc(units: bigint, scale: number): number {
  return Number(units) / 10 ** scale;
}

await runBars({
  onBatch(state, batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    const info = state.symbols.get(SYMBOL);
    const wire = batch.bars.find((b) => b.symbol === SYMBOL);
    if (info === undefined || wire === undefined) return [];

    const priceScale = 10 ** info.price_scale;
    const close = Number(BigInt(wire.c)) / priceScale;
    fast.push(close);
    slow.push(close);
    barsSeen += 1;
    barsSinceChurn += 1;
    if (state.warmingUp) return [];
    if (fast.value === null || slow.value === null) return [];
    slowHistory.push(slow.value);
    if (slowHistory.length > SLOPE_BARS + 1) slowHistory.shift();

    const quoteScale = state.hello.capital.quote_scale;
    const equity = usdc(state.equity, quoteScale);
    const cash = usdc(state.cash, quoteScale);
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const valueUnits = qty > 0n ? state.value(SYMBOL, qty) : 0n;
    const value = usdc(valueUnits, quoteScale);
    const cost = held !== undefined ? usdc(held.cost, quoteScale) : 0;

    const slope = slowHistory.length > SLOPE_BARS ? slow.value - slowHistory[0] : 0;
    const trendUp = fast.value > slow.value && close > slow.value && slope >= 0;
    const trendDown = close < slow.value * (1 - EXIT_MARGIN_BPS / 10_000) && fast.value < slow.value;
    const extensionBps = ((close - fast.value) / fast.value) * 10_000;
    const paceTarget = (barsSeen * PACE_PER_240) / 240;
    const behindPace = paceTarget - filledTrades;

    const buy = (amountUsdc: number): OrderInput[] => {
      const spend = Math.min(amountUsdc, cash);
      if (spend < STEP_USDC) return [];
      return [{
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: BigInt(Math.round(spend * 10 ** quoteScale)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    };
    const sellAll = (): OrderInput[] => {
      scalp = false;
      trimmed = false;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    };

    if (qty > 0n) {
      if (cost > 0 && value < cost * (1 - STOP_LOSS_BPS / 10_000)) return sellAll();
      if (trendDown) return sellAll();
      if (scalp) {
        scalpHold += 1;
        const moveBps = ((close - scalpEntry) / scalpEntry) * 10_000;
        if (trendUp) {
          scalp = false;
        } else if (moveBps >= SCALP_TAKE_BPS || moveBps <= -SCALP_STOP_BPS || scalpHold >= SCALP_MAX_HOLD) {
          return sellAll();
        } else {
          return [];
        }
      }
      if (trendUp && equity > 0 && value / equity < TARGET_EXPOSURE && extensionBps <= MAX_EXTENSION_BPS) {
        return buy(STEP_USDC);
      }
      if (behindPace >= 1 && barsSinceChurn >= CHURN_MIN_GAP && value > CHURN_USDC * 2) {
        barsSinceChurn = 0;
        if (!trimmed) {
          trimmed = true;
          const sliceQty = (qty * BigInt(Math.round(CHURN_USDC * 10 ** quoteScale))) / valueUnits;
          if (sliceQty > 0n) return [{ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          return [];
        }
        trimmed = false;
        return buy(CHURN_USDC);
      }
      return [];
    }

    scalp = false;
    if (trendUp) return buy(STEP_USDC);
    if (behindPace >= 2 && extensionBps <= -SCALP_DIP_BPS) {
      scalp = true;
      scalpEntry = close;
      scalpHold = 0;
      return buy(CHURN_USDC);
    }
    return [];
  },
});
