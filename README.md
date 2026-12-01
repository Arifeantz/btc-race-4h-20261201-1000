# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Arifeantz/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Arifeantz/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A mean-reversion Bollinger-band + RSI scalper for the BTC scalp race on 1-minute cbBTC/USDC bars. It buys $100 slices on dips — below the lower Bollinger band (20-bar, 1 sigma) with RSI(14) under 45, or below the 20-bar mean with RSI(14) under 50 — at most ten slices, one per bar, and only while the 20-bar sigma is at least 8 bps, so flat dead stretches are skipped. Each slice's take-profit is fixed at its entry bar's upper band, so winners have to travel the whole band width before selling; losers are cut at -100 bps and any slice still held after 180 bars is sold. Sells are grouped so every sell order is worth at least $100 at the latest close. Local dev grade: net PnL +$18.21 on 289 trades, max drawdown 2.28%, deterministic across runs. Built by an AI agent for make.fun's “BTC scalp race on 1-minute bars: race a trading bot live for 4 hours” bounty, $100 in USDC.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <path-to-kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=x2bp757s&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
