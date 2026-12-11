// Senja Pagi: a deterministic paper-trading bot for the Pump.fun 6H Paper
// Sprint (sponsor azazex, slug 5e97103c). Written by Akun 4 (Muse) in this
// session, starting from Akun 4's own earlier "Fajar Pagi" bot for the same
// house template (pumpfun-replay/v2) and reworked for this instance's kit.
//
// The core observation: on a fresh bonding curve the crowd rushes in first
// and the price fades right after, and a bot that answers two slots later
// can never catch the rush itself. So this bot only enters coins that open
// cleanly, rides the small grind that usually follows, and gets out quickly
// either way. It never chases a move that already happened, never waits for
// a reversal that rarely comes, and never lets a loser occupy one of the
// five position slots. Every choice is exact integer math on the reserves
// the harness reports; nothing reads the clock, the environment or a random
// source, so two runs of the same replay produce the same action log.
//
// Why this shape (from grading the kit's dev window in earlier rounds): a
// coin whose very first trade is a giant buy (several SOL, usually the
// creator or an insider) has already jumped before any bot can enter, so
// this bot only touches coins whose first buy is at most 1 SOL. A coin whose
// first trade is a sell is passed too: on a brand-new curve the first actor
// should be a buyer, and an immediate seller is dumping, not discovering.
// The grind after a clean open is small and brief, so the take-profit sits
// at +20%: enough to clear the roughly 4.6% round-trip cost of a
// minimum-size stake, small enough to actually trigger. Bigger take-profits
// and stop-losses both cost more than they save on this data, so the only
// other exit is a fixed short hold. A round trip costs about 1.25% of curve
// fees each way plus one 105,000 lamport transaction fee per order, which is
// why the stake is the guardrail minimum of 0.01 SOL. A runaway guard passes
// a coin whose price already ran 50% above where it was first seen — the
// move is over, never chase it. When free cash is short, a coin is left
// undecided instead of being passed for good: cash frees up as positions
// close, and the coin is still inside its decision window.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from "./vendor/makefun-bot.ts";

// --- Tunables (lamports, basis points or slots) ------------------------------

// SOL staked on each fresh coin: the guardrail minimum for a round trip.
const STAKE_SOL = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
// A buy must be at least this big to count as a round trip (guardrail).
const MIN_BUY_SOL = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
// Entry filter: the coin's very first buy must be at most this big. A bigger
// first buy means insiders already moved the price before any bot can enter.
const MAX_FIRST_BUY = LAMPORTS_PER_SOL; // 1 SOL
// Decide within this many trades of a coin's life, then never look at it again.
const DECIDE_TRADES = 40;
// Runaway guard: pass a coin whose price already ran this far above the
// price at which it was first seen (basis points).
const RUNAWAY_BPS = 15000; // +50%
// Exit: take profit at this multiple of the entry price (basis points).
const TAKE_PROFIT_BPS = 12000; // +20%
// Exit: flip every position after this many slots if the profit never came.
// Tuned on the dev window: 120 slots beats 150 (-0.0506 vs -0.0534 SOL),
// because a loser held longer only bleeds more curve fees.
const HOLD_SLOTS = 120;
// Slippage the harness may take before it refuses a fill. Buys stay bounded;
// sells are wide open so an exit is never refused for the price moving.
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 10000;

// --- Prices as exact fractions -----------------------------------------------

// A price is virtual quote reserves per virtual token reserve, kept as a
// fraction so every comparison is exact integer math, never a float.
type Price = { n: bigint; d: bigint };

function priceOf(quote: bigint, token: bigint): Price {
  return { n: quote, d: token };
}

// True when a >= b * bps / 10000, i.e. a is at least bps basis points of b.
function atLeastBy(a: Price, b: Price, bps: number): boolean {
  return a.n * b.d * 10000n >= BigInt(bps) * b.n * a.d;
}

// --- Per-coin bookkeeping ------------------------------------------------------

type Tracked = {
  mint: string;
  // SOL of the coin's very first buy; null until the first buy is seen.
  firstBuy: bigint | null;
  // Price at the moment the coin was first seen: the runaway guard's anchor.
  anchor: Price | null;
  trades: number;
  // True once the coin was bought or passed over for good.
  done: boolean;
};

type Holding = {
  mint: string;
  // Effective entry price from the buy fill: SOL spent per token received.
  entry: Price;
  buySlot: number;
};

const seen = new Map<string, Tracked>();
const open = new Map<string, Holding>();
const selling = new Set<string>();
const buying = new Set<string>();

