// Free Solana Hourly Bars Sprint — 72h Net PnL
// Strategy: confirmed dip-buying (main sleeve) + small confirmed-trend sleeve.
// The dev window is a falling tape (all 7 symbols down), so the default is cash:
// we only buy a dip that has already started turning back up, or a clean uptrend.
// Long only, no leverage, deterministic (no clock, env, randomness or network).
//
// Sleeves (one position per symbol, max 6 open total):
//   DIP   — close >= 3% below its 6-bar high, dip not deeper than -12% (no
//           waterfall), 24h return >= -15%, AND the tape turns up (last close
//           above the previous close, or RSI(14) ticking up from below 55).
//           Size 25% of equity (the weight cap), max 4 open.
//           Exit: +3.5% take-profit, -6% stop, 20-bar max hold, trailing exit
//           once up >= 5% and giving back 1.5% from the peak.
//   TREND — confirmed uptrend: close above EMA-12, EMA-12 above EMA-26,
//           6h return > 1%, RSI(14) in [50, 70]. Size 6% of equity, max 2 open.
//           Exit: +4% take-profit, -3% stop, 12-bar max hold, same trailing rule.
// Risk: sells go out before buys and a sell's proceeds never fund a buy in the
// same reply; after a stop-loss the symbol sits out 3 bars. Every order respects
// the 25% weight cap, cash on hand and the minimum notional.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- tunables ---------------------------------------------------------------
const DIP_LOOKBACK = 6; // bars for the rolling high
const DIP_MIN_PCT = 3; // close at least this far below the rolling high
const DIP_FLOOR_PCT = -12; // dip no deeper than this (waterfall guard)
const DIP_RET24_MIN_PCT = -15; // 24h return no worse than this
const DIP_RSI_TURN_MAX = 55; // RSI ticking up from below this counts as a turn
const DIP_SIZE_PCT = 25; // of equity per position (the weight cap)
const DIP_MAX_OPEN = 4;
const DIP_TP_PCT = 3.5;
const DIP_STOP_PCT = -6;
const DIP_MAX_HOLD = 20;

const TREND_SIZE_PCT = 6;
const TREND_MAX_OPEN = 2;
const TREND_RET6_MIN_PCT = 1;
const TREND_RSI_LO = 50;
const TREND_RSI_HI = 70;
const TREND_TP_PCT = 4;
const TREND_STOP_PCT = -3;
const TREND_MAX_HOLD = 12;

const TRAIL_TRIGGER_PCT = 5; // start trailing once this far up
const TRAIL_GIVEBACK_PCT = 1.5; // exit once this far below the peak
const STOP_BENCH_BARS = 3; // bars a symbol sits out after a stop-loss
const MAX_SLIPPAGE_BPS = 100; // fees 10bps + slippage 5bps, with headroom

// --- per-symbol state -------------------------------------------------------
interface Held {
  sleeve: 'dip' | 'trend';
  entry: number; // entry close, USDC
  entrySeq: number;
  peakPct: number; // best return since entry, %
  sent: boolean; // true once the buy order actually went out
}

const closes = new Map<string, number[]>(); // scaled closes, oldest first
const held = new Map<string, Held>();
const benchedUntil = new Map<string, number>(); // symbol -> last benched seq
let pendingBuys: { sleeve: 'dip' | 'trend'; symbol: string }[] | null = null;

