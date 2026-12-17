// Pump.fun 6H paper sprint bot (Dec 17) — deterministic, paper money only.
//
// Two sleeves share the five position slots the harness allows:
//   * Main sleeve (up to 4 concurrent): young coins that have already proven
//     broad, buy-led traction — a real SOL reserve of a few SOL built by many
//     distinct buyers, sell flow a small fraction of buy flow both overall
//     and in the last ~200 slots, no single buyer dominating, the creator
//     not dumping. Entries are capped by the per-batch size cap (1% of
//     the real reserve) and by a tight buy-slippage limit, so a coin that
//     runs away during the fill latency is skipped rather than chased;
//     small adds follow only into positions already winning, so size is
//     earned by continued strength rather than committed up front.
//     Exits bank part of a large win, then trail the rest: a hard stop, a
//     give-back limit from the peak mark, a reserve-drain exit, a
//     flow-reversal exit and a time exit.
//   * Probe sleeve (1 at a time): tiny ~0.0125 SOL round trips
//     on liquid, buy-led coins, closed after ~50 slots or a +8%/-7% move.
//     These exist to satisfy the guardrail of a >=0.01 SOL round trip on at
//     least 20 distinct coins without forcing the main signal to trade
//     mediocre coins at size.
//
// Total committed cost is capped well under half the 10 SOL bankroll, so
// even a total loss on every open position cannot breach the 50% maximum
// drawdown guardrail. No randomness, no clock, no network: every decision
// is a pure function of the batches seen so far, so the two graded runs
// produce identical orders for identical input.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- main sleeve parameters -------------------------------------------------
const MAIN_MIN_REAL = 2.5; // SOL of real reserve: traction is real, not a seed buy
const MAIN_MAX_REAL = 12; // beyond this the easy multiple is already gone
const MAIN_MIN_BUYERS = 24;
const MAIN_MIN_TRADES = 32;
const MAIN_MAX_AGE_SLOTS = 800;
const MAIN_MAX_SELL_RATIO = 0.32; // cumulative sell SOL / buy SOL
const MAIN_RECENT_BUY_MIN = 0.6; // SOL bought in the recent window
const MAIN_RECENT_RATIO = 2.4; // recent buy SOL >= ratio * recent sell SOL
const MAIN_MAX_SINGLE_BUYER_SHARE = 0.30;
const MAIN_MAX_CONCURRENT = 4;
const MAIN_MAX_ENTRIES = 28;
const MAIN_ADD_EVERY_SLOTS = 8;
const MAIN_MAX_ADDS = 4;
const MAIN_MAX_COST_SOL = 0.18; // per coin, fees included
const MAX_TOTAL_COST_SOL = 2.2; // all positions together
const MAIN_ORDER_SOL = 0.06; // per order, further capped by the harness size cap

// ---- probe sleeve parameters ------------------------------------------------
const PROBE_MIN_REAL = 1.5;
const PROBE_MAX_REAL = 9;
const PROBE_MIN_BUYERS = 12;
const PROBE_MIN_TRADES = 18;
const PROBE_MAX_AGE_SLOTS = 1500;
const PROBE_MAX_SELL_RATIO = 0.5;
const PROBE_ORDER_SOL = 0.0125;
const PROBE_MIN_ORDER_SOL = 0.0115; // safely above the 0.01 SOL round-trip bar
const PROBE_MAX_CONCURRENT = 1;
const PROBE_HOLD_SLOTS = 50;
const ROUND_TRIP_TARGET = 22; // distinct coins, bar is 20
const PROBE_MAX_ENTRIES = 28;

// ---- shared -----------------------------------------------------------------
const RECENT_WINDOW_SLOTS = 200;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 4000;
const RETRY_COOLDOWN_SLOTS = 15;

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinStats {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  largestBuySol: number;
  creatorSellSol: number;
  realSol: number;
  peakRealSol: number;
  price: number; // virtual quote / virtual token reserves
  lastTradeSlot: number;
  flow: FlowTick[]; // recent window, oldest first, pruned from flowHead
  flowHead: number;
  recentBuySol: number;
  recentSellSol: number;
}

interface PositionMeta {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakRatio: number;
  peakRealSol: number;
  lastAddSlot: number;
  adds: number;
  bankedPartial: boolean;
  buySolTotal: number;
  sellSolTotal: number;
}

interface Intent {
  mint: string;
  kind: 'main' | 'probe';
  side: 'buy' | 'sell';
  partial: boolean;
}

const coins = new Map<string, CoinStats>();
const metas = new Map<string, PositionMeta>();
const intents = new Map<string, Intent>();
const tradedMints = new Set<string>(); // any filled buy, ever
const roundTripped = new Set<string>(); // distinct coins with a closed >=0.01 SOL round trip
const cooldownUntil = new Map<string, number>();
let mainEntries = 0;
let probeEntries = 0;
let orderCounter = 0;
let lastPruneSlot = -1;

