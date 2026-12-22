# solana-donchian-atr-1h

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ikun52521-max/solana-donchian-atr-1h/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ikun52521-max/solana-donchian-atr-1h/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for hourly Solana bars: long-only Donchian
channel breakouts (24-bar entry channel, 12-bar exit channel) filtered by a
slow mean, with ATR-based position sizing — each position risks a fixed
slice of equity against its initial ATR stop — plus ATR hard and trailing
stops. Candidates are ranked by ATR-normalised breakout strength, at most
five positions are held, and a late-window momentum fallback keeps the
trade count above the competition's activity floor. It speaks the
bars-replay line protocol directly on stdin/stdout: a `hello` line, one
`batch` line per bar, and one `reply` line of `orders` per batch.

## Run it

```sh
python3 main.py
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=hyfder3x&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
