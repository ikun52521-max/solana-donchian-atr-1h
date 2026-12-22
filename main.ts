// Donchian breakout paper-trading bot for hourly Solana bars.
//
// Strategy: long-only Donchian channel breakout with ATR-based position
// sizing and ATR trailing / hard stops.
//
// * Entry: the close breaks above the highest high of the previous
//   ENTRY_LOOKBACK bars (current bar excluded) while also sitting above
//   its slow mean, so only breakouts with some trend behind them are
//   taken. Candidates on the same bar are ranked by how far, in ATR
//   units, the close has pushed through the channel top, and at most
//   MAX_POSITIONS positions are held at once.
// * Sizing: each position risks a fixed slice of equity against its
//   initial ATR stop distance (risk / stop-distance), capped at a
//   maximum portfolio weight and floored so a trade is never dust.
//   Quiet assets therefore get larger positions than wild ones for the
//   same dollar risk.
// * Exit: whichever comes first of (a) a close below the lowest low of
//   the previous EXIT_LOOKBACK bars (the classic Donchian exit), (b) a
//   trailing stop TRAIL_ATR ATRs under the highest close since entry,
//   or (c) a hard stop STOP_ATR ATRs under the entry price. A short
//   cooldown after an exit stops the bot re-buying the same failed
//   breakout bar after bar.
// * Activity floor: the competition guardrail wants a minimum number
//   of trades. If the tradable window is well advanced and too few
//   trades have happened, the entry rule relaxes to buying the
//   strongest short-term momentum asset still above its slow mean, in
//   a smaller size, until the floor is comfortably cleared.
//
// The bot speaks the bars-replay line protocol directly: it reads a
// hello line, then one batch line per bar (bars, fills, account) from
// stdin, and answers each batch with one reply line echoing the batch
// seq and carrying its orders. Orders decided on a batch fill at the
// next bar's open. Everything is deterministic: no clocks, no
// randomness, no network, no files.

import { createInterface } from "node:readline";

const ENTRY_LOOKBACK = 24; // Donchian entry channel, bars
const EXIT_LOOKBACK = 12; // Donchian exit channel, bars
const MEAN_LOOKBACK = 24; // slow-mean trend filter, bars
const ATR_LOOKBACK = 14; // Wilder ATR period, bars
const STOP_ATR = 1.4; // hard stop distance below entry, in ATRs
const TRAIL_ATR = 1.8; // trailing stop below peak close, in ATRs
const RISK_FRACTION = 0.009; // equity risked per position vs its stop
const MAX_WEIGHT = 0.22; // largest single position, fraction of equity
const MIN_WEIGHT = 0.05; // smallest position worth taking
const MAX_EXPOSURE = 0.88; // largest total invested fraction of equity
const MAX_POSITIONS = 5;
const COOLDOWN_BARS = 3; // bars to sit out after exiting a symbol
const MAX_SLIPPAGE_BPS = 250;

const FLOOR_AFTER_BARS = 36; // tradable bars before the floor relaxes
const FLOOR_TRADES = 10; // trades wanted before the floor stands down
const FLOOR_WEIGHT = 0.08;
const MOMENTUM_LOOKBACK = 12;

interface Bar {
  symbol: string;
  o: string;
  h: string;
  l: string;
  c: string;
}

interface Fill {
  symbol: string;
  side: string;
  status: string;
  price: string;
}

interface Order {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

class SymbolState {
  closes: number[] = [];
  highs: number[] = [];
  lows: number[] = [];
  atr: number | null = null; // Wilder-smoothed true range, price units
  prevClose: number | null = null;
  entryPrice: number | null = null;
  peakClose: number | null = null; // highest close since entry
  cooldownUntil = -1;
  pending: string | null = null; // "buy" / "sell" awaiting its fill

  push(close: number, high: number, low: number): void {
    const keep =
      Math.max(ENTRY_LOOKBACK, EXIT_LOOKBACK, MEAN_LOOKBACK,
        MOMENTUM_LOOKBACK) + 2;
    this.closes.push(close);
    this.highs.push(high);
    this.lows.push(low);
    if (this.closes.length > keep) {
      this.closes.shift();
      this.highs.shift();
      this.lows.shift();
    }
  }
}

class Bot {
  symbols: string[];
  priceScale: Map<string, number>;
  warmupBars: number;
  maxOrders: number;
  state: Map<string, SymbolState>;
  barIndex = -1; // batches seen so far, minus one
  tradesPlaced = 0;
  orderCounter = 0;

