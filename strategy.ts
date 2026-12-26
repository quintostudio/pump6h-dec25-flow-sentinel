import type {
  Batch,
  Bot,
  BotState,
  Fill,
  OrderInput,
  Pubkey,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';
import { BPS, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

type Sleeve = 'none' | 'uptrend_pause' | 'whale_flush' | 'pacer';

interface TapeSample {
  slot: number;
  rqSol: number;
  isBuy: boolean;
  quoteSol: number;
}

interface MintBook {
  seenCreate: boolean;
  creator: Pubkey | null;
  creatorSold: boolean;
  nets: Map<Pubkey, bigint>;
  tape: TapeSample[];
  entrySlot: number;
  lastAddSlot: number;
  peakPnl: number;
  sleeve: Sleeve;
  pendingSleeve: Sleeve;
  entries: number;
  adds: number;
  pacerUsed: boolean;
  openCostLamports: bigint;
  lastFeeBps: bigint;
}

export interface Dec25SentinelConfig {
  // Sleeve 1: Uptrend pause continuation
  upRqMin: number;
  upRqMax: number;
  upNet300Min: number;
  upNet30Min: number;
  upNet30Max: number;
  upBuySlipBps: number;
  upStakeSol: number;
  upTakeProfit: number;
  upStopLoss: number;
  upTimeoutSlots: number;

  // Sleeve 2: Whale flush snapback
  flushRqMin: number;
  flushRqMax: number;
  flushNet30Max: number;
  flushNet300Min: number;
  flushBuySlipBps: number;
  flushStakeSol: number;
  flushTakeProfit: number;
  flushStopLoss: number;
  flushTimeoutSlots: number;

  // Confirmation pyramid adds (press winners only)
  maxAdds: number;
  addDelaySlots: number;
  addMinPnl: number;
  addMaxRqSol: number;
  addStakeSol: number;
  maxPositionShareOfEquity: number;

  // Holder / creator hygiene & exits
  maxCreatorShare: number;
  maxTop10Share: number;
  minHoldersForFilter: number;
  trailArmPnl: number;
  trailDropFromPeak: number;
  gradHoldRqSol: number;
  profitGraceSlots: number;

  // Guardrail pacer (20+ qualified coins >= 0.01 SOL)
  pacerTargetCoins: number;
  pacerStartSec: number;
  pacerStakeLamports: bigint;
  pacerTimeoutSlots: number;

  // Portfolio drawdown governor
  ddScaleThreshold: number;
  ddHaltThreshold: number;
}

export const DEFAULT_CONFIG: Dec25SentinelConfig = {
  upRqMin: 30.0,
  upRqMax: 45.0,
  upNet300Min: 15.0,
  upNet30Min: -5.0,
  upNet30Max: 1.5,
  upBuySlipBps: 300,
  upStakeSol: 0.45,
  upTakeProfit: 0.65,
  upStopLoss: 0.10,
  upTimeoutSlots: 240,

  flushRqMin: 45.0,
  flushRqMax: 68.0,
  flushNet30Max: -5.0,
  flushNet300Min: 10.0,
  flushBuySlipBps: 0,
  flushStakeSol: 0.55,
  flushTakeProfit: 0.28,
  flushStopLoss: 0.10,
  flushTimeoutSlots: 90,

  maxAdds: 0,
  addDelaySlots: 6,
  addMinPnl: 0.08,
  addMaxRqSol: 66.0,
  addStakeSol: 0.55,
  maxPositionShareOfEquity: 0.20,

  maxCreatorShare: 0.45,
  maxTop10Share: 0.90,
  minHoldersForFilter: 10,
  trailArmPnl: 0.42,
  trailDropFromPeak: 0.18,
  gradHoldRqSol: 68.0,
  profitGraceSlots: 20,

  pacerTargetCoins: 23,
  pacerStartSec: 9000,
  pacerStakeLamports: 12_500_000n,
  pacerTimeoutSlots: 15,

  ddScaleThreshold: 0.12,
  ddHaltThreshold: 0.25,
};

const QUALIFY_BUY_MIN = 10_000_000n;
const MIN_ORDER_QUOTE = 11_000_000n;
const MAX_TAPE_LEN = 360;

function estimateNetSell(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  feeBps: bigint,
): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * feeBps + BPS - 1n) / BPS;
  return gross > fee ? gross - fee : 0n;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.max(0, Math.floor(sol * 1_000_000_000)));
}