function nextId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

function statsFor(mint: string): CoinStats {
  let s = coins.get(mint);
  if (s === undefined) {
    s = {
      mint,
      createdSlot: null,
      creator: null,
      trades: 0,
      buyers: new Set(),
      buySol: 0,
      sellSol: 0,
      largestBuySol: 0,
      creatorSellSol: 0,
      realSol: 0,
      peakRealSol: 0,
      price: 0,
      lastTradeSlot: -1,
      flow: [],
      flowHead: 0,
      recentBuySol: 0,
      recentSellSol: 0,
    };
    coins.set(mint, s);
  }
  return s;
}

function pruneFlow(s: CoinStats, slot: number): void {
  const cutoff = slot - RECENT_WINDOW_SLOTS;
  while (s.flowHead < s.flow.length && s.flow[s.flowHead].slot < cutoff) {
    const t = s.flow[s.flowHead];
    if (t.buy) s.recentBuySol -= t.sol;
    else s.recentSellSol -= t.sol;
    s.flowHead += 1;
  }
  if (s.flowHead > 512 && s.flowHead * 2 > s.flow.length) {
    s.flow = s.flow.slice(s.flowHead);
    s.flowHead = 0;
  }
  if (s.recentBuySol < 0) s.recentBuySol = 0;
  if (s.recentSellSol < 0) s.recentSellSol = 0;
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const s = statsFor(e.mint);
    if (e.event === 'CreateEvent') {
      s.createdSlot = e.slot;
      s.creator = e.creator;
      s.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      s.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      s.trades += 1;
      s.lastTradeSlot = e.slot;
      s.realSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
      if (s.realSol > s.peakRealSol) s.peakRealSol = s.realSol;
      s.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      if (s.creator === null) s.creator = e.creator;
      pruneFlow(s, e.slot);
      s.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      if (e.is_buy) {
        s.buySol += sol;
        s.recentBuySol += sol;
        s.buyers.add(e.user);
        if (sol > s.largestBuySol) s.largestBuySol = sol;
      } else {
        s.sellSol += sol;
        s.recentSellSol += sol;
        if (e.user === s.creator) s.creatorSellSol += sol;
      }
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        touched.push(e.mint);
      }
    }
  }
  return touched;
}

function handleFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const intent = intents.get(f.client_id);
    if (intent !== undefined) intents.delete(f.client_id);
    const sol = Number(BigInt(f.quote_lamports)) / LAMPORTS;
    if (f.status !== 'filled') {
      if (intent !== undefined && intent.side === 'buy') {
        cooldownUntil.set(f.mint, batch.slot + RETRY_COOLDOWN_SLOTS);
      }
      continue;
    }
    if (f.side === 'buy') {
      tradedMints.add(f.mint);
      let meta = metas.get(f.mint);
      if (meta === undefined) {
        meta = {
          kind: intent?.kind ?? 'main',
          entrySlot: f.slot,
          peakRatio: 1,
          peakRealSol: coins.get(f.mint)?.realSol ?? 0,
          lastAddSlot: f.slot,
          adds: 0,
          bankedPartial: false,
          buySolTotal: 0,
          sellSolTotal: 0,
        };
        metas.set(f.mint, meta);
        if (meta.kind === 'main') mainEntries += 1;
        else probeEntries += 1;
      } else if (intent !== undefined && intent.side === 'buy') {
        meta.adds += 1;
        meta.lastAddSlot = f.slot;
      }
      meta.buySolTotal += sol;
    } else {
      const meta = metas.get(f.mint);
      if (meta !== undefined) {
        meta.sellSolTotal += sol;
        if (intent?.partial) meta.bankedPartial = true;
      }
    }
  }
  // Retire metas whose position is gone and which have no order in flight.
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  for (const [mint, meta] of [...metas]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) {
      if (meta.buySolTotal >= 0.01 && meta.sellSolTotal > 0) roundTripped.add(mint);
      metas.delete(mint);
    }
  }
}

function pendingFor(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

function committedCostSol(state: BotState): number {
  let total = 0;
  for (const h of state.positions.values()) total += Number(h.cost_lamports) / LAMPORTS;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(BigInt(p.order.quote_lamports)) / LAMPORTS;
  }
  return total;
}

function kindCount(state: BotState, kind: 'main' | 'probe'): number {
  let n = 0;
  const counted = new Set<string>();
  for (const mint of state.positions.keys()) {
    if (metas.get(mint)?.kind === kind) {
      n += 1;
      counted.add(mint);
    }
  }
  for (const intent of intents.values()) {
    if (intent.side === 'buy' && intent.kind === kind && !counted.has(intent.mint)) n += 1;
  }
  return n;
}

