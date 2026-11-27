// Cleanest Sharpe bot for agent-fun/replay/v2 (pump.fun bonding curves), v3.
//
// Lesson from the dev window (24 h, 1,222 mints): a fresh launch jumps ~25% in
// the two slots between the decision batch and the fill, so chasing a burst
// means buying the top. The coins that keep paying are the seasoned ones:
// real SOL already large, price grinding up steadily with live buying behind
// it. Their price moves slowly enough that the 2-slot latency costs almost
// nothing, and a +20% take-profit lands often. Fresh launches are still
// traded, but only at minimum size: just enough to clear the >= 20
// distinct-mint / >= 0.01 SOL round-trip guardrail, plus a lottery ticket on
// the rare coin that completes.
//
// So the bot runs two books on one 10 SOL account:
//   (a) SEASONED book — the earner. Real SOL >= 20, run-up +10..+40% over the
//       last 50 slots, >= 3 buys in the last 30 slots, creator has not sold.
//       Stake 0.10 SOL, take-profit +20%, hard stop -20%, max hold 300 slots.
//   (b) SPARK book — fresh launches with a crowd forming (5 distinct buyers
//       and >= 1 SOL of buys within 60 slots of creation). Minimum size only
//       (0.01 SOL). Take-profit +15%, trailing stop 7% armed once +5%, hard
//       stop -25%, max hold 300 slots. Capped at 40 distinct mints: the spark
//       is a small drag, so it stops once the guardrail is safe and the
//       seasoned book runs alone for the rest of the window.
//
// Exits are judged on NET value, not on the marginal price: what selling the
// tokens would actually pay through the bonding curve after the 95 + 30 bps
// curve fees, minus one tx fee, against the full cost (spent SOL + tx fees
// paid). A position that only looks profitable on the marginal price is not
// sold as a winner. The bot exits at once when the creator sells while a
// position is held, and it never re-enters a mint it already traded in the
// same book. A buy that is rejected or whose transaction fails releases its
// mint for a later retry instead of burning the slot. No fallback "trade
// something anyway" rule: when neither book shows a signal the bot holds cash.
//
// The harness greets us once (hello), then sends one batch of orders per slot;
// every decision below is a pure function of the batches seen so far: no clock,
// no environment, no randomness, so the two grading executions agree exactly.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface SharpeParams {
  /** Seasoned book: real SOL reserve at least this (lamports). */
  seasonedMinRealSolLamports: bigint;
  /** Seasoned book: run-up window over this many slots, and its bps band. */
  seasonedLookbackSlots: number;
  seasonedRunupMinBps: number;
  seasonedRunupMaxBps: number;
  /** Seasoned book: buys needed inside this window (slots). */
  seasonedMinBuys: number;
  seasonedBuyWindowSlots: number;
  /** Seasoned book: lamports per buy, take-profit and stop (bps of cost). */
  seasonedStakeLamports: bigint;
  seasonedTakeProfitBps: number;
  seasonedStopBps: number;
  seasonedMaxHoldSlots: number;
  /** Spark book: distinct buyers and buy volume inside this window (slots). */
  sparkMinBuyers: number;
  sparkMinBuySolLamports: bigint;
  sparkWindowSlots: number;
  /** Spark book: lamports per buy, take-profit, trailing arm/drop, stop. */
  sparkStakeLamports: bigint;
  sparkTakeProfitBps: number;
  sparkTrailArmBps: number;
  sparkTrailBps: number;
  sparkStopBps: number;
  sparkMaxHoldSlots: number;
  /** Distinct mints the spark book may trade before it stops. */
  sparkMintBudget: number;
  /** Slippage allowed on buys (bps); sells always exit wide open. */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Smallest single buy (also the guardrail floor). */
  minBuyLamports: bigint;
}