  constructor(hello: any) {
    this.symbols = hello.symbols.map((s: any) => s.symbol as string);
    this.priceScale = new Map(
      hello.symbols.map((s: any) => [s.symbol as string,
        s.price_scale as number]),
    );
    this.warmupBars = Number(hello.warmup_bars ?? 0);
    this.maxOrders = Number(hello.caps.max_orders_per_bar);
    this.state = new Map(this.symbols.map((s) => [s, new SymbolState()]));
  }

  price(symbol: string, raw: string): number {
    return Number(BigInt(raw)) / 10 ** (this.priceScale.get(symbol) ?? 0);
  }

  clientId(symbol: string, side: string): string {
    this.orderCounter += 1;
    return `d${this.orderCounter}-${side}-${symbol.toLowerCase()}`;
  }

  recordBar(bar: Bar): number {
    const st = this.state.get(bar.symbol) as SymbolState;
    const high = this.price(bar.symbol, bar.h);
    const low = this.price(bar.symbol, bar.l);
    const close = this.price(bar.symbol, bar.c);
    if (st.prevClose !== null) {
      const trueRange = Math.max(
        high - low,
        Math.abs(high - st.prevClose),
        Math.abs(low - st.prevClose),
      );
      st.atr = st.atr === null
        ? trueRange
        : (st.atr * (ATR_LOOKBACK - 1) + trueRange) / ATR_LOOKBACK;
    }
    st.prevClose = close;
    st.push(close, high, low);
    if (st.entryPrice !== null && close > (st.peakClose ?? 0)) {
      st.peakClose = close;
    }
    return close;
  }

  noteFills(fills: Fill[]): void {
    for (const fill of fills) {
      const st = this.state.get(fill.symbol);
      if (!st) continue;
      if (fill.status === "filled") {
        if (fill.side === "buy") {
          st.entryPrice = this.price(fill.symbol, fill.price);
          st.peakClose = st.entryPrice;
        } else {
          st.entryPrice = null;
          st.peakClose = null;
          st.cooldownUntil = this.barIndex + COOLDOWN_BARS;
        }
      }
      st.pending = null;
    }
  }

  channelHigh(st: SymbolState): number | null {
    if (st.highs.length <= ENTRY_LOOKBACK) return null;
    return Math.max(...st.highs.slice(-ENTRY_LOOKBACK - 1, -1));
  }

  channelLow(st: SymbolState): number | null {
    if (st.lows.length <= EXIT_LOOKBACK) return null;
    return Math.min(...st.lows.slice(-EXIT_LOOKBACK - 1, -1));
  }

  slowMean(st: SymbolState): number | null {
    if (st.closes.length < MEAN_LOOKBACK) return null;
    const tail = st.closes.slice(-MEAN_LOOKBACK);
    return tail.reduce((a, b) => a + b, 0) / MEAN_LOOKBACK;
  }

  shouldExit(st: SymbolState, close: number): boolean {
    if (st.atr === null || st.entryPrice === null) return false;
    if (close <= st.entryPrice - STOP_ATR * st.atr) return true;
    if (st.peakClose !== null &&
        close <= st.peakClose - TRAIL_ATR * st.atr) return true;
    const channelLow = this.channelLow(st);
    return channelLow !== null && close < channelLow;
  }