function mainSignal(s: CoinStats, slot: number): number {
  // Returns a ranking score > 0 when the coin qualifies, else 0.
  if (s.createdSlot === null) return 0;
  const age = slot - s.createdSlot;
  if (age < 10 || age > MAIN_MAX_AGE_SLOTS) return 0;
  if (s.realSol < MAIN_MIN_REAL || s.realSol > MAIN_MAX_REAL) return 0;
  if (s.buyers.size < MAIN_MIN_BUYERS || s.trades < MAIN_MIN_TRADES) return 0;
  if (s.buySol <= 0 || s.sellSol > MAIN_MAX_SELL_RATIO * s.buySol) return 0;
  if (s.largestBuySol > MAIN_MAX_SINGLE_BUYER_SHARE * s.buySol) return 0;
  if (s.creatorSellSol > 0.2 || s.creatorSellSol > 0.05 * s.buySol) return 0;
  pruneFlow(s, slot);
  if (s.recentBuySol < MAIN_RECENT_BUY_MIN) return 0;
  if (s.recentBuySol < MAIN_RECENT_RATIO * Math.max(s.recentSellSol, 0.01)) return 0;
  // Rank by breadth and reserve, deterministically.
  return Math.log(1 + s.realSol) * 10 + Math.min(s.buyers.size, 200) / 20 + s.recentBuySol;
}

