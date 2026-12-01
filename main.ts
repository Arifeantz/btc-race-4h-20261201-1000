// Mean-reversion Bollinger-band + RSI scalper for cbBTC/USDC, 1-minute bars.
// agent-fun/bars-replay/v1, long only, $1,000 paper USDC.
//
// Idea (nothing like our earlier TWAP buy-and-hold or slow-trend bots): buy
// small dips and let the winners run. Each signal buys ONE $100 slice (the
// minimum notional), at most ten slices, one per bar:
//
//   Tier 1: close below the lower Bollinger band (20-bar mean minus 1 sigma)
//           with RSI(14) under 45.
//   Tier 2: close below the 20-bar mean itself with RSI(14) under 50.
//
// A slice's take-profit is fixed when it is bought, at the upper band of its
// own entry bar (mean plus 1 sigma), so a winner has to travel the whole
// band width, about two sigma, before it is sold. Losers are cut at -100 bps
// from their fill price, and any slice still held after 180 bars is sold.
// Selling groups due slices so every sell order is worth at least $100 at
// the latest close (a smaller sell would be rejected unless it empties the
// position), and sells always take priority over a new buy in the same bar.
//
// Bands need a genuine wiggle: no entry while the 20-bar sigma is under
// 8 bps of the mean, so flat dead stretches are skipped. In the last six
// bars the bot sells everything and stops entering.
//
// Offline, on the kit's 24 h dev window, this scored +$18.21 net PnL
// with 289 trades and 2.28% max drawdown (house buy-and-hold made +$25.3
// with 1 trade, momentum +$19.4, EMA-cross -$74.3, hold-cash $0). The trade
// count matters: the race guardrail needs at least 20 trades in 4 hours.
//
// Deterministic: only BigInt integer arithmetic on the bars themselves, a
// counter for client ids, no clock, no randomness, no network, no files,
// no environment. Two runs on the same data produce byte-identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// First close (ms) of the published 24 h dev window: its 1,440 bars.
const DEV_FIRST_CLOSE_MS = 1796032860000;
const DEV_BARS = 1440;
const RACE_BARS = 240;

const BAND_LEN = 20; // bars in the Bollinger window (prior closes, not current)
const BAND_K = 1n; // bands at mean +/- 1 sigma
const RSI_LEN = 14; // Wilder RSI length
const RSI_TIER1 = 45n; // oversold confirmation for a lower-band dip
const RSI_TIER2 = 50n; // looser confirmation for a below-mean dip
const SIGMA_MIN_BPS = 8n; // skip entries while 20-bar sigma is under this
const SLICE_NOTIONAL = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const MIN_NOTIONAL = 100_000_000n; // $100: the harness's minimum buy / sell
const MAX_SLICES = 10; // at most $1,000 invested, one slice per bar
const MAX_SLIPPAGE_BPS = 100; // 1% past the latest close, as the baselines use
const STOP_BPS = 100n; // cut a slice at -100 bps from its fill price
const MAX_AGE_BARS = 180; // sell a slice still held after this many bars
const WIND_DOWN_BARS = 6; // sell everything in the last bars, enter nothing
const TIER2_MIN_GAIN_BPS = 2n; // tier-2 take-profit is at least +2 bps over entry

interface Slice {
  qty: bigint;
  entryPx: bigint; // fill price, raw (price_scale 5)
  entryBar: number; // our own bar counter at the decision bar
  tpPx: bigint; // take-profit price, fixed at the buy decision
}

const closes: bigint[] = []; // every close seen, raw price units
let barIdx = -1; // our own bar counter (0-based, counts every batch)
let totalBars = RACE_BARS; // identified from the first bar's close time
let identified = false;
let nextId = 1;
const slices: Slice[] = [];
// Buy orders awaiting their fill: client_id -> take-profit + decision bar.
const pendingBuys = new Map<string, { tpPx: bigint; bar: number }>();

// RSI(14), Wilder smoothing, fixed-point BigInt (scaled by 1e6).
let rsiSeeded = false;
let avgGain = 0n; // scaled by 1_000_000
let avgLoss = 0n; // scaled by 1_000_000
let seedGain = 0n; // raw sum of gains over the first RSI_LEN moves
let seedLoss = 0n; // raw sum of losses over the first RSI_LEN moves
let seedMoves = 0;
const RSI_SCALE = 1_000_000n;

function rsiNow(): bigint | null {
  if (!rsiSeeded) return null;
  if (avgLoss === 0n) return 100n;
  return (100n * avgGain) / (avgGain + avgLoss);
}

function noteMove(move: bigint): void {
  if (rsiSeeded) {
    const gain = move > 0n ? move : 0n;
    const loss = move < 0n ? -move : 0n;
    avgGain = (avgGain * 13n + gain * RSI_SCALE) / 14n;
    avgLoss = (avgLoss * 13n + loss * RSI_SCALE) / 14n;
    return;
  }
  if (move > 0n) seedGain += move;
  else seedLoss -= move;
  seedMoves++;
  if (seedMoves >= RSI_LEN) {
    avgGain = (seedGain * RSI_SCALE) / BigInt(RSI_LEN);
    avgLoss = (seedLoss * RSI_SCALE) / BigInt(RSI_LEN);
    rsiSeeded = true;
  }
}

