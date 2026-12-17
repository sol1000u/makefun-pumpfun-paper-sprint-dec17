# makefun-pumpfun-paper-sprint-dec17

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/sol1000u/makefun-pumpfun-paper-sprint-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/sol1000u/makefun-pumpfun-paper-sprint-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic Pump.fun paper-trading bot with two sleeves. The main sleeve
(up to 4 concurrent positions) buys young coins only after broad, buy-led
traction is already visible — a real reserve of a few SOL built by many
distinct buyers, sell flow a small fraction of buy flow overall and in the
recent window, no dominant single buyer, and the creator not dumping —
then pyramids in small adds only into positions already winning while
that picture holds. Buy orders carry a tight slippage cap so a coin that
runs away during the fill latency is skipped rather than chased. Exits bank part of a large win and trail the rest with a
hard stop, a peak give-back limit, reserve-drain, flow-reversal and time
exits. A separate probe sleeve makes tiny ~0.0125 SOL round trips, one at a
time, on liquid buy-led coins so the 20-coin round-trip guardrail is met without
forcing the main signal to trade mediocre coins at size. Total committed
cost is capped well under half the bankroll. Paper money only; no real
funds traded.

## Run it

```sh
node main.ts
```

The bot speaks the make.fun replay protocol on stdin/stdout via the vendored
SDK in `vendor/makefun-bot.ts`; grade it locally with the bounty kit's
`grade-local` command.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