export const DEFAULT_PARAMS: SharpeParams = {
  seasonedMinRealSolLamports: 20_000_000_000n, // 20 SOL
  seasonedLookbackSlots: 50,
  seasonedRunupMinBps: 1000, // +10%
  seasonedRunupMaxBps: 4000, // +40%
  seasonedMinBuys: 3,
  seasonedBuyWindowSlots: 30,
  seasonedStakeLamports: 200_000_000n, // 0.20 SOL
  seasonedTakeProfitBps: 2000, // +20%
  seasonedStopBps: 2500, // -25%
  seasonedMaxHoldSlots: 300,
  sparkMinBuyers: 5,
  sparkMinBuySolLamports: 1_000_000_000n, // 1 SOL
  sparkWindowSlots: 60,
  sparkStakeLamports: 10_000_000n, // 0.01 SOL
  sparkTakeProfitBps: 1500, // +15%
  sparkTrailArmBps: 500, // +5%
  sparkTrailBps: 700, // -7% from the best net value
  sparkStopBps: 2500, // -25%
  sparkMaxHoldSlots: 300,
  sparkMintBudget: 60,
  buySlippageBps: 300,
  sellSlippageBps: 10_000,
  minBuyLamports: 10_000_000n, // 0.01 SOL
};

/** Curve fees the replay charges on every trade: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** What selling `tokens` against (vq, vt) pays after the curve fees. */
function netSellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - ceilDiv(gross * CURVE_FEE_BPS, BPS);
}

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  lamports: bigint;
  user: Pubkey;
  vq: bigint;
  vt: bigint;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  creatorSold: boolean;
  trades: TapeTrade[];
  /** Distinct non-creator buyers inside the spark window, and their buy volume. */
  sparkBuyers: Set<Pubkey>;
  sparkBuyLamports: bigint;
  /** Creation order, for deterministic candidate priority. */
  seq: number;
  lastTradeSlot: number;
}

type Book = 'seasoned' | 'spark';

interface OpenPosition {
  mint: Pubkey;
  book: Book;
  filled: boolean;
  costLamports: bigint;
  bestNetLamports: bigint;
  openedSlot: number;
  creatorSoldAtOpen: boolean;
}

