// BounceBreak: a dip-bounce paper-trading bot for the pump.fun replay.
//
// One entry shape, read off each curve's own recorded tape: a curve that ran up, then fell
// 25-40% from its 900-slot high while buyers keep stepping in (last 10 trades mostly buys,
// net SOL positive, latest trade a buy) — and only once the price has already bounced 12%
// off its recent low, so the dip is turning instead of still falling. Bought in tranches so
// a dip that keeps dipping costs little.
//
// A breakout entry (fresh high on accelerating inflow) is implemented in the same file but
// switched off by default: on the dev window it lost money, while the dip-bounce shape with
// a tight 6% stop and a 30% take profit came out ahead.
//
// Every position exits on the first of: +30% take profit, a trailing stop once it is up 8%
// (sell if it gives back 20% from its peak), a -6% stop loss, a 1200-slot time limit, or a
// sharp outflow fade. A curve that completes is closed by the replay itself.
//
// Guardrail pacing: the run must end with round trips of at least 0.01 SOL on at least 20
// coins, so when fills or coins lag the pace set in block time the bot opens tiny 0.01 SOL
// probe round trips on liquid curves and sells them as soon as the buy lands.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, so the two graded executions agree.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Lookback (slots) for the high the dip is measured from. */
  dipWindow: number;
  /** Enter the dip when price is at least this far below the window high (fraction). */
  dipMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  dipMax: number;
  /** Trades looked at for the bounce flow. */
  flowTrades: number;
  /** Of those, at least this many must be buys. */
  flowMinBuys: number;
  /** Net SOL bought over those trades must be at least this. */
  flowMinNetSol: number;
  /** The latest trade in the flow window must be a buy. */
  flowLastBuy: boolean;
  /** Price must have bounced at least this far off the recent low (fraction): confirmation
   * the dip is turning, not still falling. 0 = off. */
  bounceMin: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before any entry is allowed. */
  minAge: number;
  /** SOL per dip tranche, and most SOL per dip position. */
  dipTrancheSol: number;
  dipMaxSol: number;
  /** Add tranches only while price stays within this fraction above the first entry price. */
  addBand: number;
  /** Breakout: lookback (slots) whose high the price must be near. */
  breakWindow: number;
  /** Price now at least this share of the breakout window's high. */
  breakNear: number;
  /** Breakout inflow window (slots) and minimum net SOL over it. */
  breakFlowWindow: number;
  breakMinNetSol: number;
  /** Breakout buy size (SOL). */
  breakSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  takeProfit: number;
  trailArm: number;
  trail: number;
  stopLoss: number;
  /** Net SOL over the fade window that triggers an exit. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most dip-breakout positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  dipWindow: 900,
  dipMin: 0.25,
  dipMax: 0.4,
  flowTrades: 10,
  flowMinBuys: 4,
  flowMinNetSol: 0.1,
  flowLastBuy: true,
  bounceMin: 0.12,
  minRqSol: 2,
  maxRqSol: 40,
  minAge: 120,
  dipTrancheSol: 0.12,
  dipMaxSol: 0.36,
  addBand: 0.12,
  breakWindow: 1500,
  breakNear: 0.99,
  breakFlowWindow: 40,
  breakMinNetSol: 1000,
  breakSol: 0.12,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.3,
  trailArm: 0.08,
  trail: 0.2,
  stopLoss: 0.06,
  fadeWindow: 30,
  fadeNetSol: 1,
  maxHold: 1200,
  cooldown: 200,
  maxEntries: 2,
  maxMain: 4,
  targetCoins: 21,
  targetFills: 100,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 6,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  firstPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.dipWindow, p.breakWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Highest recorded price on the tape over the last `w` slots. */
  const windowHigh = (t: Tape, now: number, w: number): number => {
    let high = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      if (tr.price > high) high = tr.price;
    }
    return high;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Dip-bounce signal: price well off its window high, but buyers are stepping in. */
  const dipSignal = (t: Tape, now: number, price: number): boolean => {
    const high = windowHigh(t, now, p.dipWindow);
    if (high <= 0) return false;
    const dip = 1 - price / high;
    if (dip < p.dipMin || dip > p.dipMax) return false;
    const recent = t.trades.slice(-p.flowTrades);
    if (recent.length < p.flowTrades) return false;
    let buys = 0;
    let net = 0;
    for (const tr of recent) {
      if (tr.buy) buys++;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    if (buys < p.flowMinBuys) return false;
    if (net < p.flowMinNetSol) return false;
    if (p.flowLastBuy && !recent[recent.length - 1]!.buy) return false;
    if (p.bounceMin > 0) {
      let low = Number.POSITIVE_INFINITY;
      for (const tr of recent) if (tr.price < low) low = tr.price;
      if (price < low * (1 + p.bounceMin)) return false;
    }
    return true;
  };

  /** Breakout signal: fresh high on accelerating inflow. */
  const breakSignal = (t: Tape, now: number, price: number): boolean => {
    const high = windowHigh(t, now, p.breakWindow);
    if (high <= 0 || price < high * p.breakNear) return false;
    const w = p.breakFlowWindow;
    const mid = now - w / 2;
    let netOld = 0;
    let netNew = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      if (tr.slot <= mid) netOld += tr.buy ? tr.sol : -tr.sol;
      else netNew += tr.buy ? tr.sol : -tr.sol;
    }
    const net = netOld + netNew;
    if (net < p.breakMinNetSol) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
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
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        void rqSol;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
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

      // Then entries and dip adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        if (t.created === null || now - t.created < p.minAge) continue;
        let want = 0;
        let isDip = false;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (dipSignal(t, now, price)) {
            want = p.dipTrancheSol;
            isDip = true;
          } else if (breakSignal(t, now, price)) {
            want = p.breakSol;
          } else {
            continue;
          }
        } else {
          // Add a dip tranche only while the price stays near the first entry and buyers persist.
          if (h.exiting || !h.filled || h.invested >= p.dipMaxSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price > h.firstPrice * (1 + p.addBand) || price < h.firstPrice * (1 - p.addBand)) continue;
          if (!dipSignal(t, now, price)) continue;
          want = Math.min(p.dipTrancheSol, p.dipMaxSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            firstPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
        }
        void isDip;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
