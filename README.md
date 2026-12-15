# Second-Wave Confirmation Scalper — Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/pasukangaming/pump-fun-dec15-sprint-20261215/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/pasukangaming/pump-fun-dec15-sprint-20261215/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(10 SOL paper capital, 6-hour final replay window, ranked by net PnL).

## Strategy

Most fresh pump.fun coins die in their first wave. This bot waits for a
*second wave*: a young coin whose recent order flow shows broad, sustained
buying — several distinct buyers, buy-dominated volume, no single whale
dominating — with moderate upward momentum that has not already run away
from its first-seen price. It takes one small position per coin (sized under
the 1%-of-real-reserve order cap), keeps at most four positions open, and
exits the whole position on take-profit, a tight stop-loss, a trailing
give-back once in profit, a flow flip to sell dominance, or time stops.

A pace keeper watches the guardrail (round trips of at least 0.01 SOL on at
least 20 coins in the final window): if distinct entries lag a linear pace,
it places tiny short-lived probes on the healthiest available coins so the
guardrail is met even in a quiet 6-hour window, without committing real size.

Everything is deterministic: no clock, no randomness, no network. Decisions
come only from the hello/batch/orders slot stream the harness delivers.

## Run

The grader runs `node main.ts` (Node 22.18+). `vendor/makefun-bot.ts` is the
kit's SDK shim, vendored unchanged.

## License

MIT — see [LICENSE](LICENSE).
