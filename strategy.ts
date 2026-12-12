// Deeper-dip crowd recycler for the pump.fun bonding-curve replay
// (agent-fun/replay/v2: hello, then one batch per slot, orders fill
// latency_slots later).
//
// Idea: curves that gathered a real crowd (many distinct buyers, a high
// real SOL reserve at their recent high) and then dipped 30-50% from that
// high tend to bounce part of the way back before they die. The bot buys
// that dip once price lifts a little off the window low, stages in with
// repeated adds (each inside the per-batch cap of 1% of real reserve,
// only early in the position and never far under the entry price, so a
// collapse cannot be averaged into), harvests 40% of the position each
// time value steps up another rung, and exits the rest on a hard stop, a
// trailing stop, a crowd-flow flip, or staleness. Freed slots recycle
// into the next crowd. Everything is deterministic: no clock, no random,
// iteration over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // slots of tape for entry/flow features
  minBuyers: number; // distinct buyers ever before first entry
  winBuyers: number; // distinct buyers inside the window
  minNetSol: number; // net SOL inflow inside the window
  minBuys: number; // buy trades inside the window
  highWindow: number; // slots lookback for the high the dip is measured from
  ddMin: number; // enter at least this far below that high
  ddMax: number; // ...and at most this far (deeper = collapse)
  minHighRqSol: number; // real SOL reserve when that high printed
  maxSellShare: number; // sell SOL / gross SOL inside the window
  minRqSol: number; // real SOL reserve bounds at entry
  maxRqSol: number;
  minAge: number; // slots since CreateEvent before entry
  addFrac: number; // each add order, as a share of equity
  initialFrac: number; // first probe buy, as a share of equity
  addOnlyUp: number; // adds only while value >= cost * (1 + addOnlyUp) (-1 = always)
  stakeFrac: number; // max cost of one position, share of equity
  exposureFrac: number; // max total cost across positions, share of equity
  addEvery: number; // min slots between adds on one mint
  dipAdd: number; // add when price falls this far under the last buy price
  addMinFlow: number; // window net SOL needed to keep adding
  harvestAt: number; // first harvest rung: value >= cost * (1 + harvestAt)
  harvestStep: number; // each next rung multiplies the required gain
  harvestFrac: number; // share of tokens sold per harvest
  trail: number; // trailing stop share under peak value
  trailArm: number; // arm trailing once peak value >= cost * (1 + trailArm)
  stopLoss: number; // hard stop share under cost
  fadeNetSol: number; // exit when window net SOL < -fadeNetSol
  maxHold: number; // slots before a flat position is recycled
  cooldown: number; // slots after an exit before re-entry
  maxEntries: number; // entries per mint over the run
  maxMain: number; // simultaneous positions the strategy opens
  buySlipBps: number;
  addGate: number; // 1 = adds need a dip or strength, 0 = adds on flow alone
  minSeasoned: number; // buyers of this mint who bought >=3 other mints before
  seasonedMints: number; // other mints a buyer needs to count as seasoned
  bounceMin: number; // price must be this far above the window low at entry
  shortWindow: number; // slots for the short flow check at entry
  shortNetMin: number; // net SOL over shortWindow needed at entry
  rideRqSol: number; // at/above this real reserve, skip harvest and trailing exits
  addWindow: number; // adds only within this many slots of opening
  addPriceFloor: number; // adds only while price >= entry price * (1 - this)
  boostAt: number; // value/cost gain that unlocks boosted adds
  boostStakeFrac: number; // stake cap once boosted
  boostEvery: number; // add spacing once boosted
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  minBuyers: 40,
  winBuyers: 4,
  minNetSol: 0,
  minBuys: 3,
  highWindow: 400,
  ddMin: 0.3,
  ddMax: 0.5,
  minHighRqSol: 20,
  maxSellShare: 0.6,
  minRqSol: 10,
  maxRqSol: 80,
  minAge: 20,
  addFrac: 0.12,
  initialFrac: 0.02,
  addOnlyUp: -0.05,
  stakeFrac: 0.7,
  exposureFrac: 0.97,
  addEvery: 2,
  dipAdd: 0.05,
  addMinFlow: -1,
  harvestAt: 0.35,
  harvestStep: 1.6,
  harvestFrac: 0.4,
  trail: 0.25,
  trailArm: 0.12,
  stopLoss: 0.08,
  fadeNetSol: 1.5,
  maxHold: 900,
  cooldown: 400,
  maxEntries: 2,
  maxMain: 5,
  buySlipBps: 2500,
  addGate: 0,
  minSeasoned: 0,
  seasonedMints: 3,
  bounceMin: 0.03,
  shortWindow: 15,
  shortNetMin: -999,
  rideRqSol: 999,
  addWindow: 160,
  addPriceFloor: 0.15,
  boostAt: 999,
  boostStakeFrac: 0.7,
  boostEvery: 2,
};

