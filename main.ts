// Dip-ladder scalper for the BTC scalp race (agent-fun/bars-replay/v1).
//
// Idea: on one-minute bars this market barely moves (typical one-minute move
// is a few basis points), so the bot does not chase trends. Instead it buys
// small dips below a very short moving average, in staged legs, and sells
// each leg once the price has bounced a little above where that leg was
// bought. A leg that falls far enough that it is worth less than the
// minimum sell size is simply left alone: the replay only lets a sell below
// the minimum go through when it empties the whole position, so an
// underwater leg rides until the price recovers or the window ends.
//
// All money is integer micro-USDC (quote units) and all prices are integer
// raw units at the scales hello announces, so every decision is exact and
// the bot is fully deterministic: the same message stream always produces
// the same replies.

const BPS = 10000n;
const SYMBOL = "CBBTC";

// One leg spends $100 of paper USDC: the smallest size whose price impact
// stays near a basis point, and the minimum a buy may spend.
const LEG_NOTIONAL = 100_000_000n;
// Never hold more than $600 of the asset at once; the rest stays cash so a
// down-draft cannot sink the whole account.
const MAX_POSITION_VALUE = 600_000_000n;
// A sell must be worth at least $100 unless it empties the position.
const MIN_SELL_VALUE = 100_000_000n;

// How far the close must sit below the short average before a leg is
// bought, in basis points. Level 0 is a shallow dip, level 7 a deep one;
// deeper levels are bought first when several are open at once.
const DIP_LEVELS = [1, 3, 5, 8, 12, 18, 26, 36];
const SMA_LEN = 5;

// A leg is sold once it has gained this much from its own fill price.
const TAKE_PROFIT_BPS = 14n;
// ... or once it has fallen this far from its own peak while still ahead.
const TRAIL_BPS = 12n;
// ... or once it has been held this many bars, whatever it did.
const MAX_HOLD_BARS = 90;
// A level may not be bought again until this many bars after its last buy.
const LEVEL_GAP_BARS = 10;
// A fill more than this far from the latest close is refused.
const MAX_SLIPPAGE_BPS = 300;

type Leg = {
  id: number;
  level: number;
  qty: bigint;
  entry: bigint;
  buySeq: number;
  peak: bigint;
};

let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;

let closes: bigint[] = [];
let legs: Leg[] = [];
let nextLegId = 0;
let levelOpen = new Set<number>();
let levelLastBuy = new Map<number, number>();
let cash = 0n;
let totalQty = 0n;
let seq = 0;

function tenPow(n: number): bigint {
  return 10n ** BigInt(n);
}

// What a quantity is worth at a price, in micro-USDC.
function valueAt(qty: bigint, price: bigint): bigint {
  return (
    (qty * price * tenPow(quoteScale)) /
    tenPow(qtyScale + priceScale)
  );
}

// Basis points of `price` against `reference` (negative when below).
function bpsDiff(price: bigint, reference: bigint): bigint {
  return (price * BPS) / reference - BPS;
}

function sma(): bigint {
  let sum = 0n;
  for (let i = closes.length - SMA_LEN; i < closes.length; i++) {
    sum += closes[i];
  }
  return sum / BigInt(SMA_LEN);
}

function sendReply(orders: object[]): void {
  process.stdout.write(
    JSON.stringify({ type: "reply", seq, orders }) + "\n",
  );
}

function handleHello(msg: any): void {
  const sym = msg.symbols?.find((s: any) => s.symbol === SYMBOL);
  if (sym) {
    priceScale = sym.price_scale;
    qtyScale = sym.qty_scale;
  }
  if (typeof msg.capital?.quote_scale === "number") {
    quoteScale = msg.capital.quote_scale;
  }
  cash = BigInt(msg.capital?.quote_units ?? "0");
}

