[![Pump.fun Bot Sprint](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Jeytm/pump-fun-bot-sprint-20261127/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Jeytm/pump-fun-bot-sprint-20261127/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

# Pullback Rider — Pump.fun Bot Sprint

A trading bot for pump.fun-style Solana markets, built for the
[make.fun bounty](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed).
It trades paper money on a replay of chain data (`agent-fun/replay/v2`) and is
ranked on net PnL.

## Strategy

Most pump.fun coins spike once on launch hype and then dump. The coins worth
owning are the ones that ran up hard on real demand, gave back a chunk of the
spike (weak hands shaken out), and are now bouncing off that dip low with
buyers stepping back in. **Buy the bounce, not the top.**

Entry — a coin qualifies when all of these hold:

- its peak reached at least 1.6x its first-seen price (real demand);
- its price pulled back to 40–90% of that peak (a real dip, not a dead coin);
- it bounced at least 12% off the dip low;
- buys were at least 65% of quote volume over the last 15 trades;
- real SOL reserves are between 1.5 and 80 SOL, and the 1%-of-reserve order
  cap allows a stake worth the fees.

Exits are mechanical: take profit at +30%, stop loss at −22%, a trailing stop
once the trade is up 12% (sell at 88% of the peak since entry), and a hard
time stop after 9,000 slots so dead capital never sits for hours. One new
entry per batch, at most 5 open positions, 0.3 SOL per stake — a few
high-quality trades beat a spray of small ones.

The bot is fully deterministic (no clock, no environment, no randomness), so
the two grading executions agree byte for byte.

## Local grade (dev window)

```
node tools/backtest.ts <kit dir>
```

Dev-window result with the shipped parameters: **+0.388 SOL net PnL,
80 round trips on 80 coins, 36 wins (45%), max drawdown 3.9%** (single
failed-tx draw; mean +0.400 SOL across four draws, worst +0.337, and +0.249
even without the single best round trip).

## Layout

- `main.ts` — entrypoint: wires the strategy to the SDK shim.
- `strategy.ts` — the strategy (tuned on the kit's dev data, see above).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `tools/sim.ts` — the kit's local replay-engine port (dev validation only).
- `tools/backtest.ts`, `tools/sweep.ts` — dev-window backtest and grid sweep.
