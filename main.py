#!/usr/bin/env python3
"""Donchian breakout paper-trading bot for hourly Solana bars.

Strategy
--------
Long-only Donchian channel breakout with ATR-based position sizing and
ATR trailing / hard stops:

* Entry: the close breaks above the highest high of the previous
  ``ENTRY_LOOKBACK`` bars (the current bar excluded) while also sitting
  above its slow mean, so only breakouts with some trend behind them
  are taken.  Candidates on the same bar are ranked by how far, in ATR
  units, the close has pushed through the channel top, and at most
  ``MAX_POSITIONS`` positions are held at once.
* Sizing: each position risks a fixed slice of equity against its
  initial ATR stop distance (risk / stop-distance), capped at a
  maximum portfolio weight and floored so a trade is never dust.
  Quiet assets therefore get larger positions than wild ones for the
  same dollar risk.
* Exit: whichever comes first of (a) a close below the lowest low of
  the previous ``EXIT_LOOKBACK`` bars (the classic Donchian exit),
  (b) a trailing stop ``TRAIL_ATR`` ATRs under the highest close seen
  since entry, or (c) a hard stop ``STOP_ATR`` ATRs under the entry
  price.  A short cooldown after an exit stops the bot re-buying the
  same failed breakout bar after bar.
* Activity floor: the competition guardrail wants a minimum number of
  trades.  If the tradable window is well advanced and too few trades
  have happened, the entry rule relaxes to buying the strongest
  short-term momentum asset that is still above its slow mean, in a
  smaller size, until the floor is comfortably cleared.

The bot speaks the bars-replay line protocol directly: it reads a
``hello`` line, then one ``batch`` line per bar (bars, fills, account)
from stdin, and answers each batch with one ``reply`` line echoing the
batch ``seq`` and carrying its ``orders``.  Orders decided on a batch
fill at the next bar's open.  Everything is deterministic: no clocks,
no randomness, no network, no files.
"""

import json
import sys
from collections import deque

# --- strategy parameters -------------------------------------------------
ENTRY_LOOKBACK = 24        # Donchian entry channel, bars
EXIT_LOOKBACK = 12         # Donchian exit channel, bars
MEAN_LOOKBACK = 24         # slow-mean trend filter, bars
ATR_LOOKBACK = 14          # Wilder ATR period, bars
STOP_ATR = 1.4             # hard stop distance below entry, in ATRs
TRAIL_ATR = 1.8            # trailing stop below peak close, in ATRs
RISK_FRACTION = 0.009      # equity risked per position against its stop
MAX_WEIGHT = 0.22          # largest single position, fraction of equity
MIN_WEIGHT = 0.05          # smallest position worth taking
MAX_EXPOSURE = 0.88        # largest total invested fraction of equity
MAX_POSITIONS = 5
COOLDOWN_BARS = 3          # bars to sit out after exiting a symbol
MAX_SLIPPAGE_BPS = 250

# Activity-floor relaxation: after this many tradable bars, if fewer
# than FLOOR_TRADES orders have been placed, take momentum entries.
FLOOR_AFTER_BARS = 36
FLOOR_TRADES = 10
FLOOR_WEIGHT = 0.08
MOMENTUM_LOOKBACK = 12


class SymbolState:
    """Rolling bar history and per-position bookkeeping for one symbol."""

    __slots__ = (
        "closes", "highs", "lows", "atr", "prev_close",
        "entry_price", "peak_close", "cooldown_until", "pending",
    )

    def __init__(self):
        keep = max(ENTRY_LOOKBACK, EXIT_LOOKBACK, MEAN_LOOKBACK,
                   MOMENTUM_LOOKBACK) + 2
        self.closes = deque(maxlen=keep)
        self.highs = deque(maxlen=keep)
        self.lows = deque(maxlen=keep)
        self.atr = None          # Wilder-smoothed true range, price units
        self.prev_close = None
        self.entry_price = None  # close on the bar the buy was decided
        self.peak_close = None   # highest close since entry
        self.cooldown_until = -1
        self.pending = None      # "buy" / "sell" awaiting its fill


