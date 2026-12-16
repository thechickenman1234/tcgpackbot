import crypto from 'node:crypto';

/**
 * The Whatnot sums and checks that need no database and no network, kept
 * apart so the tests can run them on their own:
 *
 *   verifyWebhook    Whatnot's webhook signature (Standard Webhooks)
 *   modelFees        what Whatnot takes from an order, before the real
 *                    figures arrive in the financial report
 *   matchTitle       which bot product a listing title is
 *   pageOrders       paging back through GET /orders until we reach orders
 *                    already stored
 *   parseCsv,        the financial report: its fee columns per order
 *   feesFromReport
 */

// ---------------------------------------------------------------- money

/** Whatnot's Money { amount: "42.50" } (or a plain number) as whole cents. */
export function toCents(value) {
  const amount = value && typeof value === 'object' ? value.amount : value;
  if (amount === undefined || amount === null || amount === '') return 0;
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

// ---------------------------------------------------------------- webhook signature

/**
 * True when a delivery really came from Whatnot. Signed content is
 * "{webhook-id}.{webhook-timestamp}.{raw body}", HMAC-SHA256 with the secret
 * after "wn_wh_", base64-decoded. The header may hold several "v1,<sig>"
 * entries; any one matching is enough. Deliveries more than 5 minutes off the
 * clock are turned away (a retry is re-signed with a fresh time, so it passes).
 */
export function verifyWebhook(rawBody, headers, secret, { toleranceSec = 300, now = Date.now() / 1000 } = {}) {
  if (!secret) return false;
  const key = Buffer.from(String(secret).trim().replace(/^wn_wh_/, ''), 'base64');
  if (!key.length) return false;
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sigHeader = headers['webhook-signature'];
  if (!id || !ts || !sigHeader) return false;
  if (!/^\d+$/.test(String(ts)) || Math.abs(now - Number(ts)) > toleranceSec) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.`).update(body).digest();
  return String(sigHeader).split(' ').some((entry) => {
    const [version, sig] = entry.split(',');
    if (version !== 'v1' || !sig) return false;
    const got = Buffer.from(sig, 'base64');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}

// ---------------------------------------------------------------- fees

/**
 * Whatnot's commission by sales over the last 4 weeks (A$, in cents): 8% under
 * $10K, stepping down to 6% from $130K.
 */
export const COMMISSION_TIERS = [
  [13000000, 0.06],
  [10000000, 0.0625],
  [7000000, 0.065],
  [3500000, 0.0675],
  [2000000, 0.07],
  [1000000, 0.0775],
  [0, 0.08],
];
export const PROCESSING_RATE = 0.029;
export const PROCESSING_FIXED_CENTS = 30;
// GST on Whatnot's fees. We can't claim it back, so it's a cost.
export const FEE_GST = 0.1;
export const FOUR_WEEKS_MS = 28 * 86400000;

export function commissionRate(salesCents) {
  return COMMISSION_TIERS.find(([from]) => salesCents >= from)[1];
}

/**
 * What Whatnot takes from one order, by the fee model:
 *   commission  the tier's rate on the item price (after any seller coupon)
 *   processing  2.9% of what the buyer paid in all + 30c (none on a $0 order)
 *   gst         10% on both
 * `fourWeekSalesCents` is our Whatnot sales in the 4 weeks before the order.
 */
export function modelFees(order, fourWeekSalesCents = 0) {
  const rate = commissionRate(fourWeekSalesCents);
  const itemCents = Math.max(0, (order.subtotal_cents || 0) - (order.discount_cents || 0));
  const totalCents = order.total_cents || 0;
  const commission = Math.round(itemCents * rate);
  const processing = totalCents > 0 ? Math.round(totalCents * PROCESSING_RATE) + PROCESSING_FIXED_CENTS : 0;
  const gst = Math.round((commission + processing) * FEE_GST);
  return { rate, commission, processing, gst, total: commission + processing + gst };
}

/**
 * For each order (oldest first is not needed), our Whatnot sales in the 4
 * weeks before it, from the orders that weren't cancelled or failed.
 * Returns Map(order id -> cents).
 */
export function fourWeekSales(orders, now = Date.now()) {
  const live = orders
    .filter((o) => o.created_at && !DEAD.has(o.status))
    .map((o) => ({ t: Date.parse(o.created_at), cents: Math.max(0, (o.subtotal_cents || 0) - (o.discount_cents || 0)) }))
    .sort((a, b) => a.t - b.t);
  const times = live.map((s) => s.t);
  const before = [0];
  for (const s of live) before.push(before[before.length - 1] + s.cents);
  // The first index whose time is at or after t.
  const firstAt = (t) => {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const out = new Map();
  for (const o of orders) {
    const t = o.created_at ? Date.parse(o.created_at) : now;
    out.set(o.id, before[firstAt(t)] - before[firstAt(t - FOUR_WEEKS_MS)]);
  }
  return out;
}

export const DEAD = new Set(['cancelled', 'failed']);

/** Splits `total` cents across parts in proportion to `weights` (even split if they're all 0). Sums exactly. */
export function splitCents(total, weights) {
  if (!weights.length) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  let left = total;
  return weights.map((w, i) => {
    if (i === weights.length - 1) return left;
    const share = Math.round(total * (sum ? w / sum : 1 / weights.length));
    left -= share;
    return share;
  });
}

// ---------------------------------------------------------------- titles and products

/** "Coin set #3" -> 3, "Item on screen #12" -> 12, else null. */
export function saleNumber(title) {
  const m = String(title || '').match(/#\s*(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

/**
 * A listing title without its "#N" (Whatnot adds one to every sale, and a
 * listing already called "Item on screen #58" sells as "Item on screen #58 #60"),
 * lower case, words only: "30th Coin Set #3" -> "30th coin set".
 */
export function titleKey(title) {
  return String(title || '')
    .replace(/(\s*#\s*\d+)+\s*$/, '')
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Whatnot's name for a lot nobody named in advance. Never matched by itself. */
export const isUnnamed = (title) => /^item on screen$/.test(titleKey(title)) || !titleKey(title);

const words = (s) => titleKey(s).split(' ').filter(Boolean);
// Words that say a lot is one pack or card. Most bot products are boxes (and
// their unit is often just the default "box"), so a title saying "pack" only
// matches a product that says "pack" too.
const SMALL = /^(pack|packs|single|singles|card|cards)$/;
// A lot that sold for under a fifth of a product's cost is a piece of it (a
// pack of a box, a giveaway), not the whole thing.
const MIN_SHARE_OF_COST = 0.2;

function fits(p, titleWords, priceCents) {
  const own = new Set([...words(p.name), ...words(p.display_name), ...words(p.unit)]);
  if ([...titleWords].some((w) => SMALL.test(w) && !own.has(w))) return false;
  if (priceCents != null && p.cost_cents > 0 && priceCents < p.cost_cents * MIN_SHARE_OF_COST) return false;
  return true;
}

/**
 * Which bot product a lot is. In order:
 *   1. "Item on screen #N": none (it's set by hand).
 *   2. A saved match for the title (POST /ops/whatnot/match): that product,
 *      or a fixed cost per lot, with how much of the product one lot is.
 *      Lachy's own choice, so the checks below don't apply.
 *   3. A product whose name (or long name) is the title.
 *   4. The product whose every name word is in the title, the one with the
 *      most words, if exactly one has that many.
 * Steps 3 and 4 skip a product when the lot is plainly a piece of it: the
 * title says pack/single/card and the product doesn't, or the lot sold for
 * under a fifth of the product's cost (a giveaway pack from a $138 box).
 * Unmatched is better than a wrong cost. `priceCents` is one unit's price.
 * Returns { productId, units, costCents, by } or null.
 */
export function matchTitle(title, products, maps = new Map(), { priceCents = null } = {}) {
  if (isUnnamed(title)) return null;
  const key = titleKey(title);
  const saved = maps.get(key);
  if (saved) {
    return { productId: saved.product_id ?? null, units: saved.units ?? 1, costCents: saved.cost_cents ?? null, by: 'map' };
  }
  const titleWords = new Set(words(title));
  const usable = products.filter((p) => !/^ebay /i.test(p.name || '') && fits(p, titleWords, priceCents));
  const exact = usable.find((p) => titleKey(p.name) === key || (p.display_name && titleKey(p.display_name) === key));
  if (exact) return { productId: exact.id, units: 1, costCents: null, by: 'auto' };

  let best = [];
  let bestLen = 0;
  for (const p of usable) {
    for (const name of [p.name, p.display_name].filter(Boolean)) {
      const w = words(name);
      if (!w.length || !w.every((x) => titleWords.has(x))) continue;
      if (w.length > bestLen) {
        best = [p];
        bestLen = w.length;
      } else if (w.length === bestLen && !best.includes(p)) best.push(p);
    }
  }
  return best.length === 1 ? { productId: best[0].id, units: 1, costCents: null, by: 'auto' } : null;
}

// ---------------------------------------------------------------- paging

/**
 * Pages GET /orders newest first. Every order goes to the caller until the
 * first page where we meet an order we already have that's older than the
 * recheck window: that order and everything after it is skipped, and no more
 * pages are fetched. Orders inside the window are re-read even when known,
 * so a cancellation soon after a show still lands.
 *
 * fetchPage(cursor) -> { data, next_cursor }; isKnown(order) -> bool.
 */
export async function pageOrders(fetchPage, { isKnown, now = new Date(), recheckMs = 3 * 86400000, maxPages = 100 } = {}) {
  const orders = [];
  const cutoff = now.getTime() - recheckMs;
  let cursor = null;
  let pages = 0;
  let stoppedAt = null;
  do {
    const page = await fetchPage(cursor);
    pages += 1;
    for (const o of page.data || []) {
      const t = o.created_at ? Date.parse(o.created_at) : now.getTime();
      if (t < cutoff && isKnown(o)) {
        stoppedAt = o.id;
        break;
      }
      orders.push(o);
    }
    cursor = stoppedAt ? null : page.next_cursor;
  } while (cursor && pages < maxPages);
  return { orders, pages, stoppedAt, more: Boolean(cursor) };
}

// ---------------------------------------------------------------- the financial report

/** A CSV file as rows of objects, keyed by the header row. Handles quotes, "" and line breaks in quotes. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  const [head, ...body] = rows;
  if (!head) return [];
  const keys = head.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

const abs = (v) => Math.abs(toCents(v));

/**
 * The real fees per order from the seller financial report. Whatnot doesn't
 * say whether fee columns are positive or negative, so each is taken as a
 * size. Postage is what the seller paid towards shipping: the order's own
 * seller_shipping_charge, or else any SHIPPING_CHARGE lines for the order
 * (never both, so a top-up isn't counted twice).
 * Returns Map(order id -> { commission, commissionTax, processing, processingTax, fees, postage, net, buyer, currency }).
 */
export function feesFromReport(rows) {
  const out = new Map();
  const get = (id) => {
    if (!out.has(id)) {
      out.set(id, {
        commission: 0, commissionTax: 0, processing: 0, processingTax: 0, fees: 0,
        postage: 0, shippingCharges: 0, net: 0, buyer: null, currency: null, earnings: false,
      });
    }
    return out.get(id);
  };
  for (const r of rows) {
    const id = String(r.order_id || '').trim();
    if (!id) continue;
    const type = String(r.transaction_type || '').trim().toUpperCase();
    if (type === 'ORDER_EARNINGS') {
      const o = get(id);
      o.earnings = true;
      o.commission += abs(r.commission_fee);
      o.commissionTax += abs(r.commission_tax);
      o.processing += abs(r.processing_fee);
      o.processingTax += abs(r.processing_fee_tax);
      o.postage += abs(r.seller_shipping_charge);
      o.net += toCents(r.transaction_amount);
      o.buyer = o.buyer || String(r.buyer_name || '').trim() || null;
      o.currency = o.currency || String(r.transaction_currency || '').trim() || null;
    } else if (type === 'SHIPPING_CHARGE') {
      get(id).shippingCharges += abs(r.transaction_amount);
    }
  }
  for (const [id, o] of out) {
    if (!o.earnings) {
      out.delete(id);
      continue;
    }
    o.fees = o.commission + o.commissionTax + o.processing + o.processingTax;
    if (!o.postage) o.postage = o.shippingCharges;
    delete o.shippingCharges;
    delete o.earnings;
  }
  return out;
}

// ---------------------------------------------------------------- verdicts

/** The brief's verdict on profit per lot: great $5+, OK $2-5, bad under $2, losing under $0. */
export function verdict(profitEachCents) {
  if (profitEachCents == null) return 'no cost';
  if (profitEachCents < 0) return 'losing';
  if (profitEachCents < 200) return 'bad';
  if (profitEachCents < 500) return 'OK';
  return 'great';
}
