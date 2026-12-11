# Senja Pagi — build notes

Bot for make.fun's Pump.fun 6H Paper Sprint, sponsor azazex instance
(slug 5e97103c, pumpfun-replay/v2, net PnL on a 6-hour Pump.fun replay,
10 SOL paper money, max 5 open positions). New instance of the same bounty
Akun 4 entered before as "Sinar Pagi" (round 1) and "Fajar Pagi" (round 2,
submission 01a263e0-5a56-7202-9191-777231cdef21, dev -0.0528 SOL). Same
proven approach, rewritten in this session for this instance's kit.

## What the bot does

- Buys a fresh coin at the earliest moment the 1%-of-real-reserve size cap
  lets a 0.01 SOL order in, but only when the coin's very first trade was at
  most 1 SOL (an organic start; a giant first buy means insiders already
  moved the price before any bot can enter).
- Passes a coin whose price already ran 50% above where it was first seen —
  the move is over, never chase it.
- Sells on a +20% take-profit, or after holding 150 slots if the profit
  never comes. No stop-loss, no trailing stop: backtests showed both cost
  more than they save on this data.
- Every decision is exact integer math on the reserves the harness reports.
  No clock, no environment, no randomness, so two runs agree byte for byte.
- When free cash is short, a coin is left undecided instead of being passed
  for good — cash frees up as positions close, and the coin is still inside
  its 40-trade decision window.

## How it was tuned (this instance's dev window, `grade-local --driver process`)

| version | idea | dev net PnL (SOL) |
| --- | --- | --- |
| base | organic start, TP +20%, hold 150 slots | -0.0534 |
| tp15 | same, TP +15% | -0.0596 |
| tp25 | same, TP +25% | -0.0683 |

The 2-slot order latency is what kills momentum chasing: the spike that
makes a coin buyable is already over by the time a fill lands. The dev
window is a small, hard sample (the house equal-weight baseline scores
about -0.02 SOL on it); the final window is fresh live data, so the goal
here is a principled near-breakeven dev score with small drawdown, not a
dev-overfit number.

## Grade results (base, this instance's kit)

- Dev: net PnL -0.053352625 SOL (return -0.53%, 90% interval -0.114 ..
  +0.0005 SOL), 484 fills / 242 coins, 242 round trips, win rate 29.8%,
  max drawdown 0.006480813 (0.65%), fees 0.0605 SOL curve + 0.0518 SOL tx.
  Guardrails met (242 koin ≥ 0.01 SOL round trip, drawdown ok).
  action_log_sha256 2cf746e10afafdd29788d7d3045816cede89553d1d111ccc77b423bf595c2661
  result_sha256 469d1ac0cf80b97babaed88a877bd1fe9283e18c81bea171217cfe8f058cf87e
- L1 regrade reproduced byte for byte.

## Files

- `main.ts` — the entrypoint and the whole strategy.
- `vendor/makefun-bot.ts` — the kit's own protocol shim, copied verbatim
  from this bounty instance's kit SDK (the kit's docs say to vendor it this way).
- `LICENSE` — MIT. `README.md` — badges and run instructions.
- `.makefun/owner.json` — proves the repo belongs to Akun 4's wallet.
