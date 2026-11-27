// Pullback Rider — a fresh pump.fun replay bot for agent-fun/replay/v2.
//
// Idea: most pump.fun coins spike once on launch hype and then dump. The coins
// worth owning are the ones that (1) ran up hard on real demand, (2) gave back
// a big chunk of the spike (weak hands shaken out), and (3) are now bouncing
// off that dip low with buyers stepping back in. Buy the bounce, not the top.
// Exits are mechanical: take profit, stop loss, a trailing stop once the trade
// is working, and a hard time stop so dead capital never sits for hours.
//
// The harness speaks in a hello, then one batch of market events per slot,
// and the bot answers each batch with its orders. Everything here is a pure,
// deterministic function of the replay state: no clock, no environment, no
// Math.random, so the two grading executions agree byte for byte.
//
// Costs shape every number: a round trip pays ~1.25% of curve fees each way
// plus 105,000 lamports of tx fees per order, and ~2% of orders fail outright
// (tx fees paid, nothing traded). So stakes are chunky (0.2 SOL), targets are
// wide (+30% / -22%), and entries are capped at one per batch — a few
// high-quality trades beat a spray of small ones.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Peak must reach this many bps of the first-seen price (16000 = 1.6x). */
  runUpBps: number;
  /** Entry price must be at or below this many bps of the peak (7200 = 0.72x). */
  pullbackMaxBps: number;
  /** Entry price must stay at or above this many bps of the peak (4000 = 0.40x). */
  pullbackMinBps: number;
  /** Entry price must be at or above this many bps of the dip low (10600 = 1.06x). */
  bounceBps: number;
  /** Buys must be at least this share (bps) of quote volume in the last N trades. */
  buyShareMinBps: number;
  /** Trades looked back for the buy-share and dip-low windows. */
  flowWindow: number;
  /** Minimum trades seen on a mint before it can qualify. */
  minTrades: number;
  /** Real SOL reserves must be at least this (lamports) to be tradable. */
  minRealLamports: bigint;
  /** Real SOL reserves must be at most this (lamports) — still early. */
  maxRealLamports: bigint;
  /** SOL to spend per entry (lamports). */
  stakeLamports: bigint;
  /** Skip the entry when the 1%-of-reserve cap allows less than this. */
  minStakeLamports: bigint;
  /** Sell everything at this many bps of the entry price (13000 = +30%). */
  takeProfitBps: number;
  /** Sell everything at this many bps of the entry price (7800 = -22%). */
  stopLossBps: number;
  /** Trailing stop arms once price reaches this many bps of entry. */
  trailArmBps: number;
  /** Once armed, sell when price falls to this many bps of the peak since entry. */
  trailBps: number;
  /** Hard exit after this many slots held (~0.4s per slot). */
  maxHoldSlots: number;
  /** New entries per batch — kept at 1 on purpose: quality over quantity. */
  maxEntriesPerBatch: number;
  /** Max slippage on every order. */
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  runUpBps: 16000,
  pullbackMaxBps: 9000,
  pullbackMinBps: 4000,
  bounceBps: 11200,
  buyShareMinBps: 6500,
  flowWindow: 15,
  minTrades: 8,
  minRealLamports: 1_500_000_000n,
  maxRealLamports: 80_000_000_000n,
  stakeLamports: 300_000_000n,
  minStakeLamports: 50_000_000n,
  takeProfitBps: 13000,
  stopLossBps: 7800,
  trailArmBps: 11200,
  trailBps: 8800,
  maxHoldSlots: 9000,
  maxEntriesPerBatch: 1,
  slippageBps: 500,
};

const BPS = 10_000n;
/** Price scaled as lamports per 1e9 tokens, kept as a bigint for exact ratios. */
const SCALE = 1_000_000_000n;

interface MintTrack {
  firstPrice: bigint;
  peakPrice: bigint;
  dipLow: bigint;
  lastPrice: bigint;
  trades: number;
  createdSlot: number;
  lastTradeSlot: number;
  /** Last `flowWindow` trades: [isBuy, solLamports]. Oldest first. */
  recent: { buy: boolean; sol: bigint }[];
  buySol: bigint;
  sellSol: bigint;
}

