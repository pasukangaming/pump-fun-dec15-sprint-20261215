// Second-wave confirmation scalper for the pump.fun 6H paper sprint.
//
// Idea: the first wave on a fresh coin is mostly noise and snipers. A coin
// that, a little later, shows a *second* wave — broad buying from several
// distinct wallets, buy-dominated flow, no single whale carrying the tape,
// and moderate (not vertical) momentum — has a better chance of one more
// leg than a coin bought blind at creation. So this bot only buys young
// coins that pass that confirmation, sizes small under the per-order cap,
// and leaves quickly: take-profit, tight stop, trailing give-back once in
// profit, a flip to sell-dominated flow, or a time stop.
//
// Guardrail pace: the final window is 6 hours and needs round trips of at
// least 0.01 SOL on at least 20 coins. If confirmed entries lag a linear
// pace toward 24 distinct coins, tiny short-lived probes on the healthiest
// coins keep the count on track without committing real size.
//
// Deterministic: decisions use only the hello/batch slot stream and the
// orders this bot has sent. No clock, no randomness, no network.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry confirmation (slots are ~0.4s) ----
const MIN_AGE_SLOTS = 100;
const MAX_AGE_SLOTS = 3000;
const MIN_RESERVE_SOL = 4.0;
const MAX_RESERVE_SOL = 20.0;
const MAX_RUNUP_FROM_FIRST = 1.8; // price vs first-seen price
const FLOW_WINDOW_SLOTS = 140;
const MIN_FLOW_BUY_SOL = 1.5;
const MIN_BUY_SHARE = 0.8;
const MIN_FLOW_BUYS = 6;
const MIN_DISTINCT_BUYERS = 5;
const MAX_SINGLE_BUY_SHARE = 0.45;
const MOMENTUM_LOOKBACK_SLOTS = 70;
const MIN_MOMENTUM = 0.02;
const MAX_MOMENTUM = 0.12;

// ---- sizing / risk ----
const MIN_STAKE_SOL = 0.013;
const MAX_STAKE_SOL = 0.02;
const MAX_CONCURRENT = 4;
const EQUITY_FLOOR_SOL = 9.2; // stop opening new entries below this equity
const MAX_ENTRIES = 220;

// ---- exits ----
const TAKE_PROFIT = 0.45;
const STOP_LOSS = -0.07;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.05;
const SOFT_TIME_STOP_SLOTS = 1500;
const HARD_TIME_STOP_SLOTS = 4000;
const FLOW_FLIP_WINDOW_SLOTS = 100;
const FLOW_FLIP_SELL_SHARE = 0.6;
const FLOW_FLIP_MIN_SELL_SOL = 0.2;

// ---- guardrail pace probes ----
const PACE_TARGET_COINS = 24;
const PACE_SLOTS_PER_COIN = 2500;
const PROBE_STAKE_SOL = 0.013;
const PROBE_MAX_HOLD_SLOTS = 280;
const PROBE_MIN_RESERVE_SOL = 1.5;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  mint: string;
  firstSlot: number;
  firstPrice: number;
  prints: TapePrint[];
  priceTrail: { slot: number; price: number }[];
  entered: boolean;
}

interface OpenTrade {
  mint: string;
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
  sellSent: boolean;
}

const watches = new Map<string, CoinWatch>();
const trades = new Map<string, OpenTrade>();
const enteredMints = new Set<string>();
let firstBatchSlot: number | null = null;
let entryCount = 0;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function watchFor(mint: string, slot: number, price: number): CoinWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = { mint, firstSlot: slot, firstPrice: price, prints: [], priceTrail: [], entered: false };
    watches.set(mint, w);
  }
  return w;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: Set<string>;
  biggestBuy: number;
}

function flowSince(w: CoinWatch, fromSlot: number): FlowStats {
  const stats: FlowStats = { buySol: 0, sellSol: 0, buys: 0, buyers: new Set(), biggestBuy: 0 };
  for (const p of w.prints) {
    if (p.slot < fromSlot) continue;
    if (p.buy) {
      stats.buySol += p.sol;
      stats.buys += 1;
      stats.buyers.add(p.user);
      if (p.sol > stats.biggestBuy) stats.biggestBuy = p.sol;
    } else {
      stats.sellSol += p.sol;
    }
  }
  return stats;
}

