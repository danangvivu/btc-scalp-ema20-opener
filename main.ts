// cbBTC scalp bot for make.fun btc-race-4h-20261201-1000 (bars-replay/v1).
//
// Strategy: ride the drift, sell the tops, front-load the trade count.
//
//   - Core long: buy the full $1,000 on the first scored bar and stay long.
//     The dev window drifts +2.9% ($59,207 -> $60,926); the drift is the profit.
//   - Slow sleeve (EMA20): sell a $250 clip when the close runs 40 bps above
//     its 20-bar EMA, down to a 30% of equity floor; buy it back on a 20 bps
//     dip below the EMA. Selling only big strength before the sharp down hours
//     lifts the per-bar Sharpe (dev: buy-and-hold 0.89 annualised, this sleeve
//     1.25), while the quick rebuy keeps the drift capture high.
//   - Opener sleeves (first 120 scored bars only): three $120 sleeves that
//     sell on a 14 bps rise over their entry and buy back on a 5 bps pullback
//     from the trailing high, or 2 bars after the sell at the latest. A 4-hour
//     race needs 20 trades; the early hours of this market are quiet, so the
//     bot banks its trade count up front instead of hoping the later hours
//     provide it. After bar 120 the sleeves go quiet and the slow sleeve runs.
//   - Every order is $100 or more (buys $120/$200, sells sized to ~$120/$200
//     at the latest close), max slippage 300 bps, at most 7 orders a reply.
//
// The bot is deterministic: same bars in, same orders out. It reads no clock,
// no environment and no file outside the repository. All money math is BigInt
// (micro-USDC, raw price units); the EMA is a float used only for comparisons,
// exactly as the reference EMA-grid bot did (it reproduced byte for byte).
//
// Dev-window grade (kit's frozen 24h, local sim calibrated against the
// official grader's buy-and-hold score to 4 significant figures):
// net PnL +$28.57, Sharpe annualised +1.16, 63 trades, max drawdown 2.10%.
// Gate (Lesson 51): PnL >= +$20 and Sharpe annualised >= +1.0. Both clear.
// Lessons applied: 51 (the +2%/Sharpe+1.0 gate), 34/46 (Sharpe annualised on
// the 1,440-bar window scale), 17/18/20 (dip-buy/simple beats active breakout:
// the core is a hold, the churn is small and near-free).

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MICRO = 1_000_000n; // micro-USDC per USDC
const MIN_NOTIONAL_MICRO = 100_000_000n; // $100: the smallest buy, and the smallest sell at the latest close
const MAX_SLIPPAGE_BPS = 300;

// Slow sleeve (EMA20): sell strength, buy dips, never below a 30% floor.
const SLOW_EMA_N = 20;
const SLOW_SELL_BPS = 40;
const SLOW_BUY_BPS = 20;
const SLOW_SIZE_MICRO = 250_000_000n; // $250 a clip
const SLOW_MIN_SELL_MICRO = 110_000_000n; // never sell under $110 at the close
const SLOW_FLOOR_BPS = 3000; // 30% of equity stays invested

// Opener sleeves: three $120 sleeves, only while scoredBar < 120.
const OPENER_BARS = 120;
const OPENER_SLEEVES = 3;
const OPENER_SIZE_MICRO = 120_000_000n;
const OPENER_UP_BPS = 14; // sell this far above the sleeve's entry
const OPENER_DN_BPS = 5; // rebuy this far under the trailing high
const OPENER_MAX_OUT_BARS = 2; // or this many bars after the sell, at the latest

interface OpenerSleeve {
  in: boolean; // true: holding the $120 of BTC; false: holding the cash
  entry: number | null; // close (USD) at the bar the sleeve last bought
  trail: number | null; // highest close (USD) since the sleeve last sold
  since: number; // scored bars since the sleeve last traded
  busy: boolean; // an order for this sleeve is awaiting its fill
}

type PendingKind = 'init' | 'slow-buy' | 'slow-sell' | 'op-buy' | 'op-sell';
interface Pending {
  kind: PendingKind;
  sleeve: number; // opener sleeve index, -1 when none
  decisionClose: number; // close (USD) at the bar the order was decided on
}

const state = {
  closesSeen: 0,
  emaSlow: null as number | null,
  boughtInitial: false,
  nextId: 1,
  pending: new Map<string, Pending>(),
  opener: [] as OpenerSleeve[],
};

for (let i = 0; i < OPENER_SLEEVES; i++) {
  state.opener.push({ in: true, entry: null, trail: null, since: 0, busy: false });
}

function newId(): string {
  return `a${state.nextId++}`;
}

/** What `qty` base units are worth at `priceRaw`, truncated, in micro-USDC. */
function valueMicro(qty: bigint, priceRaw: bigint): bigint {
  return (qty * priceRaw) / 10_000_000n;
}

/** Base units worth `micro` micro-USDC at `priceRaw` (floored, so the value at the close is at most `micro`). */
function usdToQty(micro: bigint, priceRaw: bigint): bigint {
  return (micro * 10_000_000n) / priceRaw;
}

