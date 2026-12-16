// Sixth Bell — a washout-bounce bot for the pump.fun 6h paper sprint.
//
// The harness greets us with a hello line, then streams batch messages;
// every batch carries a slot, trade events, marks, fills and the account,
// and we answer each batch with one reply line holding our orders.
//
// Reading of the market: most fresh pump.fun coins die, but a coin that
// pulled real SOL into its curve and drew a crowd of distinct buyers has
// shown demand once. When such a coin later trades at a deep discount to
// its own peak and a buy tick lifts the price again, the bounce is worth
// a small clip. We bank it fast:
// a modest take-profit, a tight stop, a trailing exit once the bounce
// has legs, and a time stop so slots keep rotating. Clips stay small and
// attempts are capped, because fees punish churn; late in the window the
// entry bar eases only if round trips still owe the guardrail.

import { createInterface } from "node:readline";

type Coin = {
  px: number;
  peakPx: number;
  curveSol: number;
  buyers: Set<string>;
  creator: string;
  touchedSlot: number;
  buyTicks: number[]; // last few buy-trade prices, oldest first
  graduated: boolean;
  creatorOut: boolean;
};

type Position = {
  mint: string;
  openedSlot: number;
  entryPx: number;
  bestPx: number;
  closing: boolean;
};

const ROOM = 5; // harness allows at most five open positions
const ATTEMPT_CAP = 34;
const PROFIT_LINE = 1.25; // bank the bounce at +25%
const LOSS_LINE = 0.93; // cut at -7%
const TRAIL_ARM = 1.1; // once +10% seen, trail the peak
const TRAIL_GIVEBACK = 0.90; // exit after giving back 10% from the peak
const HOLD_LIMIT = 1800; // slots before the time stop fires
const DEEP_CURVE = 20e9; // at least 20 SOL of real reserves
const CROWD = 12; // at least 12 distinct buyers seen
const DISCOUNT_CEIL = 0.30; // price no higher than 30% of peak
const DISCOUNT_FLOOR = 0; // no floor: the deepest washouts still bounce
const SLIP_BPS = 800;

const coins = new Map<string, Coin>();
const book = new Map<string, Position>();
const tried = new Set<string>();
let attempts = 0;
let roundTrips = 0;
let ticket = 0;
let cashLamports = 10_000_000_000;
let startSlot = -1;