function computeConcentration(mb: MintBook): {
  holders: number;
  top10Share: number;
  creatorShare: number;
} {
  const balances: bigint[] = [];
  let total = 0n;
  for (const bal of mb.nets.values()) {
    if (bal > 0n) {
      balances.push(bal);
      total += bal;
    }
  }
  if (total <= 0n) return { holders: 0, top10Share: 0, creatorShare: 0 };
  balances.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  let top10 = 0n;
  const k = balances.length < 10 ? balances.length : 10;
  for (let i = 0; i < k; i++) top10 += balances[i]!;
  const creatorBal = mb.creator !== null ? (mb.nets.get(mb.creator) ?? 0n) : 0n;
  const denom = Number(total);
  return {
    holders: balances.length,
    top10Share: Number(top10) / denom,
    creatorShare: creatorBal > 0n ? Number(creatorBal) / denom : 0,
  };
}

export function createDec25SentinelStrategy(
  overrides: Partial<Dec25SentinelConfig> = {},
): Bot {
  const cfg: Dec25SentinelConfig = { ...DEFAULT_CONFIG, ...overrides };
  const books = new Map<Pubkey, MintBook>();
  const qualified = new Set<Pubkey>();

  let peakEquity = 10n * LAMPORTS_PER_SOL;
  let startSlot = -1;
  let startTime: number | null = null;
  let lastTime: number | null = null;

  function getBook(mint: Pubkey): MintBook {
    let mb = books.get(mint);
    if (mb === undefined) {
      mb = {
        seenCreate: false,
        creator: null,
        creatorSold: false,
        nets: new Map<Pubkey, bigint>(),
        tape: [],
        entrySlot: -1,
        lastAddSlot: -1,
        peakPnl: 0,
        sleeve: 'none',
        pendingSleeve: 'none',
        entries: 0,
        adds: 0,
        pacerUsed: false,
        openCostLamports: 0n,
        lastFeeBps: 125n,
      };
      books.set(mint, mb);
    }
    return mb;
  }

  function handleFill(state: BotState, fill: Fill): void {
    const mb = books.get(fill.mint);
    if (mb === undefined) return;

    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        mb.openCostLamports += BigInt(fill.quote_lamports);
        if (mb.entrySlot < 0) {
          mb.entrySlot = fill.slot;
          mb.lastAddSlot = fill.slot;
          mb.sleeve = mb.pendingSleeve !== 'none' ? mb.pendingSleeve : 'uptrend_pause';
          if (mb.sleeve === 'pacer') {
            mb.pacerUsed = true;
          } else {
            mb.entries += 1;
          }
        } else {
          mb.adds += 1;
          mb.lastAddSlot = fill.slot;
        }
        mb.pendingSleeve = 'none';
      } else if (!state.positions.has(fill.mint)) {
        mb.pendingSleeve = 'none';
      }
      return;
    }

    if (fill.side === 'sell' && fill.status === 'filled' && !state.positions.has(fill.mint)) {
      if (mb.openCostLamports >= QUALIFY_BUY_MIN) {
        qualified.add(fill.mint);
      }
      mb.entrySlot = -1;
      mb.lastAddSlot = -1;
      mb.peakPnl = 0;
      mb.sleeve = 'none';
      mb.pendingSleeve = 'none';
      mb.adds = 0;
      mb.openCostLamports = 0n;
    }
  }

  function ingestTrade(ev: TradeEventRecord): void {
    const mb = getBook(ev.mint);
    if (mb.creator === null && ev.creator) {
      mb.creator = ev.creator;
    }
    const prev = mb.nets.get(ev.user) ?? 0n;
    const tok = BigInt(ev.token_amount);
    mb.nets.set(ev.user, ev.is_buy ? prev + tok : prev - tok);

    if (!ev.is_buy && mb.creator !== null && ev.user === mb.creator) {
      mb.creatorSold = true;
    }

    const rqSol = Number(ev.real_quote_reserves) / 1e9;
    const quoteSol = Number(ev.quote_amount) / 1e9;
    const protoBps = BigInt(ev.fee_basis_points);
    const creatorBps = BigInt(ev.creator_fee_basis_points);
    if (protoBps > 0n) mb.lastFeeBps = protoBps + creatorBps;

    mb.tape.push({
      slot: ev.slot,
      rqSol,
      isBuy: ev.is_buy,
      quoteSol,
    });
    if (mb.tape.length > MAX_TAPE_LEN) {
      mb.tape.splice(0, mb.tape.length - MAX_TAPE_LEN);
    }
  }

  function elapsedSec(slot: number): number {
    if (startTime !== null && lastTime !== null && lastTime >= startTime) {
      return lastTime - startTime;
    }
    return startSlot >= 0 ? Math.floor((slot - startSlot) * 0.4) : 0;
  }

  function recentNetFlow(mb: MintBook, slot: number, windowSlots: number): number {
    let net = 0;
    for (let i = mb.tape.length - 1; i >= 0; i--) {
      const item = mb.tape[i]!;
      if (slot - item.slot > windowSlots) break;
      net += item.isBuy ? item.quoteSol : -item.quoteSol;
    }
    return net;
  }

  return {
    onHello(state: BotState): void {
      peakEquity = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;

      for (const f of batch.fills) {
        handleFill(state, f);
      }

      const activeMints = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (startTime === null) startTime = ev.block_time;
          lastTime = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const mb = getBook(ev.mint);
          mb.seenCreate = true;
          mb.creator = ev.creator;
        } else if (ev.event === 'TradeEvent') {
          ingestTrade(ev);
          activeMints.add(ev.mint);
        } else {
          const mb = books.get(ev.mint);
          if (mb !== undefined) {
            if (mb.openCostLamports >= QUALIFY_BUY_MIN) {
              qualified.add(ev.mint);
            }
            mb.entrySlot = -1;
            mb.lastAddSlot = -1;
            mb.peakPnl = 0;
            mb.sleeve = 'none';
            mb.pendingSleeve = 'none';
            mb.adds = 0;
            mb.openCostLamports = 0n;
          }
        }
      }

      // Mark-to-market equity & drawdown governor
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const mb = books.get(mint);
        const feeBps = mb !== undefined ? mb.lastFeeBps : 125n;
        equity += estimateNetSell(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          feeBps,
        );
      }
      if (equity > peakEquity) peakEquity = equity;
      const drawdown =
        peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
      const equityScale = Math.min(2.2, Math.max(0.6, Number(equity) / 10e9));
      const riskMult =
        drawdown >= cfg.ddHaltThreshold
          ? 0
          : drawdown >= cfg.ddScaleThreshold
            ? 0.55 * equityScale
            : equityScale;

      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const busyMints = new Set<Pubkey>();
      for (const p of state.pending.values()) busyMints.add(p.order.mint);

      let cashFree = state.freeCashLamports();
      const maxPosLamports = solToLamports((Number(equity) / 1e9) * cfg.maxPositionShareOfEquity);

      // Phase 1: deterministic exits + confirmation pyramid adds on winners
      for (const [mint, pos] of state.positions) {
        if (orders.length >= batchCap) break;
        if (busyMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mb = books.get(mint);
        if (mb === undefined) continue;

        const heldSlots = mb.entrySlot >= 0 ? slot - mb.entrySlot : 0;
        const markVal = estimateNetSell(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          mb.lastFeeBps,
        );
        const cost = pos.cost_lamports > 0n ? pos.cost_lamports : 1n;
        const pnlRatio = Number(markVal - cost) / Number(cost);
        if (pnlRatio > mb.peakPnl) mb.peakPnl = pnlRatio;
        const rqSol = Number(curve.real_quote_reserves) / 1e9;

        if (mb.sleeve === 'pacer') {
          if (pnlRatio >= 0.06) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
            busyMints.add(mint);
          } else if (pnlRatio <= -0.08 || heldSlots >= cfg.pacerTimeoutSlots) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
            busyMints.add(mint);
          }
          continue;
        }

        const isFlush = mb.sleeve === 'whale_flush';
        const tp = isFlush ? cfg.flushTakeProfit : cfg.upTakeProfit;
        const sl = isFlush ? cfg.flushStopLoss : cfg.upStopLoss;
        const maxHold = isFlush ? cfg.flushTimeoutSlots : cfg.upTimeoutSlots;
        const ridingGrad = rqSol >= cfg.gradHoldRqSol;

        if (pnlRatio <= -sl) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
          busyMints.add(mint);
          continue;
        }
        if (!ridingGrad && pnlRatio >= tp) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
          busyMints.add(mint);
          continue;
        }
        if (
          !ridingGrad &&
          !isFlush &&
          mb.peakPnl >= cfg.trailArmPnl &&
          pnlRatio <= mb.peakPnl - cfg.trailDropFromPeak
        ) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 200 });
          busyMints.add(mint);
          continue;
        }
        if (!ridingGrad && heldSlots >= maxHold) {
          const slip = pnlRatio > 0 && heldSlots < maxHold + cfg.profitGraceSlots ? 0 : 2500;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slip });
          busyMints.add(mint);
          continue;
        }

        // Confirmation pyramid press on winning uptrend_pause or whale_flush
        if (
          riskMult > 0 &&
          cfg.maxAdds > 0 &&
          mb.adds < cfg.maxAdds &&
          slot - mb.lastAddSlot >= cfg.addDelaySlots &&
          pnlRatio >= cfg.addMinPnl &&
          rqSol <= cfg.addMaxRqSol &&
          pos.cost_lamports < maxPosLamports &&
          recentNetFlow(mb, slot, 30) > 0 &&
          cashFree >= MIN_ORDER_QUOTE + txFee * 2n
        ) {
          const room = maxPosLamports - pos.cost_lamports;
          const desired = solToLamports(cfg.addStakeSol * riskMult);
          const maxBuy = (state.maxBuyLamports(mint) * 98n) / 100n;
          let spend = desired < room ? desired : room;
          if (maxBuy < spend) spend = maxBuy;
          const cashLimit = cashFree - txFee * 2n;
          if (spend > cashLimit) spend = cashLimit;
          if (spend >= MIN_ORDER_QUOTE) {
            orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: 300 });
            busyMints.add(mint);
            cashFree -= spend + txFee;
          }
        }
      }

      // Phase 2: deterministic entries (Flow-Guarded Markov sleeves + adaptive pacer)
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree <= 0 || cashFree < MIN_ORDER_QUOTE + txFee * 2n) return orders;

      const elapsed = elapsedSec(slot);
      const needPacer =
        elapsed >= cfg.pacerStartSec &&
        qualified.size < cfg.pacerTargetCoins &&
        slotsFree >= 2;

      for (const mint of activeMints) {
        if (slotsFree <= 0 || orders.length >= batchCap) break;
        if (state.positions.has(mint) || busyMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mb = books.get(mint);
        if (mb === undefined || mb.tape.length < 4) continue;

        const latest = mb.tape[mb.tape.length - 1]!;
        const rq = latest.rqSol;

        let net30 = 0;
        let net300 = 0;
        for (let i = mb.tape.length - 1; i >= 0; i--) {
          const item = mb.tape[i]!;
          const age = slot - item.slot;
          const signed = item.isBuy ? item.quoteSol : -item.quoteSol;
          if (age <= 30) net30 += signed;
          if (age <= 300) net300 += signed;
          if (age > 300) break;
        }

        let sleeve: Sleeve = 'none';
        let desiredLamports = 0n;
        let buySlip = 300;

        if (riskMult > 0 && mb.entries < 1) {
          const isUpCell =
            rq >= cfg.upRqMin &&
            rq <= cfg.upRqMax &&
            net300 >= cfg.upNet300Min &&
            net30 >= cfg.upNet30Min &&
            net30 <= cfg.upNet30Max &&
            latest.isBuy;

          const isFlushCell =
            !isUpCell &&
            rq >= cfg.flushRqMin &&
            rq <= cfg.flushRqMax &&
            net30 <= cfg.flushNet30Max &&
            net300 >= cfg.flushNet300Min;

          if (isUpCell || isFlushCell) {
            const conc = computeConcentration(mb);
            const concOk =
              !mb.seenCreate ||
              conc.holders < cfg.minHoldersForFilter ||
              (conc.creatorShare <= cfg.maxCreatorShare && conc.top10Share <= cfg.maxTop10Share);
            if (concOk) {
              if (isUpCell) {
                sleeve = 'uptrend_pause';
                desiredLamports = solToLamports(cfg.upStakeSol * riskMult);
                buySlip = cfg.upBuySlipBps;
              } else {
                sleeve = 'whale_flush';
                desiredLamports = solToLamports(cfg.flushStakeSol * riskMult);
                buySlip = cfg.flushBuySlipBps;
              }
            }
          }
        }

        if (
          sleeve === 'none' &&
          needPacer &&
          !qualified.has(mint) &&
          !mb.pacerUsed &&
          rq >= 2.0 &&
          rq <= 28.0 &&
          latest.isBuy
        ) {
          sleeve = 'pacer';
          desiredLamports = cfg.pacerStakeLamports;
          buySlip = 300;
        }

        if (sleeve === 'none') continue;
        const maxBuy = (state.maxBuyLamports(mint) * 98n) / 100n;
        let spend = maxBuy < desiredLamports ? maxBuy : desiredLamports;
        const cashLimit = cashFree - txFee * 2n;
        if (spend > cashLimit) spend = cashLimit;
        if (spend < MIN_ORDER_QUOTE) continue;

        mb.pendingSleeve = sleeve;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: buySlip });
        busyMints.add(mint);
        slotsFree -= 1;
        cashFree -= spend + txFee;
      }

      return orders;
    },
  };
}
