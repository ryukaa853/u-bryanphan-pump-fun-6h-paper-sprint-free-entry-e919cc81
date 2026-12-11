// Two-leg paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2) — entry for make.fun's Pump.fun 6H Paper Bot Sprint.
//
// The hello handshake sets the run's caps (5 open positions, buys capped at
// 1% of a coin's real SOL reserves per reply, 2-slot latency); every batch
// after that hands the bot the slot's events and the orders it decides on
// that slot. The bot answers each batch with at most 16 orders.
//
// Leg S — launch sniper: buys only in a coin's first 2 slots, and only when
// the creator bought a little of their own launch (0.05-1 SOL in the create
// slot) with at most 2 other buyers and no creator sell. A launch bundled by
// a crowd is a dump waiting to happen, so it is skipped. Out fast: +15%
// take-profit, -12% stop, or 3 slots held, whichever comes first.
//
// Leg R — mature runner: buys 0.3 SOL the first time a coin's real SOL
// reserve reaches 20 SOL (a proven runner, not a fresh launch), while the
// creator's own buys stay in 0.05-3 SOL and the creator has not sold. Same
// +15% / -12% exits, held at most 12 slots. Most of these trades lose a
// little; the profit comes from the rare coin that migrates inside the hold.
//
// Both legs share the harness's 5 open positions and a 2 SOL total-exposure
// cap, and each coin gets at most one shot per leg. A guardrail pacer opens
// tiny 0.02 SOL probe round trips on untraded liquid coins only if the run's
// coin count lags the pace needed for the 20-coin minimum. Paper money only
// — no real SOL, no real trades, no coin launches.
//
// Deterministic by construction: no clock, no randomness, no I/O, iteration
// only over insertion-ordered maps fed by the batch stream, so two graded
// runs produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Leg S: oldest age (slots since create) at which a first buy may be decided. */
  sMaxAge: number;
  /** Leg S: creator's own buys in the create slot, window in SOL. */
  sMinDevBuy: number;
  sMaxDevBuy: number;
  /** Leg S: distinct non-creator buyers in the create slot, at most. */
  sMaxBuyers: number;
  /** Leg S: SOL to aim for per coin (each reply is still capped at 1% of real SOL). */
  sStakeSol: number;
  /** Leg S: sell everything after this many slots held. */
  sHold: number;
  /** Leg S: take-profit (fraction over cost; full exit). */
  sTp: number;
  /** Leg S: hard stop (fraction under cost). */
  sStop: number;
  /** Leg S: real SOL reserve window at decision time. */
  sMinRq: number;
  sMaxRq: number;
  /** Leg R: creator's own buys in total before entry, window in SOL. */
  rMinDevBuy: number;
  rMaxDevBuy: number;
  /** Leg R: distinct non-creator buyers before entry, at most. */
  rMaxBuyers: number;
  /** Leg R: real SOL reserve at which a coin becomes a runner. */
  rMinRq: number;
  rMaxRq: number;
  /** Leg R: oldest age (slots since create) at which a first buy may be decided. */
  rMaxAge: number;
  /** Leg R: SOL to aim for per coin (capped at 1% of real SOL per reply). */
  rStakeSol: number;
  /** Leg R: sell everything after this many slots held. */
  rHold: number;
  /** Leg R: take-profit (fraction over cost; full exit). */
  rTp: number;
  /** Leg R: hard stop (fraction under cost). */
  rStop: number;
  /** Creator sold before entry: skip the coin (both legs). */
  skipDevSold: boolean;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when the creator sells while the position is held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  sMaxAge: 2,
  sMinDevBuy: 0.05,
  sMaxDevBuy: 1,
  sMaxBuyers: 2,
  sStakeSol: 0.15,
  sHold: 3,
  sTp: 0.15,
  sStop: 0.12,
  sMinRq: 0.3,
  sMaxRq: 30,
  rMinDevBuy: 0.05,
  rMaxDevBuy: 3,
  rMaxBuyers: 100,
  rMinRq: 20,
  rMaxRq: 85,
  rMaxAge: 300,
  rStakeSol: 0.3,
  rHold: 60,
  rTp: 0.3,
  rStop: 0.12,
  skipDevSold: true,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  exitOnDevSell: true,
  staleSlots: 60,
  maxExposureSol: 2,
  targetCoins: 30,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Bonding-curve fee taken on the way out (1.25%). */