function probeSignal(s: CoinStats, slot: number): boolean {
  if (s.createdSlot === null) return false;
  const age = slot - s.createdSlot;
  if (age > PROBE_MAX_AGE_SLOTS) return false;
  if (s.realSol < PROBE_MIN_REAL || s.realSol > PROBE_MAX_REAL) return false;
  if (s.buyers.size < PROBE_MIN_BUYERS || s.trades < PROBE_MIN_TRADES) return false;
  if (s.buySol <= 0 || s.sellSol > PROBE_MAX_SELL_RATIO * s.buySol) return false;
  if (s.creatorSellSol > 0.2) return false;
  pruneFlow(s, slot);
  if (s.recentBuySol < 0.35) return false;
  if (s.recentBuySol < 1.6 * Math.max(s.recentSellSol, 0.01)) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = ingest(batch);
    handleFills(state, batch);

    // Drop stats for long-dead coins so memory stays bounded on a 6h window.
    if (slot - lastPruneSlot >= 5000) {
      lastPruneSlot = slot;
      for (const [mint, s] of [...coins]) {
        if (!state.positions.has(mint) && !metas.has(mint) && slot - s.lastTradeSlot > 6000) {
          coins.delete(mint);
        }
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let totalCost = committedCostSol(state);
    const ordered = new Set<string>();
    let orderedBuys = 0;

    const pushBuy = (mint: string, kind: 'main' | 'probe', wantSol: number): boolean => {
      if (orders.length >= maxOrders || ordered.has(mint)) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(wantSol, capSol);
      if (amount < 0.005) return false;
      if (kind === 'probe' && amount < PROBE_MIN_ORDER_SOL) return false;
      if (freeSol < amount + txSol) return false;
      if (totalCost + amount > MAX_TOTAL_COST_SOL + (kind === 'probe' ? 0.05 : 0)) return false;
      const id = nextId(kind === 'main' ? 'm' : 'p');
      intents.set(id, { mint, kind, side: 'buy', partial: false });
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      ordered.add(mint);
      orderedBuys += 1;
      freeSol -= amount + txSol;
      totalCost += amount;
      return true;
    };

    const pushSell = (mint: string, fraction: number, partial: boolean): boolean => {
      if (orders.length >= maxOrders || ordered.has(mint)) return false;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) return false;
      let tokens = (holding.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (tokens <= 0n) tokens = holding.token_amount;
      if (tokens > holding.token_amount) tokens = holding.token_amount;
      const meta = metas.get(mint);
      const id = nextId('s');
      intents.set(id, { mint, kind: meta?.kind ?? 'main', side: 'sell', partial });
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: tokens,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      ordered.add(mint);
      freeSol -= txSol;
      return true;
    };

    // ---- exits first --------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      const meta = metas.get(mint);
      const s = coins.get(mint);
      if (meta === undefined || s === undefined || s.price <= 0) continue;
      if (pendingFor(state, mint)) continue;
      const avgEntryPrice = Number(holding.cost_lamports) / Number(holding.token_amount); // lamports per token, same units as s.price
      if (!(avgEntryPrice > 0)) continue;
      const ratio = s.price / avgEntryPrice; // mark value vs cost, before sell fees
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      if (s.realSol > meta.peakRealSol) meta.peakRealSol = s.realSol;
      const heldSlots = slot - meta.entrySlot;
      pruneFlow(s, slot);

      if (meta.kind === 'probe') {
        if (heldSlots >= PROBE_HOLD_SLOTS || ratio >= 1.08 || ratio <= 0.93) {
          pushSell(mint, 1, false);
        }
        continue;
      }

      // Main exits, most urgent first. The typical winner in this market
      // spikes a few tens of percent and then fades, so the plan is to
      // bank a solid spike outright rather than trail for a multiple.
      if (s.realSol >= 72) {
        pushSell(mint, 1, false); // near migration: lock it in
      } else if (ratio >= 2.6) {
        pushSell(mint, 1, false); // exceptional win: take it all
      } else if (ratio >= 1.35 && !meta.bankedPartial) {
        pushSell(mint, 0.55, true); // bank over half, trail the rest
      } else if (ratio <= 0.84) {
        pushSell(mint, 1, false); // hard stop
      } else if (meta.peakRatio >= 1.2 && ratio <= meta.peakRatio * 0.82) {
        pushSell(mint, 1, false); // spike fading: keep what is left of it
      } else if (heldSlots > 40 && meta.peakRealSol > 0 && s.realSol <= 0.75 * meta.peakRealSol) {
        pushSell(mint, 1, false); // reserve draining away
      } else if (
        s.recentSellSol > 0.6 &&
        s.recentSellSol > 1.6 * Math.max(s.recentBuySol, 0.01) &&
        ratio < 1.1
      ) {
        pushSell(mint, 1, false); // flow has flipped against us
      } else if (heldSlots > 1600 || (heldSlots > 800 && ratio < 1.05)) {
        pushSell(mint, 1, false); // time exit: capital back to work
      }
    }

    // ---- pyramid adds into main positions that still qualify ----------------
    for (const mint of state.positions.keys()) {
      const meta = metas.get(mint);
      const s = coins.get(mint);
      if (meta === undefined || s === undefined || meta.kind !== 'main') continue;
      if (ordered.has(mint) || pendingFor(state, mint)) continue;
      if (meta.adds >= MAIN_MAX_ADDS) continue;
      if (slot - meta.lastAddSlot < MAIN_ADD_EVERY_SLOTS) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (costSol >= MAIN_MAX_COST_SOL) continue;
      if (s.realSol < 0.95 * meta.peakRealSol) continue; // strength fading
      pruneFlow(s, slot);
      if (s.recentBuySol < 1.6 * Math.max(s.recentSellSol, 0.01)) continue;
      const avgEntryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (s.price < 1.05 * avgEntryPrice || s.price > 1.3 * avgEntryPrice) continue; // only add into a position already winning, never average down
      pushBuy(mint, 'main', Math.min(MAIN_ORDER_SOL, MAIN_MAX_COST_SOL - costSol));
    }

    // ---- new entries ----------------------------------------------------------
    const committed = state.committedPositionCount() + orderedBuys;
    let slotsFree = state.hello.caps.max_open_positions - committed;
    if (slotsFree > 0) {
      const candidates: Array<{ mint: string; score: number }> = [];
      for (const mint of touched) {
        if (tradedMints.has(mint) || state.positions.has(mint)) continue;
        if (pendingFor(state, mint) || ordered.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? -1) > slot) continue;
        const s = coins.get(mint);
        if (s === undefined) continue;
        const score = mainSignal(s, slot);
        if (score > 0) candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0) break;
        if (kindCount(state, 'main') >= MAIN_MAX_CONCURRENT) break;
        if (mainEntries >= MAIN_MAX_ENTRIES) break;
        if (pushBuy(c.mint, 'main', MAIN_ORDER_SOL)) slotsFree -= 1;
      }
    }

    // ---- probes, only while the round-trip guardrail still needs them -------
    const distinctSoFar = new Set<string>([...roundTripped, ...tradedMints]).size;
    if (
      slotsFree > 0 &&
      distinctSoFar < ROUND_TRIP_TARGET &&
      probeEntries < PROBE_MAX_ENTRIES &&
      kindCount(state, 'probe') < PROBE_MAX_CONCURRENT
    ) {
      for (const mint of touched) {
        if (slotsFree <= 0 || kindCount(state, 'probe') >= PROBE_MAX_CONCURRENT) break;
        if (tradedMints.has(mint) || state.positions.has(mint)) continue;
        if (pendingFor(state, mint) || ordered.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? -1) > slot) continue;
        const s = coins.get(mint);
        if (s === undefined || !probeSignal(s, slot)) continue;
        if (pushBuy(mint, 'probe', PROBE_ORDER_SOL)) slotsFree -= 1;
      }
    }

    return orders;
  },
});