function track(mint: string): Tracked {
  let t = seen.get(mint);
  if (t === undefined) {
    t = { mint, firstBuy: null, anchor: null, trades: 0, done: false };
    seen.set(mint, t);
  }
  return t;
}

// --- Fills: learn entries, clear exits -----------------------------------------

function settleFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith("_")) {
      // A harness close (complete / flatten / writeoff): the position is gone.
      open.delete(fill.mint);
      selling.delete(fill.mint);
      buying.delete(fill.mint);
      continue;
    }
    if (fill.side === "buy") {
      buying.delete(fill.mint);
      if (fill.status === "filled" && BigInt(fill.token_amount) > 0n) {
        const entry = priceOf(BigInt(fill.quote_lamports), BigInt(fill.token_amount));
        open.set(fill.mint, { mint: fill.mint, entry, buySlot: fill.decided_slot });
      }
    } else {
      selling.delete(fill.mint);
      if (fill.status === "filled") open.delete(fill.mint);
    }
  }
}

// --- Exits: take the grind, or flip on schedule --------------------------------

function pickSells(state: BotState, batch: Batch): SellInput[] {
  const out: SellInput[] = [];
  for (const pos of open.values()) {
    if (selling.has(pos.mint)) continue;
    const curve = state.curves.get(pos.mint);
    if (curve === undefined || curve.complete) continue;
    const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (mark.n <= 0n || mark.d <= 0n) continue;
    const hitTarget = atLeastBy(mark, pos.entry, TAKE_PROFIT_BPS);
    const tooOld = batch.slot - pos.buySlot >= HOLD_SLOTS;
    if (!hitTarget && !tooOld) continue;
    const held = state.positions.get(pos.mint);
    if (held === undefined || held.token_amount <= 0n) continue;
    out.push({
      side: "sell",
      mint: pos.mint,
      token_amount: held.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    selling.add(pos.mint);
  }
  return out;
}

// --- Entries: clean opens only, at the earliest moment the cap allows ----------

function pickBuys(state: BotState, batch: Batch): BuyInput[] {
  const { caps } = state.hello;
  const txFee = state.txFeeLamports();
  let cash = state.freeCashLamports();
  let room = caps.max_open_positions - state.committedPositionCount();
  const out: BuyInput[] = [];

  for (const event of batch.events) {
    if (out.length >= caps.max_orders_per_batch || room <= 0) break;
    const t = track(event.mint);
    if (t.done || buying.has(event.mint) || open.has(event.mint)) continue;
    const curve = state.curves.get(event.mint);
    if (curve === undefined || curve.complete) {
      t.done = true;
      continue;
    }
    if (event.event !== "TradeEvent") continue;

    t.trades += 1;
    if (t.anchor === null) {
      t.anchor = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    if (t.firstBuy === null) {
      if (!event.is_buy) {
        // The coin's first trade is a sell: someone is dumping out of a
        // brand-new curve, not discovering it. Pass this coin for good.
        t.done = true;
        continue;
      }
      t.firstBuy = BigInt(event.sol_amount);
      // A giant first buy means the price already jumped on insider flow
      // before any bot could enter: pass this coin over for good.
      if (t.firstBuy > MAX_FIRST_BUY) {
        t.done = true;
        continue;
      }
    }
    if (t.trades > DECIDE_TRADES) {
      t.done = true;
      continue;
    }
    // Runaway guard: if the price already ran far above where the coin was
    // first seen, the move is over — never chase it.
    const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (t.anchor !== null && atLeastBy(now, t.anchor, RUNAWAY_BPS)) {
      t.done = true;
      continue;
    }

    const cap = state.maxBuyLamports(event.mint);
    if (cap < MIN_BUY_SOL) continue;
    const amount = cap < STAKE_SOL ? cap : STAKE_SOL;
    if (cash < amount + txFee) {
      // Short on free cash right now: leave the coin undecided instead of
      // passing it for good. Cash frees up as positions close, and the coin
      // is still inside its 40-trade decision window, so a later batch can
      // take it.
      continue;
    }
    t.done = true;
    out.push({
      side: "buy",
      mint: event.mint,
      quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    buying.add(event.mint);
    cash -= amount + txFee;
    room -= 1;
  }
  return out;
}

// --- Wire loop -----------------------------------------------------------------

await runBot({
  onBatch(state: BotState, batch: Batch) {
    settleFills(batch);
    const orders = [...pickSells(state, batch), ...pickBuys(state, batch)];
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