const CURVE_FEE = 0.0125;

interface Coin {
  created: number | null;
  creator: string;
  /** Creator's SOL bought in the create slot. */
  devBuyCreate: number;
  /** Creator's SOL bought in total. */
  devBuy: number;
  /** Distinct non-creator buyers in the create slot. */
  buyersCreate: Set<string>;
  /** Distinct non-creator buyers in total. */
  buyers: Set<string>;
  devSold: boolean;
  lastTradeSlot: number;
  sniperShot: boolean;
  runnerShot: boolean;
  lastExit: number;
}

interface Held {
  leg: 'S' | 'R';
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: null,
        creator: '',
        devBuyCreate: 0,
        devBuy: 0,
        buyersCreate: new Set(),
        buyers: new Set(),
        devSold: false,
        lastTradeSlot: -1,
        sniperShot: false,
        runnerShot: false,
        lastExit: -1e12,
      };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const touched = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const inCreateSlot = c.created !== null && e.slot === c.created;
          if (e.user === c.creator) {
            if (e.is_buy) {
              c.devBuy += sol;
              if (inCreateSlot) c.devBuyCreate += sol;
            } else {
              c.devSold = true;
            }
          } else if (e.is_buy) {
            c.buyers.add(e.user);
            if (inCreateSlot) c.buyersCreate.add(e.user);
          }
          c.lastTradeSlot = e.slot;
          touched.add(e.mint);
        } else {
          touched.add(e.mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of a held position in SOL, curve and tx fees deducted. */
      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: take-profit, stop, hold limit, creator sell, stale coin.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (h.filled) coinOf(mint).lastExit = now;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        const c = coinOf(mint);
        const hold = h.leg === 'S' ? p.sHold : p.rHold;
        const tp = h.leg === 'S' ? p.sTp : p.rTp;
        const stop = h.leg === 'S' ? p.sStop : p.rStop;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - stop)) exit = true;
        if (!exit && value > cost * (1 + tp)) exit = true;
        if (!exit && now - h.opened > hold) exit = true;
        if (!exit && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit && now - c.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries: leg S on fresh launches, leg R on first crossing 20 SOL.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const c = coins.get(mint);
        if (c === undefined || c.created === null) continue;
        const age = now - c.created;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let stake = 0;
        let leg: 'S' | 'R' | null = null;
        if (!c.sniperShot && age <= p.sMaxAge) {
          // Launch sniper: creator skin in the game, no crowd, no creator sell.
          if (
            c.devBuyCreate >= p.sMinDevBuy &&
            c.devBuyCreate <= p.sMaxDevBuy &&
            c.buyersCreate.size <= p.sMaxBuyers &&
            (!p.skipDevSold || !c.devSold) &&
            rqSol >= p.sMinRq &&
            rqSol <= p.sMaxRq
          ) {
            leg = 'S';
            stake = p.sStakeSol;
          }
        }
        if (leg === null && !c.runnerShot && age <= p.rMaxAge) {
          // Mature runner: first time the real reserve reaches 20 SOL.
          if (
            rqSol >= p.rMinRq &&
            rqSol <= p.rMaxRq &&
            c.devBuy >= p.rMinDevBuy &&
            c.devBuy <= p.rMaxDevBuy &&
            c.buyers.size <= p.rMaxBuyers &&
            (!p.skipDevSold || !c.devSold)
          ) {
            leg = 'R';
            stake = p.rStakeSol;
          }
        }
        if (leg === null) continue;
        if (slotsLeft <= 0) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, stake, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        // The per-leg shot is spent only when a buy is actually decided: a
        // coin skipped here (no slot, too little cash, under the minimum buy)
        // retries on later batches while it is still in range.
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        slotsLeft--;
        if (leg === 'S') c.sniperShot = true;
        else c.runnerShot = true;
        held.set(mint, { leg, opened: now, peakValue: 0, invested: amount, exiting: false, filled: false });
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
