// Cleanest Sharpe bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea: the Sharpe ranking rewards steady small wins, not moonshots, so this bot
// is a picky launch sniper with disciplined exits. It watches every new curve
// from its CreateEvent, buys only launches with genuine early demand (several
// distinct buyers, positive net flow, a creator who has not sold), stakes a
// small fixed amount, and gets out fast: take profit, stop loss, a short
// maximum hold, an exit when the creator sells, and an exit when the tape goes
// stale. One buy per coin, no adds, no leverage, no shorts.
//
// The harness greets us once (hello), then sends one batch of orders per slot;
// every decision below is a pure function of the batches seen so far: no clock,
// no environment, no randomness, so the two grading executions agree exactly.
//
// Prices come from the curve's virtual reserves: price (SOL per token) is
// virtual_quote_reserves / virtual_token_reserves, so a position's gross value
// is tokens * virtual_quote / virtual_token. Exit maths nets off the curve fee
// (about 1.25% a side) and one transaction fee before comparing with cost.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface SharpeParams {
  /** Smallest / largest age (slots since create) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Lamports aimed at per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for (also the guardrail floor). */
  minBuyLamports: bigint;
  /** Real SOL reserve window at decision time. */
  minRealSolLamports: bigint;
  maxRealSolLamports: bigint;
  /** Trades and distinct non-creator buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** At most this many distinct non-creator buyers: a launch bundled by a crowd is a dump waiting. */
  maxBuyers: number;
  /** Creator's own buys in the create slot, at most (lamports). */
  maxDevBuyLamports: bigint;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Sells / (buys + sells) in lamports since creation, at most (bps). */
  maxSellRatioBps: number;
  /** Price now over the create price, window (bps). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Recent-flow window (slots): net flow inside it must be positive. */
  flowWindowSlots: number;
  /** Slippage allowed on buys (bps). Sells always exit wide open. */
  buySlippageBps: number;
  /** Sell everything once the position is worth this much over cost (bps, net of fees). */
  takeProfitBps: number;
  /** Sell everything once the position is worth this much under cost (bps, net of fees). */
  stopLossBps: number;
  /** Once up this far, exit on a fall of trailDropBps from the best value (bps). */
  trailArmBps: number;
  trailDropBps: number;
  /** Exit after holding this many slots, whatever the price. */
  maxHoldSlots: number;
  /** Exit when the creator sells while we hold. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: SharpeParams = {
  minAge: 2,
  maxAge: 150,
  stakeLamports: 30_000_000n, // 0.03 SOL
  minBuyLamports: 10_000_000n, // 0.01 SOL
  minRealSolLamports: 300_000_000n, // 0.3 SOL
  maxRealSolLamports: 80_000_000_000n, // 80 SOL
  minTrades: 4,
  minBuyers: 3,
  maxBuyers: 30,
  maxDevBuyLamports: 2_000_000_000n, // 2 SOL
  skipDevSold: true,
  maxSellRatioBps: 3500, // sells at most 35% of volume
  minRunupBps: -1000, // -10%
  maxRunupBps: 8000, // +80%
  flowWindowSlots: 30,
  buySlippageBps: 300,
  takeProfitBps: 1500, // +15%
  stopLossBps: -800, // -8%
  trailArmBps: 1000, // +10%
  trailDropBps: 500, // -5% from the peak
  maxHoldSlots: 300,
  exitOnDevSell: true,
  staleSlots: 150,
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  lamports: bigint;
}

/** Everything remembered about one curve, from its own batches only. */
interface CoinTrack {
  mint: Pubkey;
  creator: Pubkey;
  createdSlot: number;
  /** Price (virtual quote per virtual token, scaled by 1e9) at creation. */
  createPriceScaled: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  devBuyLamports: bigint;
  devSold: boolean;
  buyLamports: bigint;
  sellLamports: bigint;
  tape: TapeTrade[];
  lastTradeSlot: number;
  decided: boolean; // a buy was sent (or the coin was skipped for good)
  entrySlot: number | null; // slot the buy fill resolved at
  peakNetBps: number; // best net return seen while held, for the trailing stop
}

const SCALE = 1_000_000_000n;
const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30, per side

