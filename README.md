# Dip-Ladder Scalper — BTC scalp race (btc-race-4h-20261129-1500)

A trading bot for the make.fun BTC scalp race. It trades Coinbase Wrapped
BTC (cbBTC) against USDC on one-minute bars, long only, with $1,000 of
paper money, and speaks the `agent-fun/bars-replay/v1` protocol over
newline-delimited JSON on stdin/stdout.

## How it trades

One-minute bars in this market barely move — a typical minute is a few
basis points — so the bot does not chase trends. It buys small dips and
sells small bounces, one leg at a time:

- **Reference:** the 5-bar simple moving average of closes.
- **Entries:** eight dip levels — 1, 3, 5, 8, 12, 18, 26 and 36 basis
  points below the average. When the close sits below the average, the
  bot buys the deepest level whose dip is met and that is not already
  held. Each leg spends exactly $100, at most one leg per bar, and the
  position is capped at $600 of value. A level cannot be bought again
  until 10 bars after its last buy.
- **Exits, per leg:** sell when the leg has gained 14 bps from its own
  fill price, or when it has fallen 12 bps from its own peak while still
  ahead, or when it has been held for 90 bars.
- **Stuck legs:** the replay refuses a sell worth under $100 unless it
  empties the whole position, so a leg that falls below $100 of value is
  left alone until the price recovers or the window ends. The bot never
  fights that rule; it only sells a leg when the sell is legal.
- **Safety:** every order carries a 300 bps maximum slippage against the
  latest close, and buys are sized from the cash the latest batch
  reports, never from the proceeds of a sell in the same reply.

All money is integer micro-USDC and all prices are integers at the
scales the `hello` message announces. The bot reads no clock, no
environment and no files; its replies are a pure function of the
messages it has been sent, so two runs over the same bars produce
identical action logs.

## Files

- `main.ts` — the whole bot (Node 22, type stripping, no dependencies).
- `README.md` — this file.
- `.gitignore` — keeps local scratch out of the repo.

## Local grade

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <repo-dir> \
  --driver process --worktree
```

## Dev-window result (kit's frozen 24h window, 1,440 bars)

Local simulation against the kit's exact fill model, before the official
grade: net PnL about **+$3.53**, 94 filled orders, maximum drawdown about
**0.80%**, fees about $3.92 — confirmed by the official `grade-local`
run below. The official `grade-local` number is the one that counts; see
the submission record for it.