  positionWeight(st: SymbolState, close: number): number {
    if (st.atr === null || close <= 0) return MIN_WEIGHT;
    const stopFraction = (STOP_ATR * st.atr) / close;
    if (stopFraction <= 0) return MAX_WEIGHT;
    const weight = RISK_FRACTION / stopFraction;
    return Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, weight));
  }

  onBatch(batch: any): Order[] {
    this.barIndex += 1;
    this.noteFills((batch.fills ?? []) as Fill[]);
    const closes = new Map<string, number>();
    for (const bar of (batch.bars ?? []) as Bar[]) {
      if (this.state.has(bar.symbol)) {
        closes.set(bar.symbol, this.recordBar(bar));
      }
    }

    const orders: Order[] = [];
    if (this.barIndex < this.warmupBars) return orders;

    const account = batch.account;
    const equity = Number(BigInt(account.equity_quote_units));
    let cash = Number(BigInt(account.cash_quote_units));
    const held = new Map<string, string>();
    for (const p of account.positions ?? []) {
      if (BigInt(p.qty) > 0n) held.set(p.symbol, p.qty as string);
    }
    let invested = Math.max(0, equity - cash);

    // Exits first: free up slots and cash before considering entries.
    for (const symbol of this.symbols) {
      const st = this.state.get(symbol) as SymbolState;
      if (!held.has(symbol) || st.pending !== null) continue;
      const close = closes.get(symbol);
      if (close === undefined) continue;
      if (st.entryPrice === null) {
        st.entryPrice = close;
        st.peakClose = close;
      }
      if (this.shouldExit(st, close)) {
        orders.push({
          side: "sell",
          client_id: this.clientId(symbol, "sell"),
          symbol,
          qty: held.get(symbol),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        st.pending = "sell";
        this.tradesPlaced += 1;
      }
    }

    // Entries: rank fresh Donchian breakouts by ATR-normalised
    // penetration of the channel top.
    const selling = new Set(orders.map((o) => o.symbol));
    let openSlots = MAX_POSITIONS -
      [...held.keys()].filter((s) => !selling.has(s)).length;
    const candidates: Array<[number, string]> = [];
    for (const symbol of this.symbols) {
      const st = this.state.get(symbol) as SymbolState;
      if (held.has(symbol) || st.pending !== null) continue;
      const close = closes.get(symbol);
      if (close === undefined || this.barIndex <= st.cooldownUntil) {
        continue;
      }
      const channelHigh = this.channelHigh(st);
      const mean = this.slowMean(st);
      if (channelHigh === null || mean === null || st.atr === null) {
        continue;
      }
      if (close > channelHigh && close > mean) {
        candidates.push([(close - channelHigh) / st.atr, symbol]);
      }
    }
    // Strongest breakout first; symbol order breaks exact ties so the
    // choice never depends on map or arrival ordering.
    candidates.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));

    for (const [, symbol] of candidates) {
      if (openSlots <= 0 || orders.length >= this.maxOrders) break;
      const st = this.state.get(symbol) as SymbolState;
      const weight = this.positionWeight(st, closes.get(symbol) as number);
      let notional = Math.floor(equity * weight);
      const room = Math.floor(equity * MAX_EXPOSURE) - invested;
      notional = Math.min(notional, room, cash);
      if (notional < equity * MIN_WEIGHT * 0.5) continue;
      orders.push({
        side: "buy",
        client_id: this.clientId(symbol, "buy"),
        symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      st.pending = "buy";
      invested += notional;
      cash -= notional;
      openSlots -= 1;
      this.tradesPlaced += 1;
    }

    // Activity floor: late in the window with too few trades, take the
    // strongest momentum name still above its slow mean.
    const tradable = this.barIndex - this.warmupBars;
    if (orders.length === 0 && tradable >= FLOOR_AFTER_BARS &&
        this.tradesPlaced < FLOOR_TRADES && openSlots > 0) {
      let best: [number, string] | null = null;
      for (const symbol of this.symbols) {
        const st = this.state.get(symbol) as SymbolState;
        if (held.has(symbol) || st.pending !== null) continue;
        const close = closes.get(symbol);
        if (close === undefined || this.barIndex <= st.cooldownUntil) {
          continue;
        }
        if (st.closes.length <= MOMENTUM_LOOKBACK) continue;
        const mean = this.slowMean(st);
        if (mean === null || close <= mean) continue;
        const momentum =
          close / st.closes[st.closes.length - MOMENTUM_LOOKBACK - 1] - 1;
        if (best === null || momentum > best[0]) best = [momentum, symbol];
      }
      if (best !== null && best[0] > 0) {
        const symbol = best[1];
        const notional = Math.min(Math.floor(equity * FLOOR_WEIGHT), cash);
        if (notional > 0) {
          orders.push({
            side: "buy",
            client_id: this.clientId(symbol, "buy"),
            symbol,
            notional_quote_units: String(notional),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          (this.state.get(symbol) as SymbolState).pending = "buy";
          this.tradesPlaced += 1;
        }
      }
    }

    return orders.slice(0, this.maxOrders);
  }
}

async function main(): Promise<void> {
  let bot: Bot | null = null;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const message = JSON.parse(trimmed);
    if (message.type === "hello") {
      bot = new Bot(message);
    } else if (message.type === "batch") {
      const orders = bot === null ? [] : bot.onBatch(message);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: message.seq, orders }) + "\n",
      );
    } else if (message.type === "done") {
      break;
    }
  }
}

void main();
