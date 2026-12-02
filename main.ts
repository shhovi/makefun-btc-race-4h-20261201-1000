// Bot CBBTC untuk harness bars-replay/v1.
//
// Strategi mengikuti tren EMA 55/233: posisi inti dibangun bertahap saat
// tren naik terkonfirmasi, ditutup penuh saat tren berbalik atau stop-loss
// tersentuh, dan ritme perdagangan dijaga mendekati 24 fill per 240 bar
// melalui scalp singkat saat flat atau trim-restore saat sudah long.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 55;
const SLOW_SPAN = 233;
const SLOPE_LOOKBACK = 20;
const TREND_DOWN_MARGIN_BPS = 40;
const STOP_LOSS_BPS = 150;
const MAX_EXTENSION_BPS = 12;
const TARGET_TRADES_PER_240 = 24;
const CHURN_GAP_BARS = 8;
const SCALP_DIP_BPS = 3;
const SCALP_TAKE_BPS = 12;
const SCALP_STOP_BPS = 10;
const SCALP_MAX_HOLD_BARS = 10;
const MAX_SLIPPAGE_BPS = 100;
const BPS_DENOMINATOR = 10_000;

function createEma(span: number) {
  let seen = 0;
  let total = 0;
  let current = 0;
  const weight = 2 / (span + 1);
  return {
    get value(): number {
      return current;
    },
    update(price: number): number {
      seen += 1;
      if (seen <= span) {
        total += price;
        current = total / seen;
      } else {
        current += weight * (price - current);
      }
      return current;
    },
  };
}

const fastEma = createEma(FAST_SPAN);
const slowEma = createEma(SLOW_SPAN);
const slowTrail: number[] = [];

let barsSeen = 0;
let filledTrades = 0;
let scalpActive = false;
let scalpEntryPrice = 0;
let scalpEntryBar = 0;
let restorePending = false;
let lastChurnBar = -1_000;

await runBars({
  onBatch(state, batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }

    const symbolInfo = state.symbols.get(SYMBOL);
    const bar = batch.bars.find((candidate) => candidate.symbol === SYMBOL);
    if (symbolInfo === undefined || bar === undefined) return [];

    const close = Number(BigInt(bar.c)) / 10 ** symbolInfo.price_scale;
    barsSeen += 1;
    const fast = fastEma.update(close);
    const slow = slowEma.update(close);
    slowTrail.push(slow);

    if (state.warmingUp) return [];

    const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
    const minBuyUnits = 100n * quoteUnit;
    const stepUnits = 100n * quoteUnit;
    const churnUnits = 110n * quoteUnit;
    const churnValueFloor = 220n * quoteUnit;

    const position = state.positions.get(SYMBOL);
    const qty = position?.qty ?? 0n;
    const cost = position?.cost ?? 0n;
    const value = qty > 0n ? state.value(SYMBOL, qty) : 0n;

    // Pada 20 bar pertama belum ada titik 20 bar ke belakang, jadi acuan
    // slope memakai nilai slow paling awal yang sudah tercatat.
    const slowReferenceIndex = Math.max(0, slowTrail.length - 1 - SLOPE_LOOKBACK);
    const slowReference = slowTrail[slowReferenceIndex] ?? slow;
    const trendUp = fast > slow && close > slow && slow >= slowReference;
    const trendDown = close < slow * (1 - TREND_DOWN_MARGIN_BPS / BPS_DENOMINATOR) && fast < slow;
    const extensionBps = fast > 0 ? ((close - fast) / fast) * BPS_DENOMINATOR : Number.POSITIVE_INFINITY;
    const behindPace = (barsSeen * TARGET_TRADES_PER_240) / 240 - filledTrades;
    const exposureBelowTarget = state.equity > 0n && value * 100n < state.equity * 92n;

    const buy = (desiredUnits: bigint): OrderInput[] => {
      const amount = state.cash < desiredUnits ? state.cash : desiredUnits;
      if (amount < minBuyUnits) return [];
      return [{
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    };

    const sellAll = (): OrderInput[] => {
      scalpActive = false;
      restorePending = false;
      return [{
        side: 'sell',
        symbol: SYMBOL,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    };

    if (qty > 0n) {
      if (cost > 0n && value * 10_000n < cost * (10_000n - BigInt(STOP_LOSS_BPS))) return sellAll();
      if (trendDown) return sellAll();

      if (scalpActive) {
        if (trendUp) {
          scalpActive = false;
        } else {
          const moveBps = scalpEntryPrice > 0
            ? ((close - scalpEntryPrice) / scalpEntryPrice) * BPS_DENOMINATOR
            : 0;
          const heldBars = barsSeen - scalpEntryBar;
          if (moveBps >= SCALP_TAKE_BPS || moveBps <= -SCALP_STOP_BPS || heldBars >= SCALP_MAX_HOLD_BARS) {
            return sellAll();
          }
          return [];
        }
      }

      if (trendUp && exposureBelowTarget && extensionBps <= MAX_EXTENSION_BPS) {
        const addOrder = buy(stepUnits);
        if (addOrder.length > 0) return addOrder;
      }

      const churnReady = behindPace >= 1
        && barsSeen - lastChurnBar >= CHURN_GAP_BARS
        && value > churnValueFloor;
      if (churnReady) {
        if (!restorePending) {
          const sliceQty = (qty * churnUnits) / value;
          if (sliceQty > 0n && sliceQty < qty) {
            restorePending = true;
            lastChurnBar = barsSeen;
            return [{
              side: 'sell',
              symbol: SYMBOL,
              qty: sliceQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            }];
          }
          return [];
        }

        const restoreOrder = buy(churnUnits);
        if (restoreOrder.length > 0) {
          restorePending = false;
          lastChurnBar = barsSeen;
        }
        return restoreOrder;
      }

      return [];
    }

    scalpActive = false;
    if (trendUp) return buy(stepUnits);

    if (behindPace >= 2 && close <= fast * (1 - SCALP_DIP_BPS / BPS_DENOMINATOR)) {
      const scalpOrder = buy(churnUnits);
      if (scalpOrder.length > 0) {
        scalpActive = true;
        scalpEntryPrice = close;
        scalpEntryBar = barsSeen;
      }
      return scalpOrder;
    }

    return [];
  },
});