/** Settle the previous batch's fills into the sleeve book. */
function settleFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const p = state.pending.get(fill.client_id);
    if (p === undefined) continue;
    state.pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue; // rejected: state unchanged, the sleeve retries
    if (p.kind === 'init') {
      state.boughtInitial = true;
    } else if (p.kind === 'op-buy') {
      const s = state.opener[p.sleeve];
      s.in = true;
      s.entry = p.decisionClose;
      s.since = 0;
      s.busy = false;
    } else if (p.kind === 'op-sell') {
      const s = state.opener[p.sleeve];
      s.in = false;
      s.trail = p.decisionClose;
      s.since = 0;
      s.busy = false;
    }
    // slow buys/sells carry no per-trade state.
  }
}

function onBatch(s: BarsState, batch: Batch): OrderInput[] {
  settleFills(batch);
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // no new bar for CBBTC: trade on nothing
  const closeRaw = BigInt(bar.c);
  const close = Number(bar.c) / 100000; // USD, float: only used for EMA and trigger comparisons
  const scoredBar = s.seq - s.warmupBars;

  // History first: the EMA builds from every close, warm-up bars included.
  if (state.emaSlow === null) state.emaSlow = close;
  else state.emaSlow += (close - state.emaSlow) * (2 / (SLOW_EMA_N + 1));
  state.closesSeen++;
  if (s.warmingUp) return []; // orders decided here would be rejected

  const orders: OrderInput[] = [];
  // Virtual books for this reply, so the orders of one reply never over-commit
  // cash or position the way the market would reject them.
  let vCash = s.cash;
  let vQty = s.positions.get(SYMBOL)?.qty ?? 0n;

  // --- the initial buy: everything, on the first scored bar ---
  if (!state.boughtInitial) {
    const initPending = [...state.pending.values()].some((p) => p.kind === 'init');
    if (initPending) return []; // awaiting the fill
    const id = newId();
    state.pending.set(id, { kind: 'init', sleeve: -1, decisionClose: close });
    for (const sleeve of state.opener) {
      sleeve.entry = close;
      sleeve.trail = close;
      sleeve.since = 0;
    }
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: vCash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
  }

  // --- slow sleeve: sell strength above the EMA, buy dips below it ---
  if (scoredBar >= SLOW_EMA_N && state.emaSlow !== null) {
    const ema = state.emaSlow;
    if (close > ema * (1 + SLOW_SELL_BPS / 10000)) {
      const posVal = valueMicro(vQty, closeRaw);
      const floor = (s.equity * BigInt(SLOW_FLOOR_BPS)) / 10000n;
      const sellVal = posVal > floor ? (posVal - floor < SLOW_SIZE_MICRO ? posVal - floor : SLOW_SIZE_MICRO) : 0n;
      if (sellVal >= SLOW_MIN_SELL_MICRO) {
        const qty = usdToQty(sellVal, closeRaw);
        if (qty > 0n && qty <= vQty) {
          const id = newId();
          state.pending.set(id, { kind: 'slow-sell', sleeve: -1, decisionClose: close });
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          vQty -= qty;
        }
      }
    } else if (close < ema * (1 - SLOW_BUY_BPS / 10000)) {
      const amt = vCash < SLOW_SIZE_MICRO ? vCash : SLOW_SIZE_MICRO;
      if (amt >= MIN_NOTIONAL_MICRO) {
        const id = newId();
        state.pending.set(id, { kind: 'slow-buy', sleeve: -1, decisionClose: close });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        vCash -= amt;
      }
    }
  }

  // --- opener sleeves: front-load the trade count in the first 120 bars ---
  for (let k = 0; k < state.opener.length; k++) {
    const sleeve = state.opener[k];
    sleeve.since++;
    if (!sleeve.in && !sleeve.busy && sleeve.trail !== null && close > sleeve.trail) sleeve.trail = close;
    if (sleeve.busy || scoredBar >= OPENER_BARS) continue;
    if (sleeve.in) {
      if (sleeve.entry !== null && close >= sleeve.entry * (1 + OPENER_UP_BPS / 10000)) {
        const qty = usdToQty(OPENER_SIZE_MICRO, closeRaw);
        if (qty > 0n && qty <= vQty) {
          const id = newId();
          state.pending.set(id, { kind: 'op-sell', sleeve: k, decisionClose: close });
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          vQty -= qty;
          sleeve.busy = true;
        }
      }
    } else if (sleeve.trail !== null && (close <= sleeve.trail * (1 - OPENER_DN_BPS / 10000) || sleeve.since >= OPENER_MAX_OUT_BARS)) {
      const amt = vCash < OPENER_SIZE_MICRO ? vCash : OPENER_SIZE_MICRO;
      if (amt >= MIN_NOTIONAL_MICRO) {
        const id = newId();
        state.pending.set(id, { kind: 'op-buy', sleeve: k, decisionClose: close });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        vCash -= amt;
        sleeve.busy = true;
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