function coinOf(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      px: 0,
      peakPx: 0,
      curveSol: 0,
      buyers: new Set(),
      creator: "",
      touchedSlot: slot,
      buyTicks: [],
      graduated: false,
      creatorOut: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function observe(c: Coin, slot: number, vQuote: unknown, vToken: unknown, rQuote: unknown) {
  const q = Number(vQuote);
  const t = Number(vToken);
  if (q > 0 && t > 0) {
    c.px = q / t;
    if (c.px > c.peakPx) c.peakPx = c.px;
  }
  const r = Number(rQuote);
  if (Number.isFinite(r)) c.curveSol = r;
  c.touchedSlot = slot;
}

// One rising buy tick after the washout: demand returning. Waiting for a
// second confirmation tick graded worse on the dev window — by then the
// bounce was already priced and the clip bought the local top.
function buyersReturning(c: Coin): boolean {
  const n = c.buyTicks.length;
  if (n < 2) return false;
  return c.buyTicks[n - 1] > c.buyTicks[n - 2];
}

function clipFor(curveSol: number): number {
  // Scale with curve depth, stay small, respect the 100 bps order cap.
  const scaled = Math.floor(curveSol * 0.0025);
  const clipped = Math.max(20_000_000, Math.min(80_000_000, scaled));
  return Math.min(clipped, Math.floor(curveSol * 0.009));
}

function decide(slot: number, account: Map<string, { tokens: bigint; cost: number }>) {
  const orders: Record<string, unknown>[] = [];

  // Exits first: free the room before looking for new entries.
  for (const pos of [...book.values()]) {
    const c = coins.get(pos.mint);
    const acct = account.get(pos.mint);
    if (!acct || acct.tokens === 0n) {
      if (slot - pos.openedSlot > 40) {
        book.delete(pos.mint);
        roundTrips++;
      }
      continue;
    }
    if (pos.closing || !c || c.px <= 0) continue;
    if (acct.cost > 0 && slot - pos.openedSlot < 80) {
      const avg = acct.cost / Number(acct.tokens);
      if (avg > 0) pos.entryPx = avg;
    }
    if (c.px > pos.bestPx) pos.bestPx = c.px;
    const move = c.px / pos.entryPx;
    const trailing =
      pos.bestPx / pos.entryPx >= TRAIL_ARM && c.px <= pos.bestPx * TRAIL_GIVEBACK;
    const stale = slot - pos.openedSlot >= HOLD_LIMIT;
    if (
      move >= PROFIT_LINE ||
      move <= LOSS_LINE ||
      trailing ||
      stale ||
      c.graduated ||
      c.creatorOut
    ) {
      orders.push({
        side: "sell",
        client_id: `x${++ticket}`,
        mint: pos.mint,
        token_amount: acct.tokens.toString(),
        max_slippage_bps: SLIP_BPS,
      });
      pos.closing = true;
    }
  }

  const elapsed = startSlot >= 0 ? slot - startSlot : 0;
  const late = elapsed > 30000;
  const shortOfTrips = roundTrips + book.size < 22;
  const cap = late && shortOfTrips ? ATTEMPT_CAP + 16 : ATTEMPT_CAP;
  const discountCeil = late && shortOfTrips ? 0.62 : DISCOUNT_CEIL;
  const curveFloor = late && shortOfTrips ? 3e9 : DEEP_CURVE;
  const crowdFloor = CROWD;

  if (book.size < ROOM && attempts < cap) {
    const hopefuls: { mint: string; c: Coin; discount: number }[] = [];
    for (const [mint, c] of coins) {
      if (c.graduated || c.creatorOut) continue;
      if (tried.has(mint) || book.has(mint)) continue;
      if (c.curveSol < curveFloor || c.buyers.size < crowdFloor) continue;
      if (c.peakPx <= 0 || c.px <= 0) continue;
      if (slot - c.touchedSlot > 30) continue;
      const discount = c.px / c.peakPx;
      if (discount > discountCeil || discount < DISCOUNT_FLOOR) continue;
      if (!buyersReturning(c)) continue;
      hopefuls.push({ mint, c, discount });
    }
    // Prefer the shallowest qualifying discount: still alive, already turning.
    hopefuls.sort((a, b) => b.discount - a.discount);
    let room = ROOM - book.size;
    for (const h of hopefuls) {
      if (room <= 0 || attempts >= cap || orders.length >= 12) break;
      const stake = clipFor(h.c.curveSol);
      if (stake < 14_000_000 || cashLamports < stake * 2) continue;
      orders.push({
        side: "buy",
        client_id: `e${++ticket}`,
        mint: h.mint,
        quote_lamports: String(stake),
        max_slippage_bps: SLIP_BPS,
      });
      book.set(h.mint, {
        mint: h.mint,
        openedSlot: slot,
        entryPx: h.c.px,
        bestPx: h.c.px,
        closing: false,
      });
      tried.add(h.mint);
      attempts++;
      room--;
    }
  }
  return orders;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line: string) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    cashLamports = Number(msg.capital?.lamports ?? cashLamports);
    return;
  }
  if (msg.type !== "batch") return;
  const slot: number = msg.slot ?? 0;
  if (startSlot < 0) startSlot = slot;

  for (const ev of msg.events ?? []) {
    const evSlot = ev.slot ?? slot;
    if (ev.event === "CreateEvent") {
      const c = coinOf(ev.mint, evSlot);
      c.creator = ev.creator ?? ev.user ?? "";
      observe(c, evSlot, ev.virtual_quote_reserves, ev.virtual_token_reserves, "0");
    } else if (ev.event === "TradeEvent") {
      const c = coinOf(ev.mint, evSlot);
      if (!c.creator) c.creator = ev.creator ?? "";
      observe(
        c,
        evSlot,
        ev.virtual_quote_reserves,
        ev.virtual_token_reserves,
        ev.real_quote_reserves,
      );
      if (ev.is_buy) {
        c.buyers.add(ev.user);
        c.buyTicks.push(c.px);
        if (c.buyTicks.length > 4) c.buyTicks.shift();
      } else if (c.creator && ev.user === c.creator) {
        c.creatorOut = true;
      }
    } else if (ev.event === "CompleteEvent") {
      coinOf(ev.mint, evSlot).graduated = true;
    }
  }
  for (const m of msg.marks ?? []) {
    observe(
      coinOf(m.mint, m.slot ?? slot),
      m.slot ?? slot,
      m.virtual_quote_reserves,
      m.virtual_token_reserves,
      m.real_quote_reserves,
    );
  }

  cashLamports = Number(msg.account?.cash_lamports ?? cashLamports);
  const account = new Map<string, { tokens: bigint; cost: number }>();
  for (const p of msg.account?.positions ?? []) {
    account.set(p.mint, { tokens: BigInt(p.token_amount), cost: Number(p.cost_lamports) });
  }

  const orders = decide(slot, account);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");

  if (coins.size > 30000) {
    for (const [mint, c] of coins) {
      if (!book.has(mint) && slot - c.touchedSlot > 6000) coins.delete(mint);
    }
  }
});