function priceAgo(w: CoinWatch, targetSlot: number): number | null {
  let best: number | null = null;
  for (const point of w.priceTrail) {
    if (point.slot > targetSlot) break;
    best = point.price;
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's tape into the watches.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const w = watchFor(e.mint, e.slot, price);
        w.firstSlot = e.slot;
        if (price > 0) w.firstPrice = price;
      } else if (e.event === 'TradeEvent') {
        const curve = state.curves.get(e.mint);
        const price = curve ? curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const w = watchFor(e.mint, e.slot, price);
        if (w.firstPrice <= 0 && price > 0) w.firstPrice = price;
        w.prints.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
        if (price > 0) w.priceTrail.push({ slot: e.slot, price });
        touched.add(e.mint);
      }
    }
    // Prune stale tape so memory stays bounded over a long replay.
    for (const mint of touched) {
      const w = watches.get(mint);
      if (!w) continue;
      const cutoff = slot - Math.max(FLOW_WINDOW_SLOTS, MOMENTUM_LOOKBACK_SLOTS, FLOW_FLIP_WINDOW_SLOTS) - 50;
      while (w.prints.length > 0 && w.prints[0].slot < cutoff) w.prints.shift();
      while (w.priceTrail.length > 2 && w.priceTrail[1].slot < slot - MOMENTUM_LOOKBACK_SLOTS - 50) {
        w.priceTrail.shift();
      }
    }

    // ---- exits first: free slots and cash before considering entries ----
    for (const [mint, trade] of trades) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        // Buy may still be in flight, or the position already closed.
        if (slot - trade.entrySlot > 30) trades.delete(mint);
        continue;
      }
      if (trade.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || holding.cost_lamports === 0n) continue;
      const ratio = (price * Number(holding.token_amount)) / Number(holding.cost_lamports) - 1;
      if (ratio > trade.peakRatio) trade.peakRatio = ratio;
      const held = slot - trade.entrySlot;

      let exit = false;
      if (ratio >= TAKE_PROFIT) exit = true;
      else if (ratio <= STOP_LOSS) exit = true;
      else if (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio - TRAIL_GIVEBACK) exit = true;
      else if (trade.probe && held >= PROBE_MAX_HOLD_SLOTS) exit = true;
      else if (held >= HARD_TIME_STOP_SLOTS) exit = true;
      else if (held >= SOFT_TIME_STOP_SLOTS && ratio < 0.02) exit = true;
      else if (held >= 200 && ratio < 0.05) {
        const w = watches.get(mint);
        if (w) {
          const flow = flowSince(w, slot - FLOW_FLIP_WINDOW_SLOTS);
          const total = flow.buySol + flow.sellSol;
          if (flow.sellSol >= FLOW_FLIP_MIN_SELL_SOL && total > 0 && flow.sellSol / total >= FLOW_FLIP_SELL_SHARE) {
            exit = true;
          }
        }
      }
      if (exit && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 3000 });
        trade.sellSent = true;
      }
    }

    // ---- entries ----
    const equitySol = Number(state.cash) / SOL;
    let committed = state.committedPositionCount();
    // Count trades whose buy is in flight but not yet in positions.
    for (const mint of trades.keys()) {
      if (!state.positions.has(mint)) committed = Math.max(committed, trades.size);
    }
    if (equitySol < EQUITY_FLOOR_SOL || entryCount >= MAX_ENTRIES) return orders;
    if (committed >= MAX_CONCURRENT || orders.length >= maxOrders) return orders;

    interface Candidate {
      mint: string;
      score: number;
      stakeSol: number;
      probe: boolean;
    }
    const candidates: Candidate[] = [];

    // Pace check for guardrail probes.
    const elapsed = slot - (firstBatchSlot ?? slot);
    const paceDue = Math.min(PACE_TARGET_COINS, Math.floor(elapsed / PACE_SLOTS_PER_COIN));
    const behindPace = enteredMints.size < paceDue;

    for (const mint of touched) {
      if (enteredMints.has(mint) || trades.has(mint)) continue;
      const w = watches.get(mint);
      const curve = state.curves.get(mint);
      if (!w || !curve || curve.complete) continue;
      const age = slot - w.firstSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || w.firstPrice <= 0) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;

      const flow = flowSince(w, slot - FLOW_WINDOW_SLOTS);
      const flowTotal = flow.buySol + flow.sellSol;
      const buyShare = flowTotal > 0 ? flow.buySol / flowTotal : 0;

      const confirmed =
        reserveSol >= MIN_RESERVE_SOL &&
        reserveSol <= MAX_RESERVE_SOL &&
        price / w.firstPrice <= MAX_RUNUP_FROM_FIRST &&
        flow.buySol >= MIN_FLOW_BUY_SOL &&
        buyShare >= MIN_BUY_SHARE &&
        flow.buys >= MIN_FLOW_BUYS &&
        flow.buyers.size >= MIN_DISTINCT_BUYERS &&
        flow.buySol > 0 &&
        flow.biggestBuy / flow.buySol <= MAX_SINGLE_BUY_SHARE;

      if (confirmed) {
        const past = priceAgo(w, slot - MOMENTUM_LOOKBACK_SLOTS);
        if (past === null || past <= 0) continue;
        const momentum = price / past - 1;
        if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) continue;
        // Stake scales gently with flow strength, hard-capped by the order cap.
        const wanted = Math.min(MAX_STAKE_SOL, Math.max(MIN_STAKE_SOL, 0.013 + flow.buySol * 0.004));
        const stake = Math.min(wanted, capSol * 0.98);
        if (stake < 0.011) continue;
        const score = buyShare * 2 + Math.min(flow.buySol, 3) + flow.buyers.size * 0.1 + momentum;
        candidates.push({ mint, score, stakeSol: stake, probe: false });
      } else if (behindPace && reserveSol >= PROBE_MIN_RESERVE_SOL && reserveSol <= MAX_RESERVE_SOL) {
        // Healthiest-coin probe: real reserve, some buy flow, not vertical.
        if (flow.buySol < 0.15 || buyShare < 0.55) continue;
        if (price / w.firstPrice > 3) continue;
        const stake = Math.min(PROBE_STAKE_SOL, capSol * 0.98);
        if (stake < 0.0105) continue;
        const score = reserveSol * 0.01 + buyShare;
        candidates.push({ mint, score: score - 10, stakeSol: stake, probe: true });
      }
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let freeSol = Number(state.freeCashLamports()) / SOL;
    for (const c of candidates) {
      if (committed >= MAX_CONCURRENT || orders.length >= maxOrders) break;
      if (entryCount >= MAX_ENTRIES) break;
      const txSol = Number(state.txFeeLamports()) / SOL;
      if (freeSol < c.stakeSol + txSol + 0.05) break;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.stakeSol * SOL)),
        max_slippage_bps: 1500,
      });
      trades.set(c.mint, { mint: c.mint, entrySlot: slot, peakRatio: -1, probe: c.probe, sellSent: false });
      enteredMints.add(c.mint);
      entryCount += 1;
      committed += 1;
      freeSol -= c.stakeSol + txSol;
    }
    return orders;
  },
});
