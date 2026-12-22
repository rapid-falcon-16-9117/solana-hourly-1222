// Breadth-gated, volatility-scaled momentum for agent-fun/bars-replay/v1.
//
// Seven hourly symbols, long-only, 24.5% cap per name. The bot owns the
// five strongest names only as far as market breadth justifies: gross
// exposure steps 90/60/32/7% with the share of symbols whose blended
// momentum score is positive, a drawdown brake cuts it further, and
// the first day ramps in (35/60/85%) while the lookbacks are still
// filling -- early scores are noise, so early size stays small.
// Inside the book, weights tilt toward stronger scores and away from
// realised volatility. Half of a position is banked after a +12% gain,
// the rest trails 4.5% below its peak close, and a -6.5% hard stop
// exits regardless of score. Decisions are a pure function of the bars
// and fills received so far: no clock, no randomness, no environment,
// no network, so two runs emit byte-identical replies.

import { createInterface } from 'node:readline';

// --- tunables (fractions, not percents) ------------------------------------
const HOLD_COUNT = 5;          // names owned at once, out of the universe
const REBALANCE_EVERY = 6;     // bars between target-weight refreshes
const DRIFT_BAND = 0.09;       // ignore weight gaps smaller than this (fees)
const MAX_NAME = 0.245;        // a shade under the 2500bps harness cap
const TAKE_PROFIT_AT = 0.12;   // gain that banks half the position
const TRAIL_GAP = 0.045;       // give-back from peak close that exits
const HARD_STOP = -0.065;      // loss that exits regardless of score
const SCORE_EXIT = -0.022;     // momentum score that exits a held name
const MIN_HOLD = 2;            // bars before rotation may drop a name
const BUY_SLIP_BPS = 500;
const SELL_SLIP_BPS = 1500;    // exits must fill: lock profit, don't probe
const MIN_TRADE_USD = 25;

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface Meta { priceScale: number; qtyScale: number }

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

class Book {
  warmup = 0;
  quoteScale = 6;
  minNotional = 0n;
  maxOrders = 16;
  meta = new Map<string, Meta>();
  closes = new Map<string, number[]>();   // float closes, oldest first
  depthUsd = new Map<string, number[]>(); // latest close pool depth per hop, USD
  cash = 0n;
  equity = 0n;
  held = new Map<string, { qty: bigint; cost: bigint }>();
  peakEquity = 0n;
  peakPrice = new Map<string, number>();
  banked = new Set<string>();             // half take-profit already fired
  heldSince = new Map<string, number>();
  cooldown = new Map<string, number>();   // symbol -> seq re-entry allowed
  filled = 0;
  seq = -1;
  lastRefresh = -1_000_000_000;
  serial = 0;

  constructor(hello: any) {
    this.warmup = Number(hello.warmup_bars ?? 0) || 0;
    this.quoteScale = Number(hello.capital.quote_scale);
    this.minNotional = BigInt(hello.fees.min_notional_quote_units);
    this.maxOrders = Number(hello.caps.max_orders_per_bar) || 16;
    for (const entry of hello.symbols) {
      this.meta.set(entry.symbol, { priceScale: Number(entry.price_scale), qtyScale: Number(entry.qty_scale) });
      this.closes.set(entry.symbol, []);
    }
    this.cash = BigInt(hello.capital.quote_units);
    this.equity = this.cash;
    this.peakEquity = this.equity;
  }

  priceOf(symbol: string): number | null {
    const hist = this.closes.get(symbol);
    return hist && hist.length ? hist[hist.length - 1]! : null;
  }

  valueOf(symbol: string, qty: bigint): bigint {
    const hist = this.closes.get(symbol);
    if (!hist || !hist.length || qty <= 0n) return 0n;
    const meta = this.meta.get(symbol)!;
    const rawClose = BigInt(Math.round(hist[hist.length - 1]! * 10 ** meta.priceScale));
    return (qty * rawClose * 10n ** BigInt(this.quoteScale)) / 10n ** BigInt(meta.qtyScale + meta.priceScale);
  }

  weightOf(symbol: string): number {
    const pos = this.held.get(symbol);
    if (this.equity <= 0n || !pos) return 0;
    return Number(this.valueOf(symbol, pos.qty)) / Number(this.equity);
  }