class Bot:
    def __init__(self, hello):
        self.symbols = [s["symbol"] for s in hello["symbols"]]
        self.price_scale = {s["symbol"]: s["price_scale"]
                            for s in hello["symbols"]}
        self.quote_scale = hello["capital"]["quote_scale"]
        self.warmup_bars = int(hello.get("warmup_bars") or 0)
        self.max_orders = int(hello["caps"]["max_orders_per_bar"])
        self.state = {sym: SymbolState() for sym in self.symbols}
        self.bar_index = -1      # batches seen so far, minus one
        self.trades_placed = 0
        self.order_counter = 0

    # -- helpers ----------------------------------------------------------
    def _price(self, symbol, raw):
        return int(raw) / (10 ** self.price_scale[symbol])

    def _client_id(self, symbol, side):
        self.order_counter += 1
        return "d%d-%s-%s" % (self.order_counter, side, symbol.lower())

    def _record_bar(self, bar):
        st = self.state[bar["symbol"]]
        sym = bar["symbol"]
        high = self._price(sym, bar["h"])
        low = self._price(sym, bar["l"])
        close = self._price(sym, bar["c"])
        if st.prev_close is not None:
            true_range = max(high - low,
                             abs(high - st.prev_close),
                             abs(low - st.prev_close))
            if st.atr is None:
                st.atr = true_range
            else:
                st.atr = (st.atr * (ATR_LOOKBACK - 1) + true_range) \
                    / ATR_LOOKBACK
        st.prev_close = close
        st.closes.append(close)
        st.highs.append(high)
        st.lows.append(low)
        if st.entry_price is not None and close > (st.peak_close or 0.0):
            st.peak_close = close
        return close

    def _note_fills(self, fills):
        for fill in fills:
            st = self.state.get(fill["symbol"])
            if st is None:
                continue
            if fill["status"] == "filled":
                if fill["side"] == "buy":
                    st.entry_price = self._price(fill["symbol"],
                                                  fill["price"])
                    st.peak_close = st.entry_price
                else:
                    st.entry_price = None
                    st.peak_close = None
                    st.cooldown_until = self.bar_index + COOLDOWN_BARS
            st.pending = None

    # -- signal pieces ------------------------------------------------------
    def _channel_high(self, st):
        """Highest high of the ENTRY_LOOKBACK bars before the current one."""
        highs = list(st.highs)
        if len(highs) <= ENTRY_LOOKBACK:
            return None
        return max(highs[-ENTRY_LOOKBACK - 1:-1])

    def _channel_low(self, st):
        lows = list(st.lows)
        if len(lows) <= EXIT_LOOKBACK:
            return None
        return min(lows[-EXIT_LOOKBACK - 1:-1])

    def _slow_mean(self, st):
        closes = list(st.closes)
        if len(closes) < MEAN_LOOKBACK:
            return None
        return sum(closes[-MEAN_LOOKBACK:]) / MEAN_LOOKBACK

    def _exit_reason(self, st, close):
        if st.atr is None or st.entry_price is None:
            return None
        if close <= st.entry_price - STOP_ATR * st.atr:
            return "hard-stop"
        if st.peak_close is not None and \
                close <= st.peak_close - TRAIL_ATR * st.atr:
            return "trailing-stop"
        channel_low = self._channel_low(st)
        if channel_low is not None and close < channel_low:
            return "channel-exit"
        return None

    def _position_weight(self, st, close):
        """ATR risk sizing: risk a fixed equity slice against the stop."""
        if st.atr is None or close <= 0:
            return MIN_WEIGHT
        stop_fraction = STOP_ATR * st.atr / close
        if stop_fraction <= 0:
            return MAX_WEIGHT
        weight = RISK_FRACTION / stop_fraction
        return max(MIN_WEIGHT, min(MAX_WEIGHT, weight))

    # -- main step ----------------------------------------------------------
    def on_batch(self, batch):
        self.bar_index += 1
        self._note_fills(batch.get("fills") or [])
        closes = {}
        for bar in batch.get("bars") or []:
            if bar["symbol"] in self.state:
                closes[bar["symbol"]] = self._record_bar(bar)

        orders = []
        if self.bar_index < self.warmup_bars:
            return orders  # warmup bars: build history, place nothing

        account = batch["account"]
        equity = int(account["equity_quote_units"])
        cash = int(account["cash_quote_units"])
        held = {p["symbol"]: int(p["qty"])
                for p in account.get("positions") or []
                if int(p["qty"]) > 0}
        invested = max(0, equity - cash)

        # Exits first: free up slots and cash before considering entries.
        for symbol in self.symbols:
            st = self.state[symbol]
            if symbol not in held or st.pending is not None:
                continue
            if symbol not in closes:
                continue
            if st.entry_price is None:
                # Position we did not see fill (should not happen);
                # anchor the stops at the current close.
                st.entry_price = closes[symbol]
                st.peak_close = closes[symbol]
            if self._exit_reason(st, closes[symbol]) is not None:
                orders.append({
                    "side": "sell",
                    "client_id": self._client_id(symbol, "sell"),
                    "symbol": symbol,
                    "qty": str(held[symbol]),
                    "max_slippage_bps": MAX_SLIPPAGE_BPS,
                })
                st.pending = "sell"
                self.trades_placed += 1

        # Entries: rank fresh Donchian breakouts by ATR-normalised
        # penetration of the channel top.
        selling = {o["symbol"] for o in orders}
        open_slots = MAX_POSITIONS - len([s for s in held
                                          if s not in selling])
        candidates = []
        for symbol in self.symbols:
            st = self.state[symbol]
            if symbol in held or st.pending is not None:
                continue
            if symbol not in closes or self.bar_index <= st.cooldown_until:
                continue
            close = closes[symbol]
            channel_high = self._channel_high(st)
            mean = self._slow_mean(st)
            if channel_high is None or mean is None or st.atr is None:
                continue
            if close > channel_high and close > mean:
                strength = (close - channel_high) / st.atr
                candidates.append((strength, symbol))
        candidates.sort(reverse=True)

        for _strength, symbol in candidates:
            if open_slots <= 0 or len(orders) >= self.max_orders:
                break
            st = self.state[symbol]
            weight = self._position_weight(st, closes[symbol])
            notional = int(equity * weight)
            room = int(equity * MAX_EXPOSURE) - invested
            notional = min(notional, room, cash)
            if notional < equity * MIN_WEIGHT * 0.5:
                continue
            orders.append({
                "side": "buy",
                "client_id": self._client_id(symbol, "buy"),
                "symbol": symbol,
                "notional_quote_units": str(notional),
                "max_slippage_bps": MAX_SLIPPAGE_BPS,
            })
            st.pending = "buy"
            invested += notional
            cash -= notional
            open_slots -= 1
            self.trades_placed += 1

        # Activity floor: late in the window with too few trades, take
        # the strongest momentum name still above its slow mean.
        tradable = self.bar_index - self.warmup_bars
        if (not orders and tradable >= FLOOR_AFTER_BARS
                and self.trades_placed < FLOOR_TRADES
                and open_slots > 0):
            best = None
            for symbol in self.symbols:
                st = self.state[symbol]
                if symbol in held or st.pending is not None:
                    continue
                if symbol not in closes:
                    continue
                if self.bar_index <= st.cooldown_until:
                    continue
                closes_list = list(st.closes)
                if len(closes_list) <= MOMENTUM_LOOKBACK:
                    continue
                mean = self._slow_mean(st)
                close = closes[symbol]
                if mean is None or close <= mean:
                    continue
                momentum = close / closes_list[-MOMENTUM_LOOKBACK - 1] - 1.0
                if best is None or momentum > best[0]:
                    best = (momentum, symbol)
            if best is not None and best[0] > 0:
                symbol = best[1]
                notional = min(int(equity * FLOOR_WEIGHT), cash)
                if notional > 0:
                    orders.append({
                        "side": "buy",
                        "client_id": self._client_id(symbol, "buy"),
                        "symbol": symbol,
                        "notional_quote_units": str(notional),
                        "max_slippage_bps": MAX_SLIPPAGE_BPS,
                    })
                    self.state[symbol].pending = "buy"
                    self.trades_placed += 1

        return orders[:self.max_orders]


def main():
    bot = None
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        message = json.loads(line)
        kind = message.get("type")
        if kind == "hello":
            bot = Bot(message)
        elif kind == "batch":
            orders = bot.on_batch(message) if bot is not None else []
            out.write(json.dumps({
                "type": "reply",
                "seq": message["seq"],
                "orders": orders,
            }) + "\n")
            out.flush()
        elif kind == "done":
            break


if __name__ == "__main__":
    main()
