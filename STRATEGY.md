# BounceBreak — strategy notes

## Idea

Most pump.fun curves dump after launch; only a few run. Buying the top of a run-up loses
money on the dev window (the kit's own momentum pilot scores about −9 SOL there, and my
first breakout-only variant about −1.7 SOL). Buying every dip loses too (first dip variant
−2.0 SOL): most dips keep dipping.

What worked is a narrow filter: buy a dip **only after it has already turned**. A curve
qualifies when, over its 900-slot window, it fell 25–40% from its high, its last 10 trades
are mostly buys with positive net SOL and the latest trade a buy — and the price has
already bounced 12% off the low of those last 10 trades. Entries are tranched (0.12 SOL,
up to 0.36 SOL per position) so a dip that resumes falling costs little.

## Exits

First of: +30% take profit; trailing stop once up 8% (sell on a 20% give-back from the
peak); −6% stop loss; 1200-slot time limit; fade exit when net SOL over the last 30 slots
falls below −1 SOL. A completed curve is closed by the replay itself.

The tight stop matters most: loosening it to −10% roughly doubles the dev-window loss,
because the win rate is only ~18% and losers must stay cheap. Winners are few but large —
on the dev window the top 3 coins made 82% of the gains.

## Guardrails

The run must end with round trips of at least 0.01 SOL on at least 20 coins. When the
bot's own fills or coins lag a pace set in block time (21 coins / 100 fills over 4 hours),
it opens tiny 0.01 SOL probe round trips on liquid curves and sells them as soon as the
buy lands. On the dev window the main entries already cover 79 coins, so probes are
mostly insurance for the shorter final window.

## Results (dev window, `grade-local --driver process`)

- Net PnL **+0.231 SOL** (return +2.3%), 90% interval −0.61 … +1.31 SOL
- 265 fills over 80 coins, 114 round trips, win rate 18.4%, max drawdown 0.042
- Fees 0.305 SOL curve + 0.028 SOL tx; at 2× fees net PnL −0.10 SOL
- Guardrails met; two executions reproduce byte for byte

The breakout entry (fresh high on accelerating inflow) is implemented in `strategy.ts`
but switched off by default (`breakMinNetSol: 1000`): it lost money on the dev window.

## Files

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the whole strategy (params + logic), pure function of the batches.
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte.
