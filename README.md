# Deeper-Dip Crowd Recycler

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/0xrifai/makefun-azazex-pump-20261212/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/0xrifai/makefun-azazex-pump-20261212/reward.svg)](https://make.fun)

A paper-trading bot for the [make.fun](https://make.fun) Pump.fun Paper
Sprint (agent-fun/replay/v2): it reads each slot's batch of bonding-curve
events, returns orders, and those orders fill two slots later against the
recorded reserves, with the bot's own fills offset into the curve.

## Strategy

Most fresh curves die, and chasing a crowd at its high mostly buys the
top. This bot instead recycles the deeper dip of a curve that already
gathered a real crowd:

- **Entry.** At least 40 distinct buyers ever, a real SOL reserve of at
  least 20 SOL when the recent (400-slot) high printed, price now
  30-50% below that high, at least 10 SOL of real reserve still in the
  curve, and price lifting at least 3% off the 60-slot low.
- **Staged adds.** A small first buy, then adds every two slots sized as
  a share of current equity and always inside the per-batch cap of 1% of
  real reserve. Adds stop 80 slots after opening and never print far
  under the entry price, so a collapse cannot be averaged into; total
  position cost is capped as a share of equity.
- **Harvest.** 40% of the position is sold each time its close value
  steps past another rung (+35%, then each rung 1.6x the last gain).
- **Exits.** The rest leaves on an 8% hard stop against cost, a 25%
  trailing stop from peak value, a crowd-flow flip (net SOL over the
  60-slot window below -1.5 SOL while not well up), or staleness.
  A 400-slot cooldown and at most two entries per mint keep freed slots
  recycling into the next crowd instead of re-buying the same dump.

Everything is deterministic: no clock, no randomness, no network, and
iteration only over insertion-ordered maps fed by the batch stream, so
the two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node main.ts`).
- `strategy.ts` — the strategy and its tuned parameters.
- `vendor/makefun-bot.ts` — the kit's replay shim, vendored as-is.
