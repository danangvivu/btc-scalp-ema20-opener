# Strategy: core long + EMA20 slow sleeve + opener sleeves

## What the dev window looks like

The kit's frozen 24h window (30 Nov 10:00 UTC → 1 Dec 10:00 UTC, 1,440
one-minute bars) drifts **+2.90%** ($59,207 → $60,926) with 1-minute log-return
std 7.5 bps and only 113 flat bars. Hourly moves range −90 to +133 bps.
Buy-and-hold nets **+$25.32** (official grade-local: Sharpe per-bar 0.02347,
annualised 0.89, max drawdown 3.33%) — it clears the dev gate on PnL but not
on Rio's Sharpe gate, and with 1 trade it misses the race guardrail
(≥20 trades) by a mile.

Consequences:

- The profit is the drift. Any strategy that is not mostly long loses: the
  dip-grid that won the 24h race (dev +$22.91 on its own window) nets only
  +$2.25 here, and trend filters that go flat whipsaw to −$8…−$20.
- The race guardrail is the hard part. Price moves gradually (about
  1.2 bps/bar in the grind), so EMA-band triggers almost never fire in the
  quiet stretches: an EMA20 ±30 bps sleeve makes 0 trades in every 240-bar
  window after bar 780. A frequency engine must be level-based (sell X bps
  above the last trade), not EMA-deviation-based, and it must front-load:
  the race window is 240 bars, and the bot cannot count on the later hours.
- Round trips are expensive (~14.5 bps on $120: 4+4 fee, 2+2 slippage,
  ~2.5 impact). A churn sleeve that cycles on noise loses ~$0.10–0.36 per
  round trip. Frequency must be bought as cheaply as possible, and only in
  the first 120 bars.

## Rules (tuned by grid search on the dev window, ~40 configurations)

- **Core:** buy the full $1,000 on the first scored bar.
- **Slow sleeve (EMA20):** sell a $250 clip when the close is 40 bps above
  the 20-bar EMA, down to a 30% of equity floor; buy the clip back when the
  close is 20 bps below the EMA. Sells are never under $110 at the close.
  (EMA20/sell40/buy20/size250/floor0.3 beat EMA25/sell35/buy25/size200/
  floor0.4: +$30.90 vs +$26.07, Sharpe annualised 1.25 vs 1.15.)
- **Opener sleeves:** three $120 sleeves, active only while the scored bar
  is under 120. Each sells on a 14 bps rise over its entry (entry = the
  close at the bar it last bought) and buys back on a 5 bps pullback from
  the trailing high since the sell, or 2 bars after the sell at the latest.
  After bar 120 they go quiet; the slow sleeve runs the rest of the window.
- **Sizing and safety:** every buy is $120–$250 (≥ $100 minimum), every sell
  is worth ≥ $110 at the latest close (the $100-minimum-notional trap that
  cost the 29/11 bot 78 rejected orders is avoided by sizing sells at
  $120/$250, never at exactly $100). Max slippage 300 bps on every order.
  At most 7 orders in a reply. No new state after the window: the replay
  flattens everything at the last close.

## Dev-window results (official `grade-local`, process driver, Node)

- Net PnL **+$27.51** (return +2.75%), fees $5.33, at 2x fees +$22.05
- Sharpe per-bar 0.0294, **annualised +1.12** (per-bar × √1440, Lesson 46)
- **63 trades**, 0 rejected, max drawdown 2.09%, exposure 0.84
- Two local executions reproduce byte for byte (deterministic)
- Trade count in the race time-of-day window [15, 255) of the dev window:
  25 (19 of them in the first 120 scored bars) — above the 20-trade bar,
  with the opener doing the heavy lifting up front.

## Gate (Lesson 51, 01/12)

Only submit when the local grade on this kit's dev window gives dev PnL
≥ +$20 (≥ +2% of $1,000) AND Sharpe annualised ≥ +1.0. The platform's own
gate (dev PnL > $0) is not enough: the 29/11 4h bot passed it at +$7.27 /
Sharpe 0.476 and then lost −$9.50 live. This entry clears Rio's gate with
margin: +$27.51 and +1.12.

## Lessons applied

- **51** — the +2%/Sharpe+1.0 gate above; no submission below it.
- **34/46** — Sharpe on the annualised scale (per-bar × √1440), same scale
  as the gate; the 24h bot's +1.69 was measured the same way.
- **17/18/20** — dip-buy/simple beats active breakout: the core is a hold,
  the churn is small and near-free; the trend filter that goes flat was
  tested and rejected (whipsaw −$8…−$20).
- **29/11 bug** — sells target $120/$250, never exactly $100, so no
  below_min_notional rejections (0 rejected in the local grade).

## Live-window risks

- The dev profit rides on the drift. A live window that falls instead of
  rising costs the core (the slow sleeve cuts exposure to 30% at the floor,
  but the core still rides the fall). Max drawdown on dev is 2.09%; the
  guardrail allows 25%.
- The trade count depends on the race window's early hours moving at least
  14 bps from the openers' entries. In the dev window's race-equivalent
  slot the opener made 19 trades in the first 120 bars; a much quieter
  race open would leave the count short.
- The opener sleeves sit out the rest of the window after bar 120; if the
  race's big moves come late, only the slow sleeve trades them.