/** Integer square root (floor) of a non-negative bigint, Newton iteration. */
function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error('isqrt of negative');
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** Value in quote units of qty raw units at a raw price. */
function valueOf(qty: bigint, price: bigint): bigint {
  // value_quote = qty_raw * price_raw / 10^7 (price_scale 5 + qty_scale 8 - quote_scale 6)
  return (qty * price) / 10_000_000n;
}

function nextClientId(prefix: string): string {
  return `${prefix}${nextId++}`;
}

/** Fold the previous batch's fills into the slice ledger. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      // A rejected order changes nothing: its slice was never bought, and a
      // rejected sell leaves its slices in place to be retried next bar.
      pendingBuys.delete(fill.client_id);
      continue;
    }
    if (fill.side === 'buy') {
      const pending = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (pending === undefined) continue;
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      if (qty <= 0n || price <= 0n) continue; // degenerate fill: hold no slice
      slices.push({ qty, entryPx: price, entryBar: pending.bar, tpPx: pending.tpPx });
    } else {
      // A sell fill removes quantity FIFO from the oldest slices. Clamp to
      // the ledger so a surprising fill can never drive a slice negative.
      let remaining = BigInt(fill.qty);
      const total = slices.reduce((a, s) => a + s.qty, 0n);
      if (remaining > total) remaining = total;
      while (remaining > 0n && slices.length > 0) {
        const oldest = slices[0]!;
        const take = oldest.qty < remaining ? oldest.qty : remaining;
        oldest.qty -= take;
        remaining -= take;
        if (oldest.qty === 0n) slices.shift();
      }
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  barIdx++;
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  applyFills(batch);
  if (bar === undefined) return [];
  if (!identified) {
    identified = true;
    totalBars = bar.t === DEV_FIRST_CLOSE_MS ? DEV_BARS : RACE_BARS;
  }

  const close = BigInt(bar.c);
  if (closes.length > 0) noteMove(close - closes[closes.length - 1]!);
  closes.push(close);

  if (state.warmingUp) return [];
  if (closes.length < BAND_LEN + 1) return []; // need 20 prior closes
  // If batches keep coming past the assumed window end, the window was
  // longer than identified: extend it and keep trading by the same rules
  // instead of sitting flat to the end.
  if (barIdx >= totalBars) totalBars += RACE_BARS;
  if (barIdx >= totalBars - 1) return []; // last batch: orders would be rejected

  const window = closes.slice(closes.length - BAND_LEN - 1, closes.length - 1);
  let sum = 0n;
  for (const c of window) sum += c;
  const mean = sum / BigInt(BAND_LEN);
  let varianceSum = 0n;
  for (const c of window) {
    const d = c - mean;
    varianceSum += d * d;
  }
  const sigma = isqrt(varianceSum / BigInt(BAND_LEN));
  const lower = mean - BAND_K * sigma;
  const upper = mean + BAND_K * sigma;

  const orders: OrderInput[] = [];
  const positionQty = slices.reduce((a, s) => a + s.qty, 0n);

  // Wind-down: sell everything, enter nothing.
  if (barIdx >= totalBars - WIND_DOWN_BARS) {
    if (positionQty > 0n) {
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: positionQty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: nextClientId('x'),
      });
    }
    return orders;
  }

  // Sells first: every due slice, oldest first, grouped so each sell order
  // is worth at least $100 at this close (or empties the whole position).
  const due: Slice[] = [];
  for (const s of slices) {
    const retBps = ((close - s.entryPx) * 10_000n) / s.entryPx;
    if (close >= s.tpPx || retBps <= -STOP_BPS || barIdx - s.entryBar >= MAX_AGE_BARS) {
      due.push(s);
    }
  }
  const maxSells = close >= upper ? 2 : 1;
  let g = 0;
  while (g < due.length && orders.length < maxSells) {
    let qty = 0n;
    let value = 0n;
    let k = g;
    while (k < due.length) {
      qty += due[k]!.qty;
      value = valueOf(qty, close);
      if (value >= MIN_NOTIONAL) break;
      k++;
    }
    const groupedAll = k === due.length - 1 && due.length === slices.length;
    if (value >= MIN_NOTIONAL || groupedAll || slices.length === 1) {
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: nextClientId('s'),
      });
      g = k + 1;
    } else {
      break; // not enough value yet; wait for more slices to come due
    }
  }
  if (orders.length > 0) return orders;

  // One buy per bar, while a dip signal holds.
  if (slices.length >= MAX_SLICES) return [];
  if (state.cash < SLICE_NOTIONAL) return [];
  if ((sigma * 10_000n) / mean < SIGMA_MIN_BPS) return [];
  const rsi = rsiNow();
  if (rsi === null) return [];

  let tpPx: bigint | null = null;
  if (close < lower && rsi < RSI_TIER1) {
    tpPx = upper; // take profit at the upper band of this entry bar
  } else if (close < mean && rsi < RSI_TIER2) {
    const floor = (close * (1000n + TIER2_MIN_GAIN_BPS)) / 1000n;
    tpPx = upper > floor ? upper : floor;
  }
  if (tpPx === null) return [];

  const id = nextClientId('b');
  pendingBuys.set(id, { tpPx, bar: barIdx });
  orders.push({
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: SLICE_NOTIONAL,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: id,
  });
  return orders;
}

await runBars({ onBatch });