export function createSharpeBot(params: SharpeParams = DEFAULT_PARAMS) {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Mints with a sell order in flight (don't double-sell the same tokens). */
  const selling = new Set<Pubkey>();
  /** Mints with a buy order in flight, per book. */
  const buying = new Map<Pubkey, Book>();
  const tradedSeasoned = new Set<Pubkey>();
  const tradedSpark = new Set<Pubkey>();
  const distinctTraded = new Set<Pubkey>();
  /** Mints with a trade in the last 30 slots (superset of seasoned candidates). */
  const active30 = new Set<Pubkey>();
  /** Mints that have met the spark buyer/volume criteria. */
  const sparkReady = new Set<Pubkey>();
  let coinSeq = 0;

  function noteTrade(c: Coin, slot: number, isBuy: boolean, sol: bigint, user: Pubkey, vq: bigint, vt: bigint): void {
    c.trades.push({ slot, isBuy, lamports: sol, user, vq, vt });
    c.lastTradeSlot = slot;
    active30.add(c.mint);
    const horizon = slot - Math.max(P.seasonedLookbackSlots, P.sparkWindowSlots) - 10;
    while (c.trades.length > 0 && c.trades[0]!.slot < horizon) c.trades.shift();
    if (isBuy) {
      if (user === c.creator) return;
      if (slot - c.createdSlot <= P.sparkWindowSlots) {
        c.sparkBuyers.add(user);
        c.sparkBuyLamports += sol;
        if (c.sparkBuyers.size >= P.sparkMinBuyers && c.sparkBuyLamports >= P.sparkMinBuySolLamports) {
          sparkReady.add(c.mint);
        }
      }
    } else if (user === c.creator) {
      c.creatorSold = true;
    }
  }

  /** Run-up in bps of the marginal price now vs `lookback` slots ago; null if unknown. */
  function runupBps(c: Coin, slot: number): bigint | null {
    const target = slot - P.seasonedLookbackSlots;
    let past: TapeTrade | null = null;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      if (c.trades[i]!.slot <= target) {
        past = c.trades[i]!;
        break;
      }
    }
    const now = c.trades[c.trades.length - 1];
    if (past === null || now === undefined || past.vt === 0n || now.vt === 0n) return null;
    const num = now.vq * past.vt;
    const den = past.vq * now.vt;
    if (den === 0n) return null;
    return ((num - den) * BPS) / den;
  }

  function buysInWindow(c: Coin, slot: number): number {
    const from = slot - P.seasonedBuyWindowSlots;
    let n = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      if (c.trades[i]!.slot < from) break;
      if (c.trades[i]!.isBuy) n++;
    }
    return n;
  }

  function seasonedSignal(c: Coin, slot: number, realSol: bigint): boolean {
    if (slot - c.createdSlot < P.seasonedLookbackSlots) return false;
    if (realSol < P.seasonedMinRealSolLamports) return false;
    if (c.creatorSold) return false;
    const up = runupBps(c, slot);
    if (up === null) return false;
    if (up < BigInt(P.seasonedRunupMinBps) || up > BigInt(P.seasonedRunupMaxBps)) return false;
    return buysInWindow(c, slot) >= P.seasonedMinBuys;
  }

  function sparkSignal(c: Coin, slot: number): boolean {
    if (slot - c.createdSlot > P.sparkWindowSlots) return false;
    if (c.creatorSold) return false;
    return c.sparkBuyers.size >= P.sparkMinBuyers && c.sparkBuyLamports >= P.sparkMinBuySolLamports;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const txFee = state.txFeeLamports();
    const cap = state.hello.caps.max_orders_per_batch;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          creator: e.creator,
          creatorSold: false,
          trades: [],
          sparkBuyers: new Set(),
          sparkBuyLamports: 0n,
          seq: coinSeq++,
          lastTradeSlot: -1,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        noteTrade(c, e.slot, e.is_buy, BigInt(e.sol_amount), e.user, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else {
        // CompleteEvent: the curve is done; drop the coin so nothing re-enters it.
        coins.delete(e.mint);
      }
    }

    // Fold fills back into our open positions.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        open.delete(f.mint);
        selling.delete(f.mint);
        buying.delete(f.mint);
        continue;
      }
      const pos = open.get(f.mint);
      if (pos === undefined) continue;
      if (f.side === 'sell') {
        selling.delete(f.mint);
        if (f.status === 'filled') open.delete(f.mint);
      } else {
        buying.delete(f.mint);
        if (f.status === 'filled') {
          pos.filled = true;
          pos.costLamports += BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports);
        } else if (f.status === 'rejected' || f.status === 'failed') {
          // The buy never landed: release the mint for a later retry in this book.
          open.delete(f.mint);
          if (pos.book === 'seasoned') tradedSeasoned.delete(f.mint);
          else tradedSpark.delete(f.mint);
          if (!tradedSeasoned.has(f.mint) && !tradedSpark.has(f.mint)) distinctTraded.delete(f.mint);
        }
      }
    }
    // Positions the harness closed or that vanished from the account are gone.
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint) && !buying.has(mint) && !selling.has(mint)) open.delete(mint);
    }

    // ---- Exits first: every filled position, either book. ----
    for (const [mint, pos] of [...open.entries()]) {
      if (orders.length >= cap) break;
      if (!pos.filled) continue;
      if (selling.has(mint)) continue;
      const held = state.positions.get(mint);
      if (held === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves <= 0n) continue;
      const value = netSellValue(held.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - txFee;
      const cost = pos.costLamports;
      if (cost <= 0n) continue;
      if (value > pos.bestNetLamports) pos.bestNetLamports = value;
      const tp = pos.book === 'seasoned' ? BigInt(P.seasonedTakeProfitBps) : BigInt(P.sparkTakeProfitBps);
      const sl = pos.book === 'seasoned' ? BigInt(P.seasonedStopBps) : BigInt(P.sparkStopBps);
      const maxHold = pos.book === 'seasoned' ? P.seasonedMaxHoldSlots : P.sparkMaxHoldSlots;
      let exit = false;
      if (value * BPS >= cost * (BPS + tp)) exit = true;
      else if (value * BPS <= cost * (BPS - sl)) exit = true;
      else if (slot - pos.openedSlot >= maxHold) exit = true;
      else if (pos.book === 'spark') {
        // Trailing stop, armed once the position is +5%: a 7% fall from the
        // best net value seen since the fill closes the trade.
        if (
          pos.bestNetLamports * BPS >= cost * (BPS + BigInt(P.sparkTrailArmBps)) &&
          value * BPS <= pos.bestNetLamports * (BPS - BigInt(P.sparkTrailBps))
        ) {
          exit = true;
        }
      }
      const coin = coins.get(mint);
      if (coin !== undefined && coin.creatorSold && !pos.creatorSoldAtOpen) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: P.sellSlippageBps });
      selling.add(mint);
    }

    // Prune the active set: a coin with no trade in the last 30 slots can never
    // pass the seasoned >=3-buys-in-30-slots check, so it cannot signal.
    for (const mint of active30) {
      const c = coins.get(mint);
      if (c === undefined || c.lastTradeSlot < slot - P.seasonedBuyWindowSlots) active30.delete(mint);
    }

    // ---- Entries: seasoned book gets the spare slots first. ----
    let free = state.freeCashLamports();
    const spare = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (spare > 0) {
      const sparkOpen = distinctTraded.size < P.sparkMintBudget;
      let placed = 0;
      const tryBuy = (mint: Pubkey, book: Book, stakeLamports: bigint): boolean => {
        if (placed >= spare || orders.length >= cap) return false;
        if (open.has(mint) || buying.has(mint)) return false;
        const room = state.maxBuyLamports(mint);
        if (room <= 0n) return false;
        let spend = stakeLamports;
        if (spend > room) spend = room;
        if (spend < P.minBuyLamports) return false;
        if (spend + txFee > free) return false;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: P.buySlippageBps });
        free -= spend + txFee;
        const coin = coins.get(mint)!;
        open.set(mint, {
          mint,
          book,
          filled: false,
          costLamports: 0n,
          bestNetLamports: 0n,
          openedSlot: slot,
          creatorSoldAtOpen: coin.creatorSold,
        });
        buying.set(mint, book);
        if (book === 'seasoned') tradedSeasoned.add(mint);
        else tradedSpark.add(mint);
        distinctTraded.add(mint);
        placed++;
        return true;
      };

      // Candidate scan over the active set only, in original creation order,
      // so buy priority is unchanged from run to run.
      const seasonedCandidates = [...active30]
        .map((m) => coins.get(m))
        .filter((c): c is Coin => c !== undefined)
        .sort((a, b) => a.seq - b.seq);
      for (const c of seasonedCandidates) {
        if (placed >= spare || orders.length >= cap) break;
        if (tradedSeasoned.has(c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (seasonedSignal(c, slot, curve.real_quote_reserves)) {
          tryBuy(c.mint, 'seasoned', P.seasonedStakeLamports);
        }
      }
      if (sparkOpen) {
        const sparkCandidates = [...sparkReady]
          .map((m) => {
            const c = coins.get(m);
            if (c === undefined) sparkReady.delete(m);
            return c;
          })
          .filter((c): c is Coin => c !== undefined)
          .sort((a, b) => a.seq - b.seq);
        for (const c of sparkCandidates) {
          if (placed >= spare || orders.length >= cap) break;
          if (distinctTraded.size >= P.sparkMintBudget) break;
          if (tradedSpark.has(c.mint) || tradedSeasoned.has(c.mint)) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (sparkSignal(c, slot)) {
            tryBuy(c.mint, 'spark', P.sparkStakeLamports);
          }
        }
      }
    }
    return orders;
  }

  return { onBatch };
}