  gainOf(symbol: string): number {
    const pos = this.held.get(symbol);
    if (!pos || pos.qty <= 0n || pos.cost <= 0n) return 0;
    return Number(this.valueOf(symbol, pos.qty)) / Number(pos.cost) - 1;
  }

  drawdown(): number {
    if (this.peakEquity <= 0n) return 0;
    return Math.max(0, 1 - Number(this.equity) / Number(this.peakEquity));
  }

  absorb(batch: any): void {
    this.seq = Number(batch.seq);
    for (const bar of batch.bars ?? []) {
      const meta = this.meta.get(bar?.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.priceScale;
      if (!(close > 0)) continue;
      this.closes.get(bar.symbol)!.push(close);
      if (Array.isArray(bar.c_depth)) {
        const hops = bar.c_depth
          .map((d: unknown) => { try { return Number(BigInt(d as string)) / 1e6; } catch { return 0; } })
          .filter((d: number) => d > 0);
        if (hops.length) this.depthUsd.set(bar.symbol, hops);
      }
      if (this.held.has(bar.symbol)) {
        this.peakPrice.set(bar.symbol, Math.max(this.peakPrice.get(bar.symbol) ?? close, close));
      }
    }
    for (const fill of batch.fills ?? []) {
      if (fill?.status === 'filled') this.filled += 1;
    }
    const account = batch.account ?? {};
    try {
      this.cash = BigInt(account.cash_quote_units);
      this.equity = BigInt(account.equity_quote_units);
    } catch { /* keep last known account */ }
    const fresh = new Map<string, { qty: bigint; cost: bigint }>();
    for (const pos of account.positions ?? []) {
      try {
        const qty = BigInt(pos.qty);
        const cost = BigInt(pos.cost_quote_units);
        if (qty > 0n && this.meta.has(pos.symbol)) fresh.set(pos.symbol, { qty, cost });
      } catch { /* skip malformed position */ }
    }
    for (const sym of [...this.peakPrice.keys()]) {
      if (!fresh.has(sym)) {
        this.peakPrice.delete(sym);
        this.heldSince.delete(sym);
        this.banked.delete(sym);
      }
    }
    for (const sym of fresh.keys()) {
      if (!this.heldSince.has(sym)) this.heldSince.set(sym, this.seq);
      if (!this.peakPrice.has(sym)) {
        const px = this.priceOf(sym);
        if (px) this.peakPrice.set(sym, px);
      }
    }
    this.held = fresh;
    if (this.equity > this.peakEquity) this.peakEquity = this.equity;
  }
}

// --- signal ------------------------------------------------------------------

function lookbackReturn(hist: number[], bars: number): number {
  if (hist.length < 2) return 0;
  const back = Math.min(bars, hist.length - 1);
  const ref = hist[hist.length - 1 - back]!;
  return ref > 0 ? hist[hist.length - 1]! / ref - 1 : 0;
}

function realisedVol(hist: number[], bars = 12): number {
  const seg = hist.slice(-(bars + 1));
  if (seg.length < 4) return 0.01;
  const steps: number[] = [];
  for (let i = 1; i < seg.length; i++) {
    if (seg[i]! > 0 && seg[i - 1]! > 0) steps.push(Math.log(seg[i]! / seg[i - 1]!));
  }
  if (steps.length < 3) return 0.01;
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const variance = steps.reduce((a, s) => a + (s - mean) ** 2, 0) / steps.length;
  return Math.sqrt(variance);
}

function emaGap(hist: number[], span = 12): number {
  if (hist.length < 3) return 0;
  const k = 2 / (span + 1);
  let level = hist[0]!;
  for (const px of hist.slice(1)) level += k * (px - level);
  return level > 0 ? hist[hist.length - 1]! / level - 1 : 0;
}

interface Signal { score: number; vol: number }

function signalOf(book: Book, symbol: string): Signal {
  const hist = book.closes.get(symbol)!;
  const vol = realisedVol(hist);
  const raw =
    0.34 * lookbackReturn(hist, 6) +
    0.28 * lookbackReturn(hist, 12) +
    0.20 * lookbackReturn(hist, 24) +
    0.18 * emaGap(hist);
  return { score: raw - 0.35 * Math.max(0, vol - 0.008), vol };
}

function grossBudget(book: Book, breadth: number): number {
  let gross = breadth >= 0.71 ? 0.90 : breadth >= 0.57 ? 0.60 : breadth >= 0.43 ? 0.32 : 0.07;
  const age = book.seq - book.warmup;
  gross *= age < 6 ? 0.35 : age < 12 ? 0.60 : age < 24 ? 0.85 : 1.0;
  const dd = book.drawdown();
  if (dd > 0.11) gross *= 0.25;
  else if (dd > 0.07) gross *= 0.45;
  else if (dd > 0.04) gross *= 0.70;
  return gross;
}

function targetWeights(book: Book, ranked: string[], signals: Map<string, Signal>, breadth: number): Map<string, number> {
  let gross = grossBudget(book, breadth);
  let picks = ranked.slice(0, HOLD_COUNT).filter((s) => signals.get(s)!.score > 0.0015);
  if (!picks.length) {
    picks = ranked.slice(0, 2);
    gross = Math.min(gross, 0.14);
  }
  const floor = Math.min(...picks.map((s) => signals.get(s)!.score));
  // Stronger scores earn up to ~1.6x the weakest pick; realised
  // volatility scales the tilt down with a square root, so a wild name
  // must out-score a calm one to hold the same weight.
  const tilts = picks.map((sym) => {
    const sig = signals.get(sym)!;
    const tilt = (1 + clamp((sig.score - floor) * 14, 0, 0.6)) / Math.sqrt(sig.vol + 0.006);
    return [sym, tilt] as const;
  });
  const total = tilts.reduce((a, [, t]) => a + t, 0);
  const weights = new Map<string, number>();
  for (const [sym, tilt] of tilts) weights.set(sym, Math.min(MAX_NAME, (gross * tilt) / total));
  return weights;
}

// --- decision ------------------------------------------------------------------

function decide(book: Book): Order[] {
  if (book.seq < book.warmup || book.equity <= 0n) return [];
  const symbols = [...book.meta.keys()].filter((s) => (book.closes.get(s)?.length ?? 0) > 0);
  if (!symbols.length) return [];
  const signals = new Map(symbols.map((s) => [s, signalOf(book, s)]));
  const ranked = [...symbols].sort((a, b) => {
    const diff = (signals.get(b)!.score + (book.held.has(b) ? 0.005 : 0))
      - (signals.get(a)!.score + (book.held.has(a) ? 0.005 : 0));
    return diff !== 0 ? diff : a < b ? -1 : 1;
  });
  const breadth = symbols.filter((s) => signals.get(s)!.score > 0).length / symbols.length;
  const orders: Order[] = [];
  const sold = new Set<string>();

  const emitSell = (symbol: string, fraction: number): boolean => {
    const qty = book.held.get(symbol)!.qty;
    const part = fraction >= 1 ? qty : (qty * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
    if (part <= 0n) return false;
    if (fraction < 1 && book.valueOf(symbol, part) < book.minNotional) return false;
    book.serial += 1;
    orders.push({
      side: 'sell', client_id: `x${book.seq}-${book.serial}`, symbol,
      qty: part.toString(), max_slippage_bps: SELL_SLIP_BPS,
    });
    sold.add(symbol);
    return true;
  };

  // 1) Risk exits run every bar, refresh or not.
  for (const sym of [...book.held.keys()].sort()) {
    const gain = book.gainOf(sym);
    const px = book.priceOf(sym);
    const peak = book.peakPrice.get(sym);
    const trailingHit = px !== null && peak !== undefined && gain > 0.03 && px <= peak * (1 - TRAIL_GAP);
    const aged = book.seq - (book.heldSince.get(sym) ?? book.seq) >= 10;
    if (gain <= HARD_STOP || trailingHit || (aged && signals.get(sym)!.score <= SCORE_EXIT)) {
      emitSell(sym, 1);
    } else if (gain >= TAKE_PROFIT_AT && !book.banked.has(sym)) {
      if (emitSell(sym, 0.5)) book.banked.add(sym);
    }
  }

  // 2) Target-weight refresh on a fixed cadence (first tradable bar too).
  if (book.seq - book.lastRefresh >= REBALANCE_EVERY) {
    book.lastRefresh = book.seq;
    const weights = targetWeights(book, ranked, signals, breadth);
    for (const sym of [...book.held.keys()].sort()) {
      if (sold.has(sym) || book.seq - (book.heldSince.get(sym) ?? book.seq) < MIN_HOLD) continue;
      const want = weights.get(sym) ?? 0;
      const have = book.weightOf(sym);
      if (want <= 0 && have > 0) {
        const stale = book.seq - (book.heldSince.get(sym) ?? book.seq) >= 16;
        emitSell(sym, signals.get(sym)!.score < -0.012 || stale ? 1 : 0.5);
      } else if (have - want > DRIFT_BAND) {
        emitSell(sym, clamp((have - want) / have, 0, 1));
      }
    }
    // Spend only cash already in hand; sell proceeds land next bar.
    let refreshBudget = 3;
    let spendable = book.cash;
    const minUnits = book.minNotional > BigInt(MIN_TRADE_USD) * 10n ** BigInt(book.quoteScale)
      ? book.minNotional
      : BigInt(MIN_TRADE_USD) * 10n ** BigInt(book.quoteScale);
    const byWeight = [...weights.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    for (const [sym, want] of byWeight) {
      if (sold.has(sym) || book.seq < (book.cooldown.get(sym) ?? -1)) continue;
      const gap = want - book.weightOf(sym);
      if (gap <= 0.01 || (book.held.has(sym) && gap <= DRIFT_BAND)) continue;
      if (refreshBudget <= 0) break;
      if (!book.held.has(sym) && gap < 0.10) continue;
      let notional = BigInt(Math.floor(gap * Number(book.equity)));
      if (notional > spendable) notional = spendable;
      if (notional < minUnits) continue;
      // Constant-product impact guard: a buy whose size would move the
      // pool more than ~1.5% pays for its own entry; wait for depth.
      const hops = book.depthUsd.get(sym);
      if (hops?.length) {
        const usd = Number(notional) / 10 ** book.quoteScale;
        const impact = hops.reduce((a, d) => a + usd / d, 0);
        if (impact > 0.015) continue;
      }
      book.serial += 1;
      orders.push({
        side: 'buy', client_id: `x${book.seq}-${book.serial}`, symbol: sym,
        notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIP_BPS,
      });
      spendable -= notional;
      refreshBudget -= 1;
    }
  }

  // 3) Guardrail insurance: never finish short of eight filled trades.
  //    Late in a quiet tape, rotate a small slice into the leader.
  if (book.seq - book.warmup >= 36 && book.filled + orders.length < 10 && orders.length === 0) {
    const leader = ranked[0]!;
    const stake = (book.equity * 2n) / 100n;
    if (!book.held.has(leader) && stake <= book.cash && stake >= book.minNotional) {
      book.serial += 1;
      orders.push({
        side: 'buy', client_id: `x${book.seq}-${book.serial}`, symbol: leader,
        notional_quote_units: stake.toString(), max_slippage_bps: BUY_SLIP_BPS,
      });
    } else if (book.held.size > 0) {
      const smallest = [...book.held.keys()].sort()
        .reduce((a, b) => (book.weightOf(b) < book.weightOf(a) ? b : a));
      emitSell(smallest, 0.5);
    }
  }

  for (const order of orders) {
    if (order.side === 'sell') {
      const pos = book.held.get(order.symbol);
      if (pos && BigInt(order.qty) >= pos.qty) book.cooldown.set(order.symbol, book.seq + 4);
    }
  }
  return orders.slice(0, book.maxOrders);
}

// --- wire ----------------------------------------------------------------------

async function main(): Promise<void> {
  let book: Book | null = null;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    let msg: any;
    try { msg = JSON.parse(text); } catch { continue; }
    if (msg?.type === 'hello') {
      try { book = new Book(msg); } catch { book = null; }
    } else if (msg?.type === 'batch') {
      let orders: Order[] = [];
      if (book) {
        try {
          book.absorb(msg);
          orders = decide(book);
        } catch { orders = []; }   // a quiet bar beats a dead bot
      }
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg?.type === 'done') {
      break;
    }
  }
}

await main();