/** Scaled close of `symbol` as a plain number (USDC). */
function closeUsd(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

/** RSI(14) over the stored closes, simple average of gains/losses; null without enough history. */
function rsi(symbol: string, period = 14): number | null {
  const cs = closes.get(symbol);
  if (cs === undefined || cs.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = cs.length - period; i < cs.length; i++) {
    const d = cs[i]! - cs[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  const avgGain = gain / period;
  const avgLoss = loss / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** RSI one bar ago, for the "ticking up" check. */
function rsiPrev(symbol: string, period = 14): number | null {
  const cs = closes.get(symbol);
  if (cs === undefined || cs.length < period + 2) return null;
  const trimmed = cs.slice(0, -1);
  let gain = 0;
  let loss = 0;
  for (let i = trimmed.length - period; i < trimmed.length; i++) {
    const d = trimmed[i]! - trimmed[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

/** EMA over the stored closes; null without enough history. */
function ema(symbol: string, period: number): number | null {
  const cs = closes.get(symbol);
  if (cs === undefined || cs.length < period) return null;
  const k = 2 / (period + 1);
  let e = cs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < cs.length; i++) e = cs[i]! * k + e * (1 - k);
  return e;
}

/** Percentage change of the latest close vs `back` bars ago; null if unknown. */
function retPct(symbol: string, back: number): number | null {
  const cs = closes.get(symbol);
  if (cs === undefined || cs.length <= back) return null;
  const now = cs[cs.length - 1]!;
  const then = cs[cs.length - 1 - back]!;
  if (then === 0) return null;
  return ((now - then) / then) * 100;
}

/** Highest close of the last `n` bars including the latest; null if unknown. */
function rollingHigh(symbol: string, n: number): number | null {
  const cs = closes.get(symbol);
  if (cs === undefined || cs.length < n) return null;
  let hi = -Infinity;
  for (let i = cs.length - n; i < cs.length; i++) if (cs[i]! > hi) hi = cs[i]!;
  return hi;
}

function countOpen(sleeve: 'dip' | 'trend'): number {
  let n = 0;
  for (const h of held.values()) if (h.sleeve === sleeve) n++;
  return n;
}

/** Build buy orders for the pending list, sized off current equity and cash. */
function buyOrders(state: BarsState, list: { sleeve: 'dip' | 'trend'; symbol: string }[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const { sleeve, symbol } of list) {
    let emitted = false;
    if (state.close(symbol) !== null) {
      const sizePct = sleeve === 'dip' ? DIP_SIZE_PCT : TREND_SIZE_PCT;
      const byEquity = (BigInt(sizePct) * state.equity) / 100n;
      const room = state.weightRoom(symbol);
      let amount = byEquity < room ? byEquity : room;
      if (amount > state.cash) amount = state.cash;
      if (amount >= minNotional) {
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        const h = held.get(symbol);
        if (h !== undefined) h.sent = true;
        emitted = true;
      }
    }
    // No order went out for this pick (no bar, or too little cash/room):
    // drop its record so the symbol can be picked again later.
    if (!emitted) held.delete(symbol);
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    // Record this bar's closes first.
    for (const { symbol } of state.hello.symbols) {
      const c = closeUsd(state, symbol);
      if (c === null) continue;
      const arr = closes.get(symbol) ?? [];
      arr.push(c);
      closes.set(symbol, arr);
    }

    if (state.warmingUp) return [];

    // Buys deferred from the previous bar (its sells had to fill first).
    const deferred = pendingBuys;
    pendingBuys = null;

    const orders: OrderInput[] = [];
    let soldAny = false;

    // --- exits -------------------------------------------------------------
    for (const [symbol, h] of [...held.entries()]) {
      const c = closeUsd(state, symbol);
      if (c === null) continue;
      // The buy hasn't gone out yet (deferred behind a sell): nothing to exit.
      if (!h.sent) continue;
      const ret = ((c - h.entry) / h.entry) * 100;
      if (ret > h.peakPct) h.peakPct = ret;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) {
        // Phantom: the buy never filled (rejected) — drop the record so the
        // symbol can be picked again.
        held.delete(symbol);
        continue;
      }
      const barsHeld = batch.seq - h.entrySeq;
      const tp = h.sleeve === 'dip' ? DIP_TP_PCT : TREND_TP_PCT;
      const stop = h.sleeve === 'dip' ? DIP_STOP_PCT : TREND_STOP_PCT;
      const maxHold = h.sleeve === 'dip' ? DIP_MAX_HOLD : TREND_MAX_HOLD;
      const trailing = h.peakPct >= TRAIL_TRIGGER_PCT && ret <= h.peakPct - TRAIL_GIVEBACK_PCT;
      if (ret >= tp || ret <= stop || barsHeld >= maxHold || trailing) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        soldAny = true;
        if (ret <= stop) benchedUntil.set(symbol, batch.seq + STOP_BENCH_BARS);
        held.delete(symbol);
      }
    }
    // --- entries -----------------------------------------------------------
    const picks: { sleeve: 'dip' | 'trend'; symbol: string }[] = [];
    const dipRoom = DIP_MAX_OPEN - countOpen('dip');
    const trendRoom = TREND_MAX_OPEN - countOpen('trend');

    for (const { symbol } of state.hello.symbols) {
      if (held.has(symbol)) continue;
      if ((benchedUntil.get(symbol) ?? -1) >= batch.seq) continue;
      const c = closeUsd(state, symbol);
      if (c === null) continue;
      const cs = closes.get(symbol)!;
      const prev = cs.length >= 2 ? cs[cs.length - 2]! : null;

      // Dip sleeve: deep-enough pullback, no waterfall, tape turning back up.
      if (picks.filter((p) => p.sleeve === 'dip').length < dipRoom) {
        const hi = rollingHigh(symbol, DIP_LOOKBACK);
        const ret24 = retPct(symbol, 24);
        if (hi !== null && ret24 !== null) {
          const dip = ((c - hi) / hi) * 100;
          const r = rsi(symbol);
          const rPrev = rsiPrev(symbol);
          const turnedUp = (prev !== null && c > prev) || (r !== null && rPrev !== null && r > rPrev && r < DIP_RSI_TURN_MAX);
          if (dip <= -DIP_MIN_PCT && dip >= DIP_FLOOR_PCT && ret24 >= DIP_RET24_MIN_PCT && turnedUp) {
            picks.push({ sleeve: 'dip', symbol });
            continue;
          }
        }
      }

      // Trend sleeve: confirmed uptrend, modest size, for trade flow.
      if (picks.filter((p) => p.sleeve === 'trend').length < trendRoom) {
        const e12 = ema(symbol, 12);
        const e26 = ema(symbol, 26);
        const ret6 = retPct(symbol, 6);
        const r = rsi(symbol);
        if (e12 !== null && e26 !== null && ret6 !== null && r !== null) {
          if (c > e12 && e12 > e26 && ret6 > TREND_RET6_MIN_PCT && r >= TREND_RSI_LO && r <= TREND_RSI_HI) {
            picks.push({ sleeve: 'trend', symbol });
          }
        }
      }
    }

    // Deferred buys join this bar's fresh picks (they were already recorded
    // in held when picked, so the scan above never re-picks them).
    const allPicks = [...(deferred ?? []), ...picks];
    if (allPicks.length === 0) return orders;
    // Record fresh entries now. Entry price is this bar's close; the fill
    // lands at the next open, close enough for the exit math.
    for (const { sleeve, symbol } of picks) {
      const c = closeUsd(state, symbol);
      if (c !== null) held.set(symbol, { sleeve, entry: c, entrySeq: batch.seq, peakPct: 0, sent: false });
    }
    // A sell's proceeds never fund a buy in the same reply: when this bar
    // sold anything, the buys wait one bar; otherwise they go out now.
    if (soldAny) {
      pendingBuys = allPicks;
      return orders;
    }
    return [...orders, ...buyOrders(state, allPicks)];
  },
});
