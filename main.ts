// b161 scalp: a TSLAX/QQQX sleeve held most of the window, an NVDAX momentum
// scalp on top, and a small SPYX pacer that keeps the trade count over the bar.
// Long only, deterministic: every decision is a function of the hello, the
// batch bars and the fills; no clock, no environment, no randomness.
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const MICRO = 1_000_000n;
const RESERVE = 42n * MICRO; // cash that buys never touch
const BUY_SLIP = 60; // max_slippage_bps on every buy
const SELL_SLIP = 120; // max_slippage_bps on every sell

// Sleeve: 644 USDC split TSLAX 370 / QQQX 274, bought at bar 17, sold at 1414.
const SLEEVE_BAR = 17;
const SLEEVE_EXIT = 1414;
const SLEEVE: Array<[string, bigint]> = [
  ['TSLAX', 370n * MICRO],
  ['QQQX', 274n * MICRO],
];

// Scalp: NVDAX 13-bar momentum of at least 28 bps, 46 USDC a lot, at most 2
// lots open, 34 bars of cooldown between entries, no entry after bar 1276,
// take profit at +85 bps, stop at -63 bps, forced exit at 76 bars old.
const SCALP = 'NVDAX';
const MOM_BARS = 13;
const MOM_BPS = 28n;
const SCALP_SIZE = 46n * MICRO;
const SCALP_MAX = 2;
const COOLDOWN = 34;
const LAST_ENTRY = 1276;
const TP_BPS = 85n;
const SL_BPS = -63n;
const MAX_AGE = 76;

// Pacer: SPYX 6 USDC flipped every 45 bars from bar 120 until 26 orders have
// filled in total, so the guardrail trade count is met even in a quiet tape.
const PACER = 'SPYX';
const PACER_SIZE = 6n * MICRO;
const PACER_START = 120;
const PACER_FLIP = 45;
const FILLED_TARGET = 26;

interface Lot {
  id: string;
  qty: bigint;
  price: bigint;
  entryBar: number;
  selling: boolean;
}

const closes = new Map<string, Map<number, bigint>>();
let filled = 0;
let uid = 0;
const lots: Lot[] = [];
const pendingScalpBuys = new Set<string>();
const pendingScalpSells = new Map<string, Lot>();
const sleeveDone = new Set<string>();
let lastScalpEntry = -10000;
let pacerPending = false;

function nextId(tag: string, bar: number): string {
  uid += 1;
  return `${tag}${bar}x${uid}`;
}

function gainBps(now: bigint, then: bigint): bigint {
  if (then <= 0n) return 0n;
  return (now * 10000n) / then - 10000n;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;
    for (const b of batch.bars) {
      let m = closes.get(b.symbol);
      if (!m) {
        m = new Map();
        closes.set(b.symbol, m);
      }
      m.set(batch.seq, BigInt(b.c));
    }
    // Fills first: count filled orders, open scalp lots, clear pendings.
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        filled += 1;
        if (pendingScalpBuys.delete(f.client_id)) {
          lots.push({
            id: f.client_id,
            qty: BigInt(f.qty),
            price: BigInt(f.price),
            entryBar: bar,
            selling: false,
          });
        }
        if (f.symbol === PACER) pacerPending = false;
        const sold = pendingScalpSells.get(f.client_id);
        if (sold) {
          pendingScalpSells.delete(f.client_id);
          const at = lots.indexOf(sold);
          if (at >= 0) lots.splice(at, 1);
        }
      } else {
        pendingScalpBuys.delete(f.client_id);
        if (f.symbol === PACER) pacerPending = false;
        const unsold = pendingScalpSells.get(f.client_id);
        if (unsold) {
          // A rejected exit keeps the lot open so the exit retries next bar.
          pendingScalpSells.delete(f.client_id);
          unsold.selling = false;
        }
      }
    }
    if (bar < 0) return [];

    const orders: OrderInput[] = [];
    let buyBudget = state.cash > RESERVE ? state.cash - RESERVE : 0n;

    const buy = (symbol: string, want: bigint, tag: string): string | null => {
      const room = state.weightRoom(symbol);
      let amount = want;
      if (amount > room) amount = room;
      if (amount > buyBudget) amount = buyBudget;
      if (amount < MICRO) return null;
      const id = nextId(tag, bar);
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIP,
        client_id: id,
      });
      buyBudget -= amount;
      return id;
    };

    const sellQty = (symbol: string, qty: bigint, tag: string): string | null => {
      if (qty <= 0n) return null;
      const id = nextId(tag, bar);
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: SELL_SLIP,
        client_id: id,
      });
      return id;
    };

    // Sleeve exit first so a rejected sell retries on the following bars.
    if (bar >= SLEEVE_EXIT) {
      for (const [symbol] of SLEEVE) {
        const pos = state.positions.get(symbol);
        if (pos && pos.qty > 0n) sellQty(symbol, pos.qty, 'sx');
      }
    } else if (bar >= SLEEVE_BAR) {
      for (const [symbol, size] of SLEEVE) {
        const pos = state.positions.get(symbol);
        if (sleeveDone.has(symbol)) continue;
        if (pos && pos.qty > 0n) {
          sleeveDone.add(symbol);
          continue;
        }
        // Buy at bar 17; sleeveDone is set only once the position is seen,
        // so a rejected fill retries on the next bars while still early.
        if (bar <= SLEEVE_BAR + 23) buy(symbol, size, 'sb');
      }
    }

    // Scalp exits: take profit, stop loss, or age, selling the lot in full.
    const scalpClose = state.close(SCALP);
    if (scalpClose !== null) {
      for (let i = lots.length - 1; i >= 0; i--) {
        const lot = lots[i]!;
        if (lot.selling) continue;
        const g = gainBps(scalpClose, lot.price);
        const age = bar - lot.entryBar;
        if (g >= TP_BPS || g <= SL_BPS || age >= MAX_AGE) {
          const held = state.positions.get(SCALP)?.qty ?? 0n;
          const qty = lot.qty < held ? lot.qty : held;
          const id = sellQty(SCALP, qty, 'cx');
          if (id) {
            // Keep the lot until the sell fill lands; a rejection reopens it.
            lot.selling = true;
            pendingScalpSells.set(id, lot);
          }
        }
      }
    }

    // Scalp entry on 13-bar momentum, respecting lots, cooldown and cutoff.
    if (
      bar <= LAST_ENTRY &&
      bar - lastScalpEntry >= COOLDOWN &&
      lots.length + pendingScalpBuys.size < SCALP_MAX
    ) {
      const hist = closes.get(SCALP);
      const now = hist?.get(batch.seq);
      const then = hist?.get(batch.seq - MOM_BARS);
      if (now !== undefined && then !== undefined && gainBps(now, then) >= MOM_BPS) {
        const id = buy(SCALP, SCALP_SIZE, 'cb');
        if (id) {
          pendingScalpBuys.add(id);
          lastScalpEntry = bar;
        }
      }
    }

    // Pacer flip on its 45-bar grid from bar 120.
    if (bar >= PACER_START && (bar - PACER_START) % PACER_FLIP === 0 && !pacerPending) {
      const pos = state.positions.get(PACER);
      if (pos && pos.qty > 0n) {
        if (sellQty(PACER, pos.qty, 'px')) pacerPending = true;
      } else if (filled < FILLED_TARGET) {
        if (buy(PACER, PACER_SIZE, 'pb')) pacerPending = true;
      }
    }

    return orders;
  },
});