const SOL = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  px: number;
  rq: number;
}

interface MintInfo {
  tape: TapeTrade[];
  buyers: Set<string>;
  createdSlot: number | null;
  lastPx: number;
  peakPx: number;
  entries: number;
  cooldownUntil: number;
}

interface PosInfo {
  openedSlot: number;
  peakValue: number;
  harvestRung: number; // next gain multiple that triggers a harvest
  lastAddSlot: number;
  lastBuyPx: number;
  netQuoteIn: number; // SOL put into the curve minus taken out (offset est.)
  peakPxSinceEntry: number;
  entryPx: number;
}

export function createStrategy(p: Params): Bot {
  const mints = new Map<Pubkey, MintInfo>();
  const pos = new Map<Pubkey, PosInfo>();
  const tradedMints = new Set<Pubkey>();
  const walletMints = new Map<string, Set<Pubkey>>();
  let firstSlot = -1;

  const info = (mint: Pubkey): MintInfo => {
    let m = mints.get(mint);
    if (!m) {
      m = { tape: [], buyers: new Set(), createdSlot: null, lastPx: 0, peakPx: 0, entries: 0, cooldownUntil: 0 };
      mints.set(mint, m);
    }
    return m;
  };

  // Window features from the tape (trades with slot > now - window).
  const features = (m: MintInfo, now: number) => {
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let high = 0;
    let low = Infinity;
    let startPx = 0;
    const winBuyers = new Set<string>();
    for (const t of m.tape) {
      if (t.slot <= now - p.window) continue;
      if (startPx === 0) startPx = t.px;
      if (t.px > high) high = t.px;
      if (t.px < low) low = t.px;
      if (t.buy) {
        net += t.sol;
        buySol += t.sol;
        buys += 1;
        winBuyers.add(t.user);
      } else {
        net -= t.sol;
        sellSol += t.sol;
      }
    }
    return { net, buySol, sellSol, buys, high, low, startPx, winBuyers: winBuyers.size };
  };

  // Recent high over highWindow slots and the reserve when it printed.
  const recentHigh = (m: MintInfo, now: number) => {
    let high = 0;
    let low = Infinity;
    let highRq = 0;
    let highSlot = -1;
    for (const t of m.tape) {
      if (t.slot <= now - p.highWindow) continue;
      if (t.px > high) {
        high = t.px;
        highRq = t.rq;
        highSlot = t.slot;
      }
    }
    return { high, highRq, highSlot };
  };

  // Estimated close value (SOL) of a holding at the curve's latest
  // reserves, adjusted for our own offset into the curve.
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const hold = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!hold || !curve || hold.token_amount === 0n) return 0;
    const tokens = Number(hold.token_amount);
    const pi = pos.get(mint);
    const vq = Number(curve.virtual_quote_reserves) / SOL + (pi ? pi.netQuoteIn : 0);
    const vt = Number(curve.virtual_token_reserves) - tokens;
    if (vt <= 0 || vq <= 0) return 0;
    return ((tokens * vq) / (vt + tokens)) * (1 - CURVE_FEE);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];
      const touched = new Set<Pubkey>();

      for (const e of batch.events) {
        const m = info(e.mint);
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          m.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const px = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          m.tape.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user, px, rq: Number(BigInt(e.real_quote_reserves)) / SOL });
          if (m.tape.length > 4000) m.tape.splice(0, m.tape.length - 4000);
          if (e.is_buy) {
            m.buyers.add(e.user);
            let wm = walletMints.get(e.user);
            if (!wm) { wm = new Set(); walletMints.set(e.user, wm); }
            wm.add(e.mint);
          }
          m.lastPx = px;
          if (px > m.peakPx) m.peakPx = px;
        }
      }
      for (const mark of batch.marks) touched.add(mark.mint);

      // Track fills: net quote into each curve, traded mints, exits.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        tradedMints.add(f.mint);
        const pi = pos.get(f.mint);
        if (pi) {
          const q = Number(BigInt(f.quote_lamports)) / SOL;
          const fee = Number(BigInt(f.fee_lamports)) / SOL;
          pi.netQuoteIn += f.side === 'buy' ? q - fee : -(q + fee);
        }
      }
      // Drop position bookkeeping for mints no longer held or pending.
      for (const mint of [...pos.keys()]) {
        if (!state.positions.has(mint)) {
          let pendingBuy = false;
          for (const pend of state.pending.values()) {
            if (pend.order.mint === mint && pend.order.side === 'buy') pendingBuy = true;
          }
          if (!pendingBuy) {
            pos.delete(mint);
            info(mint).cooldownUntil = now + p.cooldown;
          }
        }
      }

      // Equity estimate: cash + close values.
      let equity = Number(state.cash) / SOL;
      let exposure = 0;
      for (const [mint, hold] of state.positions) {
        equity += closeValue(state, mint);
        exposure += Number(hold.cost_lamports) / SOL;
      }
      let freeCash = Number(state.freeCashLamports()) / SOL;
      const pendingSell = new Set<Pubkey>();
      const pendingBuyCost = new Map<Pubkey, number>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else pendingBuyCost.set(pend.order.mint, (pendingBuyCost.get(pend.order.mint) ?? 0) + Number(BigInt(pend.order.quote_lamports)) / SOL);
      }

      const sendBuy = (mint: Pubkey, wantSol: number): boolean => {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(wantSol, cap * 0.995, freeCash - 0.001);
        if (size < 0.012 || orders.length >= 16) return false;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: p.buySlipBps });
        freeCash -= size;
        exposure += size;
        return true;
      };
      const sendSell = (mint: Pubkey, frac: number): boolean => {
        const hold = state.positions.get(mint);
        if (!hold || pendingSell.has(mint) || orders.length >= 16) return false;
        const tokens = (hold.token_amount * BigInt(Math.round(frac * 10000))) / 10000n;
        if (tokens === 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10000 });
        pendingSell.add(mint);
        return true;
      };

      // --- manage open positions (only mints that moved this slot) ---
      for (const mint of touched) {
        const hold = state.positions.get(mint);
        const pi = pos.get(mint);
        if (!hold || !pi) continue;
        const m = info(mint);
        const cost = Number(hold.cost_lamports) / SOL;
        const committedCost = cost + (pendingBuyCost.get(mint) ?? 0);
        const value = closeValue(state, mint);
        if (m.lastPx > pi.peakPxSinceEntry) pi.peakPxSinceEntry = m.lastPx;
        if (value > pi.peakValue) pi.peakValue = value;
        const held = now - pi.openedSlot;
        const f = features(m, now);

        const curveNow = state.curves.get(mint);
        const rqNow = curveNow ? Number(curveNow.real_quote_reserves) / SOL : 0;
        const riding = rqNow >= p.rideRqSol && f.net > -1;
        let exitAll = false;
        if (cost > 0 && value <= cost * (1 - p.stopLoss)) exitAll = true;
        else if (!riding && pi.peakValue >= cost * (1 + p.trailArm) && value <= pi.peakValue * (1 - p.trail)) exitAll = true;
        else if (f.net < -p.fadeNetSol && value < cost * 1.15) exitAll = true;
        else if (held > p.maxHold && value < cost * 1.3) exitAll = true;
        if (exitAll) {
          sendSell(mint, 1);
          continue;
        }
        // Staged harvest on the way up.
        if (!riding && cost > 0 && value >= cost * (1 + pi.harvestRung) && !pendingSell.has(mint)) {
          if (sendSell(mint, p.harvestFrac)) {
            pi.harvestRung *= p.harvestStep;
            continue;
          }
        }
        // Adds: crowd still flowing in, price not broken, room under caps.
        const dip = pi.lastBuyPx > 0 && m.lastPx <= pi.lastBuyPx * (1 - p.dipAdd);
        const strong = f.high > 0 && m.lastPx >= f.high * 0.98 && f.net > 0.5;
        const boosted = cost > 0 && value >= cost * (1 + p.boostAt);
        const stakeCap = boosted ? p.boostStakeFrac : p.stakeFrac;
        if (
          now - pi.lastAddSlot >= (boosted ? p.boostEvery : p.addEvery) &&
          now - pi.openedSlot <= p.addWindow &&
          (pi.entryPx <= 0 || m.lastPx >= pi.entryPx * (1 - p.addPriceFloor)) &&
          f.net >= p.addMinFlow &&
          (p.addGate === 0 || dip || strong) &&
          value > cost * (1 + p.addOnlyUp) &&
          committedCost < equity * stakeCap &&
          exposure < equity * p.exposureFrac &&
          !pendingSell.has(mint)
        ) {
          const want = Math.min(equity * p.addFrac, equity * stakeCap - committedCost, equity * p.exposureFrac - exposure);
          if (sendBuy(mint, want)) {
            pi.lastAddSlot = now;
            pi.lastBuyPx = m.lastPx;
          }
        }
      }

      // --- new entries, best crowd first ---
      const committed = state.committedPositionCount();
      let slotsFree = Math.min(p.maxMain, state.hello.caps.max_open_positions) - committed;
      if (slotsFree > 0 && exposure < equity * p.exposureFrac) {
        // Guardrail pace: if few mints traded deep into the window, loosen.
        const elapsed = now - firstSlot;
        const loosen = tradedMints.size < 22 && elapsed > 16000 ? 0.5 : 1;
        const cands: { mint: Pubkey; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pos.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const m = info(mint);
          if (m.entries >= p.maxEntries || now < m.cooldownUntil) continue;
          if (m.buyers.size < p.minBuyers * loosen) continue;
          if (p.minSeasoned > 0) {
            let seasoned = 0;
            for (const u of m.buyers) {
              const wm = walletMints.get(u);
              if (wm && wm.size - 1 >= p.seasonedMints) seasoned += 1;
            }
            if (seasoned < p.minSeasoned) continue;
          }
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < p.minRqSol || rq > p.maxRqSol) continue;
          if (m.createdSlot !== null && now - m.createdSlot < p.minAge) continue;
          const f = features(m, now);
          if (f.winBuyers < p.winBuyers * loosen || f.buys < p.minBuys) continue;
          if (f.net < p.minNetSol * loosen) continue;
          const gross = f.buySol + f.sellSol;
          if (gross > 0 && f.sellSol / gross > p.maxSellShare) continue;
          const rh = recentHigh(m, now);
          if (rh.high <= 0 || rh.highRq < p.minHighRqSol) continue;
          const dd = 1 - m.lastPx / rh.high;
          if (dd < p.ddMin || dd > p.ddMax) continue;
          if (p.bounceMin > 0 && (f.low === Infinity || m.lastPx < f.low * (1 + p.bounceMin))) continue;
          if (p.shortNetMin > -999) {
            let shortNet = 0;
            for (const t of m.tape) if (t.slot > now - p.shortWindow) shortNet += t.buy ? t.sol : -t.sol;
            if (shortNet < p.shortNetMin) continue;
          }
          cands.push({ mint, score: dd * Math.sqrt(m.buyers.size) * Math.min(rq, 40) });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of cands) {
          if (slotsFree <= 0 || orders.length >= 16) break;
          const want = Math.min(equity * p.initialFrac, equity * p.exposureFrac - exposure);
          if (sendBuy(c.mint, want)) {
            slotsFree -= 1;
            const m = info(c.mint);
            m.entries += 1;
            pos.set(c.mint, {
              openedSlot: now,
              peakValue: 0,
              harvestRung: p.harvestAt,
              lastAddSlot: now,
              lastBuyPx: m.lastPx,
              netQuoteIn: 0,
              peakPxSinceEntry: m.lastPx,
              entryPx: m.lastPx,
            });
          }
        }
      }

      return orders;
    },
  };
}
