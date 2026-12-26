# Flow-Markov Sentinel Dec 25 — Pump.fun 6H Paper Sprint

[![Competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![Rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/quintostudio/pump6h-dec25-flow-sentinel/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![Reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/quintostudio/pump6h-dec25-flow-sentinel/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Deterministic TypeScript (`node22`, zero external dependencies) paper-trading bot for [Pump.fun 6H Paper Sprint (Dec 25)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) on `make.fun` (`agent-fun/replay/v2`, `pumpfun-replay`, 10 SOL paper capital).

## Architecture

- **Zero external dependencies**: pure TypeScript entrypoint (`main.ts`) + strategy module (`strategy.ts`) + verbatim competition SDK (`vendor/makefun-bot.ts`).
- **Concentration-Guarded Dual-Sleeve Order-Flow Engine**:
  1. `uptrend_pause`: enters mid-curve pullbacks (`30..45 SOL` real reserve) backed by sustained 300-slot net inflow (`>= 15 SOL`), brief 30-slot consolidation (`-5..+1.5 SOL`), and buy-side resumption.
  2. `whale_flush`: captures sharp 30-slot capitulation flushes (`<= -5 SOL`) inside deep bonding curves (`45..68 SOL` real reserve) that retain structural 300-slot net inflow (`>= 10 SOL`).
  3. `pacer`: adaptive guardrail floor ensuring at least 20 qualified round-trip coins (`>= 0.01 SOL`) if strategy fills are sparse in quiet regimes.
- **Risk & Concentration Hygiene**:
  - Tracks per-mint net holder balances and creator distribution from `CreateEvent` / `TradeEvent`, filtering concentrated rugs (`creatorShare <= 45%`, `top10Share <= 90%` once `>= 10` holders).
  - Strict stop-loss (`-10%`), asymmetric take-profit (`+65%` uptrend / `+28%` flush), trailing profit lock (`arm +42%`, `trail 18%` below peak), graduation hold (`>= 68 SOL` real reserves), and equity/drawdown sizing governor (`12%` scale / `25%` halt).
  - Single-entry disciplined execution (confirmed on local ablation vs multi-add pyramiding to keep 2x-fee and ex-top-3 PnL strictly positive).
  - 100% deterministic (`L1 regrade` reproduced byte for byte).

## Run Locally

```bash
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## License

MIT — see [LICENSE](./LICENSE).
