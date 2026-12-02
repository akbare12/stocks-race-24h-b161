# stocks-race-24h-b161

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400) [![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b161/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400) [![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b161/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Deterministic long-only bot for the stocks race: a TSLAX/QQQX sleeve held
most of the window, an NVDAX momentum scalp with fixed take-profit, stop and
age exits, and a small SPYX pacer that keeps the filled-trade count over the
guardrail bar. It speaks agent-fun/bars-replay/v1 through the vendored SDK
shim in `vendor/makefun-bars.ts`; run it with `node main.ts`.