function priceScaled(curve: {
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
}): bigint {
  if (curve.virtual_token_reserves <= 0n) return 0n;
  return (curve.virtual_quote_reserves * SCALE) / curve.virtual_token_reserves;
}

/** Net value of holding `tokens` at `priceScaled`, after the sell-side curve fee and one tx fee. */
function netValueLamports(tokens: bigint, price: bigint, txFee: bigint): bigint {
  if (price <= 0n) return 0n;
  const gross = (tokens * price) / SCALE;
  const afterFee = (gross * (10_000n - CURVE_FEE_BPS)) / 10_000n;
  const net = afterFee - txFee;
  return net > 0n ? net : 0n;
}

export function createSharpeBot(params: SharpeParams = DEFAULT_PARAMS) {
  const tracks = new Map<Pubkey, CoinTrack>();
  /** client_id -> mint for buys we sent and wait on. */
  const inflightBuys = new Map<string, Pubkey>();
  let orderCounter = 0;

  function noteFill(batch: Batch): void {
    for (const fill of batch.fills) {
      const mint = inflightBuys.get(fill.client_id);
      if (mint === undefined) continue;
      inflightBuys.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      const track = tracks.get(mint);
      if (track !== undefined) {
        track.entrySlot = fill.slot;
        track.peakNetBps = 0;
      }
    }
  }

  function observe(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (tracks.has(e.mint)) continue;
        const curve = {
          virtual_token_reserves: BigInt(e.virtual_token_reserves),
          virtual_quote_reserves: BigInt(e.virtual_quote_reserves),
        };
        tracks.set(e.mint, {
          mint: e.mint,
          creator: e.creator,
          createdSlot: e.slot,
          createPriceScaled: priceScaled(curve),
          trades: 0,
          buyers: new Set(),
          devBuyLamports: 0n,
          devSold: false,
          buyLamports: 0n,
          sellLamports: 0n,
          tape: [],
          lastTradeSlot: e.slot,
          decided: false,
          entrySlot: null,
          peakNetBps: 0,
        });
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let track = tracks.get(e.mint);
      if (track === undefined) {
        // First seen through a trade: no creation data, so it can never pass
        // the launch filters; remember it only so exits still work.
        track = {
          mint: e.mint,
          creator: e.creator,
          createdSlot: -1,
          createPriceScaled: 0n,
          trades: 0,
          buyers: new Set(),
          devBuyLamports: 0n,
          devSold: false,
          buyLamports: 0n,
          sellLamports: 0n,
          tape: [],
          lastTradeSlot: e.slot,
          decided: true,
          entrySlot: null,
          peakNetBps: 0,
        };
        tracks.set(e.mint, track);
      }
      const amount = BigInt(e.sol_amount);
      track.trades += 1;
      track.lastTradeSlot = e.slot;
      track.tape.push({ slot: e.slot, isBuy: e.is_buy, lamports: amount });
      if (track.tape.length > 128) track.tape.splice(0, track.tape.length - 128);
      if (e.is_buy) {
        track.buyLamports += amount;
        if (e.user !== track.creator) track.buyers.add(e.user);
        else if (e.slot === track.createdSlot) track.devBuyLamports += amount;
      } else {
        track.sellLamports += amount;
        if (e.user === track.creator) track.devSold = true;
      }
    }
  }

  /** Net return of a held position in bps, after sell fees, against its cost. */
  function netReturnBps(
    state: BotState,
    mint: Pubkey,
    tokens: bigint,
    cost: bigint,
  ): number | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || cost <= 0n) return null;
    const price = priceScaled(curve);
    if (price <= 0n) return null;
    const net = netValueLamports(tokens, price, state.txFeeLamports());
    return Number(((net - cost) * 10_000n) / cost);
  }

  function planExits(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    for (const [mint, holding] of state.positions) {
      const track = tracks.get(mint);
      const ret = netReturnBps(state, mint, holding.token_amount, holding.cost_lamports);
      if (ret === null) continue;
      if (track !== undefined && ret > track.peakNetBps) track.peakNetBps = ret;
      let sell = false;
      if (ret >= params.takeProfitBps) sell = true;
      else if (ret <= params.stopLossBps) sell = true;
      else if (
        track !== undefined &&
        track.peakNetBps >= params.trailArmBps &&
        ret <= track.peakNetBps - params.trailDropBps
      ) {
        sell = true;
      }
      if (!sell && track !== undefined) {
        if (track.entrySlot !== null && batch.slot - track.entrySlot >= params.maxHoldSlots) sell = true;
        else if (params.exitOnDevSell && track.devSold) sell = true;
        else if (batch.slot - track.lastTradeSlot >= params.staleSlots) sell = true;
      }
      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
      }
    }
    return orders;
  }

  function recentNetFlow(track: CoinTrack, slot: number): bigint {
    let net = 0n;
    const from = slot - params.flowWindowSlots;
    for (const t of track.tape) {
      if (t.slot < from) continue;
      net += t.isBuy ? t.lamports : -t.lamports;
    }
    return net;
  }

  function planEntries(state: BotState, batch: Batch, budget: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots <= 0 || budget <= 0) return orders;

    const scored: { mint: Pubkey; score: bigint; createdSlot: number; amount: bigint }[] = [];
    for (const track of tracks.values()) {
      if (track.decided || track.createdSlot < 0) continue;
      const age = batch.slot - track.createdSlot;
      if (age < params.minAge || age > params.maxAge) continue;
      const curve = state.curves.get(track.mint);
      if (curve === undefined || curve.complete) {
        track.decided = true;
        continue;
      }
      const cap = state.maxBuyLamports(track.mint);
      if (cap < params.minBuyLamports) continue;
      if (track.trades < params.minTrades) continue;
      if (track.buyers.size < params.minBuyers || track.buyers.size > params.maxBuyers) continue;
      if (params.skipDevSold && track.devSold) continue;
      if (track.devBuyLamports > params.maxDevBuyLamports) continue;
      if (curve.real_quote_reserves < params.minRealSolLamports) continue;
      if (curve.real_quote_reserves > params.maxRealSolLamports) continue;
      const total = track.buyLamports + track.sellLamports;
      if (total > 0n && (track.sellLamports * 10_000n) / total > BigInt(params.maxSellRatioBps)) continue;
      const price = priceScaled(curve);
      if (price <= 0n || track.createPriceScaled <= 0n) continue;
      const runupBps = Number(((price - track.createPriceScaled) * 10_000n) / track.createPriceScaled);
      if (runupBps < params.minRunupBps || runupBps > params.maxRunupBps) continue;
      if (recentNetFlow(track, batch.slot) <= 0n) continue;
      // Score: recent net flow first, then more distinct buyers, then earlier launch.
      const score = recentNetFlow(track, batch.slot) * 1_000n + BigInt(track.buyers.size);
      const amount = cap < params.stakeLamports ? cap : params.stakeLamports;
      scored.push({ mint: track.mint, score, createdSlot: track.createdSlot, amount });
    }
    scored.sort((a, b) => {
      if (a.score !== b.score) return a.score > b.score ? -1 : 1;
      if (a.createdSlot !== b.createdSlot) return a.createdSlot - b.createdSlot;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });

    for (const cand of scored) {
      if (orders.length >= budget || slots <= 0) break;
      if (free < cand.amount + txFee) continue;
      const track = tracks.get(cand.mint);
      if (track === undefined) continue;
      track.decided = true;
      const clientId = `b${++orderCounter}`;
      inflightBuys.set(clientId, cand.mint);
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.amount,
        max_slippage_bps: params.buySlippageBps,
        client_id: clientId,
      });
      free -= cand.amount + txFee;
      slots -= 1;
    }
    // Coins that aged out without ever qualifying are forgotten.
    for (const track of tracks.values()) {
      if (!track.decided && track.createdSlot >= 0 && batch.slot - track.createdSlot > params.maxAge) {
        track.decided = true;
      }
    }
    return orders;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    noteFill(batch);
    observe(batch);
    const exits = planExits(state, batch);
    const budget = state.hello.caps.max_orders_per_batch - exits.length;
    const entries = planEntries(state, batch, budget);
    return [...exits, ...entries];
  }

  return { onBatch };
}