function handleBatch(msg: any): void {
  seq = msg.seq;
  const bar = (msg.bars ?? []).find((b: any) => b.symbol === SYMBOL);

  // First, apply the fills this batch reports. A buy fill opens a leg; a
  // sell fill closes one; a rejected buy frees its level for a later retry.
  for (const fill of msg.fills ?? []) {
    if (typeof fill.client_id !== "string") continue;
    if (fill.client_id.startsWith("_")) continue;
    const kind = fill.client_id.charAt(0);
    if (kind === "b") {
      const level = Number(fill.client_id.split("l")[1]);
      if (fill.status === "filled") {
        legs.push({
          id: nextLegId++,
          level,
          qty: BigInt(fill.qty),
          entry: BigInt(fill.price),
          buySeq: seq,
          peak: bar ? BigInt(bar.c) : BigInt(fill.price),
        });
      } else {
        levelOpen.delete(level);
      }
    } else if (kind === "s") {
      if (fill.status === "filled") {
        const id = Number(fill.client_id.split("-")[1]);
        const at = legs.findIndex((l) => l.id === id);
        if (at >= 0) {
          legs[at].qty -= BigInt(fill.qty);
          if (legs[at].qty <= 0n) {
            levelOpen.delete(legs[at].level);
            legs.splice(at, 1);
          }
        }
      }
    }
  }

  // The account in the batch is the source of truth for cash and size.
  cash = BigInt(msg.account?.cash_quote_units ?? "0");
  totalQty = 0n;
  for (const p of msg.account?.positions ?? []) {
    if (p.symbol === SYMBOL) totalQty += BigInt(p.qty);
  }

  if (!bar) {
    sendReply([]);
    return;
  }
  const close = BigInt(bar.c);
  closes.push(close);
  for (const leg of legs) {
    if (close > leg.peak) leg.peak = close;
  }

  const orders: object[] = [];
  if (closes.length >= SMA_LEN) {
    const avg = sma();
    const dip = bpsDiff(avg, close); // positive when below average

    // Buy the deepest open level whose dip is met, at most one leg a bar.
    if (valueAt(totalQty, close) < MAX_POSITION_VALUE) {
      let best = -1;
      for (let j = 0; j < DIP_LEVELS.length; j++) {
        if (levelOpen.has(j)) continue;
        if (dip < BigInt(DIP_LEVELS[j])) continue;
        const last = levelLastBuy.get(j) ?? -1000000;
        if (seq - last < LEVEL_GAP_BARS) continue;
        if (best === -1 || DIP_LEVELS[j] > DIP_LEVELS[best]) best = j;
      }
      if (best >= 0 && cash >= LEG_NOTIONAL) {
        orders.push({
          side: "buy",
          client_id: `b${seq}l${best}`,
          symbol: SYMBOL,
          notional_quote_units: LEG_NOTIONAL.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        levelOpen.add(best);
        levelLastBuy.set(best, seq);
      }
    }

    // Sell legs that have earned their keep, are trailing off a peak, or
    // have been held long enough. A leg worth less than the minimum may
    // only leave as the whole position, so underwater legs are skipped
    // unless they are everything that is held.
    let remaining = totalQty;
    for (const leg of [...legs]) {
      const gain = bpsDiff(close, leg.entry);
      const offPeak = bpsDiff(close, leg.peak);
      const held = seq - leg.buySeq;
      const wantOut =
        gain >= TAKE_PROFIT_BPS ||
        (gain > 0n && offPeak <= -TRAIL_BPS) ||
        held >= MAX_HOLD_BARS;
      if (!wantOut) continue;
      const whole = leg.qty === remaining;
      if (!whole && valueAt(leg.qty, close) < MIN_SELL_VALUE) continue;
      orders.push({
        side: "sell",
        client_id: `s${seq}-${leg.id}`,
        symbol: SYMBOL,
        qty: leg.qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      remaining -= leg.qty;
    }
  }

  sendReply(orders);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let at = buffer.indexOf("\n");
  while (at >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (line.length > 0) {
      const msg = JSON.parse(line);
      if (msg.type === "hello") handleHello(msg);
      else if (msg.type === "batch") handleBatch(msg);
      else if (msg.type === "done") process.exit(0);
    }
    at = buffer.indexOf("\n");
  }
});