interface OpenTrade {
  entryPrice: bigint;
  peakSinceEntry: bigint;
  entrySlot: number;
}

function priceOf(vq: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (vq * SCALE) / vt;
}

export function createStrategy(p: Params): Bot {
  const tracks = new Map<string, MintTrack>();
  const open = new Map<string, OpenTrade>();
  const traded = new Set<string>();
  const pendingBuys = new Set<string>();

  function track(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = state.curves.get(e.mint);
        if (c === undefined) continue;
        const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        if (price <= 0n) continue;
        tracks.set(e.mint, {
          firstPrice: price,
          peakPrice: price,
          dipLow: price,
          lastPrice: price,
          trades: 0,
          createdSlot: e.slot,
          lastTradeSlot: e.slot,
          recent: [],
          buySol: 0n,
          sellSol: 0n,
        });
      } else if (e.event === 'TradeEvent') {
        const c = state.curves.get(e.mint);
        if (c === undefined) continue;
        const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        if (price <= 0n) continue;
        let t = tracks.get(e.mint);
        if (t === undefined) {
          t = {
            firstPrice: price,
            peakPrice: price,
            dipLow: price,
            lastPrice: price,
            trades: 0,
            createdSlot: e.slot,
            lastTradeSlot: e.slot,
            recent: [],
            buySol: 0n,
            sellSol: 0n,
          };
          tracks.set(e.mint, t);
        }
        t.trades += 1;
        t.lastPrice = price;
        t.lastTradeSlot = e.slot;
        if (price > t.peakPrice) t.peakPrice = price;
        // The dip low only counts after the peak is set: it is the lowest
        // price since the peak, so a fresh coin never looks "bounced".
        if (price < t.dipLow) t.dipLow = price;
        const sol = BigInt(e.sol_amount);
        t.recent.push({ buy: e.is_buy, sol });
        if (e.is_buy) t.buySol += sol;
        else t.sellSol += sol;
        while (t.recent.length > p.flowWindow) {
          const old = t.recent.shift()!;
          if (old.buy) t.buySol -= old.sol;
          else t.sellSol -= old.sol;
        }
      } else {
        // CompleteEvent: the curve is done; drop the track so it can never
        // qualify again and free the memory.
        tracks.delete(e.mint);
      }
    }
    // A track whose peak never moved is not a runner: keep dipLow honest by
    // resetting it to the peak whenever the price makes a new peak.
    for (const t of tracks.values()) {
      if (t.lastPrice >= t.peakPrice) t.dipLow = t.lastPrice;
    }
  }

  function buyShareBps(t: MintTrack): bigint {
    const total = t.buySol + t.sellSol;
    if (total <= 0n) return 0n;
    return (t.buySol * BPS) / total;
  }

  function qualifies(state: BotState, mint: string, t: MintTrack): boolean {
    if (t.trades < p.minTrades) return false;
    if (traded.has(mint) || open.has(mint) || pendingBuys.has(mint)) return false;
    if (state.positions.has(mint)) return false;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    // Run-up: the peak cleared 1.6x the first-seen price.
    if (t.peakPrice * BPS < t.firstPrice * BigInt(p.runUpBps)) return false;
    // Pullback: well off the peak, but not dead.
    if (t.lastPrice * BPS > t.peakPrice * BigInt(p.pullbackMaxBps)) return false;
    if (t.lastPrice * BPS < t.peakPrice * BigInt(p.pullbackMinBps)) return false;
    // Bounce: off the dip low, with buyers doing most of the recent volume.
    if (t.lastPrice * BPS < t.dipLow * BigInt(p.bounceBps)) return false;
    if (buyShareBps(t) < BigInt(p.buyShareMinBps)) return false;
    // Size band: early enough to move, big enough to take a real stake.
    if (curve.real_quote_reserves < p.minRealLamports) return false;
    if (curve.real_quote_reserves > p.maxRealLamports) return false;
    // The 1%-of-real-reserve cap must allow a stake worth the fees.
    if (state.maxBuyLamports(mint) < p.minStakeLamports) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      track(state, batch);
      const orders: OrderInput[] = [];

      // Settle fills first: a filled buy opens a trade, a filled sell (or a
      // harness close) ends one. Rejected/failed buys free the mint again.
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          pendingBuys.delete(f.mint);
          if (f.status === 'filled') {
            const t = tracks.get(f.mint);
            const price = t !== undefined ? t.lastPrice : 0n;
            if (price > 0n && !open.has(f.mint)) {
              open.set(f.mint, { entryPrice: price, peakSinceEntry: price, entrySlot: batch.slot });
              traded.add(f.mint);
            }
          }
        } else if (f.side === 'sell' && f.status === 'filled') {
          open.delete(f.mint);
        }
      }
      // Harness closes (complete/flatten/writeoff) arrive as sells with a
      // client_id starting with "_": drop any trade the account no longer holds.
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint)) open.delete(mint);
      }

      // Exits first: a position that hit its target frees a slot for an entry.
      const pendingSells = new Set<string>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSells.add(po.order.mint);
      }
      for (const [mint, pos] of state.positions) {
        if (pendingSells.has(mint)) continue;
        const t = tracks.get(mint);
        if (t === undefined) continue;
        // A position whose buy fill never registered a trade (e.g. the track
        // was rebuilt after the fill) still needs an exit: seed a record from
        // the current price so the time stop can close it instead of letting
        // the harness flatten it at the end.
        let trade = open.get(mint);
        if (trade === undefined) {
          trade = { entryPrice: t.lastPrice, peakSinceEntry: t.lastPrice, entrySlot: batch.slot };
          open.set(mint, trade);
        }
        const price = t.lastPrice;
        if (price > trade.peakSinceEntry) trade.peakSinceEntry = price;
        const tp = (trade.entryPrice * BigInt(p.takeProfitBps)) / BPS;
        const sl = (trade.entryPrice * BigInt(p.stopLossBps)) / BPS;
        const trailArmed = trade.peakSinceEntry * BPS >= trade.entryPrice * BigInt(p.trailArmBps);
        const trail = (trade.peakSinceEntry * BigInt(p.trailBps)) / BPS;
        const timedOut = batch.slot - trade.entrySlot > p.maxHoldSlots;
        if (price >= tp || price <= sl || (trailArmed && price <= trail) || timedOut) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slippageBps });
        }
      }

      // Entries: one per batch, best candidate first. Candidates are ranked
      // by how deep the pullback is relative to the bounce (deep dip + strong
      // bounce = the most washed-out runner with buyers returning).
      if (orders.length < state.hello.caps.max_orders_per_batch) {
        const freeSlots =
          state.hello.caps.max_open_positions - state.committedPositionCount();
        let entries = 0;
        if (freeSlots > 0) {
          let bestMint: string | null = null;
          let bestScore = -1n;
          for (const [mint, t] of tracks) {
            if (!qualifies(state, mint, t)) continue;
            // Score: pullback depth (peak/last) times bounce strength
            // (last/dipLow), both scaled — bigger means a deeper washout with
            // a stronger bounce. Pure integer math, deterministic order.
            const depth = (t.peakPrice * SCALE) / (t.lastPrice === 0n ? 1n : t.lastPrice);
            const bounce = (t.lastPrice * SCALE) / (t.dipLow === 0n ? 1n : t.dipLow);
            const score = depth + bounce;
            if (score > bestScore) {
              bestScore = score;
              bestMint = mint;
            }
          }
          if (bestMint !== null && entries < p.maxEntriesPerBatch) {
            const cap = state.maxBuyLamports(bestMint);
            let stake = p.stakeLamports;
            if (stake > cap) stake = cap;
            const reserve = state.freeCashLamports() - state.txFeeLamports();
            if (stake > reserve) stake = reserve;
            if (stake >= p.minStakeLamports) {
              orders.push({ side: 'buy', mint: bestMint, quote_lamports: stake, max_slippage_bps: p.slippageBps });
              pendingBuys.add(bestMint);
              entries += 1;
            }
          }
        }
      }

      return orders;
    },

    onDone(state: BotState): void {
      console.error(
        `pullback-rider done: cash ${state.cash} lamports, positions ${state.positions.size}, ` +
          `coins ever traded ${traded.size}, batches ${state.seq}`,
      );
    },
  };
}
