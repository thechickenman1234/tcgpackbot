import { config } from '../config.js';
import { getDb } from '../db/database.js';
import { getMeta, setMeta } from './metaService.js';

/**
 * Shipping on supplier-direct orders: what the supplier charges to post one
 * parcel from China, by how many booster boxes are in it, in dollars.
 *
 * His table gives a price at a few box counts (his ballpark on 3 Nov 2026,
 * in yuan: 1 box 250, 5 boxes 300, 10 boxes 420, 20 boxes 530). A count
 * between two points is charged in proportion between them, so 2 boxes is a
 * quarter of the way from 250 to 300. A parcel holds at most parcelMax
 * boxes, so a bigger order is that many full parcels plus one for the rest.
 * The dollar figure is rounded up to the next whole dollar.
 *
 * Kept in bot_meta, not the code, so it changes without a deploy
 * (/supplier shipping, or POST /ops/supplier/shipping) when his real
 * formula arrives.
 */

const KEY = 'supplier_shipping';

export const DEFAULT_RULE = {
  currency: 'CNY',
  points: [[1, 250], [5, 300], [10, 420], [20, 530]],
  parcelMax: 20,
  // Yuan per dollar. Null uses CNY_PER_AUD, the rate the wholesale quotes use.
  perAud: null,
};

export function shippingRule() {
  try {
    const saved = JSON.parse(getMeta(KEY) || 'null');
    if (saved && Array.isArray(saved.points) && saved.points.length) return { ...DEFAULT_RULE, ...saved };
  } catch {
    // A broken value falls back to the table above rather than charging nothing.
  }
  return { ...DEFAULT_RULE, points: DEFAULT_RULE.points.map((p) => [...p]) };
}

/**
 * Checks and saves a new table. points is [[boxes, price], ...] or text like
 * "1=250, 5=300, 10=420, 20=530". Throws with a plain message when it can't
 * be read, so the caller can show it as it is.
 */
export function saveShippingRule({ points, currency, perAud, parcelMax } = {}) {
  const current = shippingRule();
  const list = typeof points === 'string' ? parsePoints(points) : (points ?? current.points);
  const clean = (Array.isArray(list) ? list : [])
    .map(([n, p]) => [Number(n), Number(p)])
    .filter(([n, p]) => n > 0 && p >= 0)
    .sort((a, b) => a[0] - b[0]);
  if (!clean.length) throw new Error('Give at least one price, like 1=250, 5=300, 10=420, 20=530.');
  if (new Set(clean.map(([n]) => n)).size !== clean.length) throw new Error('Each box count can only have one price.');

  const cur = String(currency ?? current.currency).trim().toUpperCase();
  if (!['CNY', 'AUD'].includes(cur)) throw new Error('Currency is CNY (yuan) or AUD (dollars).');
  const rate = perAud === undefined ? current.perAud : (perAud === null || perAud === '' ? null : Number(perAud));
  if (rate !== null && !(rate > 0)) throw new Error('Yuan per dollar must be a number, like 4.7.');
  const max = parcelMax === undefined ? current.parcelMax : Number(parcelMax);
  if (!(max >= 1)) throw new Error('Most boxes in one parcel must be 1 or more.');

  const rule = { currency: cur, points: clean, parcelMax: max, perAud: rate };
  setMeta(KEY, JSON.stringify(rule));
  return rule;
}

/** "1=250, 5=300" or "1 box 250, 5box 300" into [[1, 250], [5, 300]]. */
export function parsePoints(text) {
  return String(text || '')
    .split(/[,;\n，；]+/)
    .map((part) => part.match(/(\d+(?:\.\d+)?)\D+?(\d+(?:\.\d+)?)/))
    .filter(Boolean)
    .map((m) => [Number(m[1]), Number(m[2])]);
}

/** The supplier's price for one parcel of this many boxes, in his currency. */
export function parcelPrice(boxes, points) {
  const pts = [...points].sort((a, b) => a[0] - b[0]);
  if (boxes <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i += 1) {
    const [n1, p1] = pts[i - 1];
    const [n2, p2] = pts[i];
    if (boxes <= n2) return p1 + ((p2 - p1) * (boxes - n1)) / (n2 - n1);
  }
  // Past the last point (a parcel bigger than his table): the last step's rate.
  if (pts.length === 1) return pts[0][1];
  const [n1, p1] = pts[pts.length - 2];
  const [n2, p2] = pts[pts.length - 1];
  return p2 + ((p2 - p1) / (n2 - n1)) * (boxes - n2);
}

/** The supplier's price for an order of this many boxes: full parcels, then the rest. */
export function supplierPrice(boxes, rule = shippingRule()) {
  if (!(boxes > 0)) return 0;
  const max = rule.parcelMax;
  const full = Math.floor(boxes / max);
  const rest = boxes - full * max;
  return full * parcelPrice(max, rule.points) + (rest > 1e-9 ? parcelPrice(rest, rule.points) : 0);
}

export function perAudOf(rule = shippingRule()) {
  if (rule.currency === 'AUD') return 1;
  return rule.perAud > 0 ? rule.perAud : config.cnyPerAud;
}

/** What a buyer pays for this many boxes, in cents, rounded up to a whole dollar. */
export function shippingCentsForBoxes(boxes, rule = shippingRule()) {
  const price = supplierPrice(boxes, rule);
  if (!price) return 0;
  return Math.ceil(price / perAudOf(rule) - 1e-9) * 100;
}

/** How many booster boxes of shipping one unit of a product counts as. */
export function unitsOf(product) {
  const u = Number(product?.ship_units);
  return u > 0 ? u : 1;
}

/** Shipping on an order of this many of a product. */
export function directShippingCents(product, quantity, rule = shippingRule()) {
  return shippingCentsForBoxes(quantity * unitsOf(product), rule);
}

/**
 * "1 box $54 · 2 $56 · 3 $59 · 5 $64 · 10 $90 · 20 $113 (AUD)", for sale posts
 * and replies. Always whole dollars, since the shipping is rounded up to one.
 */
export function shippingLadder(product = null, counts = [1, 2, 3, 5, 10, 20], rule = shippingRule()) {
  const unit = product?.unit?.trim() || 'box';
  const steps = counts.map((n, i) => `${i === 0 ? `${n} ${unit}` : n} **$${directShippingCents(product, n, rule) / 100}**`);
  return `${steps.join(' · ')} (AUD)`;
}

// ---------------------------------------------------------------- one parcel a night
//
// Everything a buyer claims from the supplier in one sale night goes in one
// parcel (Lachy, 3 Nov 2026). Each claim is still its own order, ticket and
// payment, so the parcel's shipping is split across them: the first order
// pays for its boxes and each one after pays only what its boxes add. A
// parcel's orders always add up to the table's price for all its boxes.

/**
 * The sale night a claim belongs to: the latest sale with this product on it
 * that has started, so a late claim the next day still counts as that
 * night. Null when the product isn't on a scheduled sale; the order then
 * ships on its own.
 */
export function saleIdForClaim(productId, atIso = new Date().toISOString()) {
  const sales = getDb().prepare(`
    SELECT id, product_ids FROM scheduled_sales
    WHERE status IN ('open', 'closed') AND start_at <= ?
    ORDER BY start_at DESC, id DESC
  `).all(atIso);
  for (const sale of sales) {
    try {
      if (JSON.parse(sale.product_ids).map(Number).includes(Number(productId))) return sale.id;
    } catch {
      // A sale whose products can't be read isn't this one.
    }
  }
  return null;
}

/**
 * A buyer's orders for one night that haven't gone out yet, oldest first:
 * the parcel. With no night an order is a parcel on its own, so this is empty.
 */
export function parcelOrders(buyerId, saleId, { excludeId = null } = {}) {
  if (saleId == null) return [];
  return getDb().prepare(`
    SELECT o.*, p.ship_units FROM orders o LEFT JOIN products p ON p.id = o.product_id
    WHERE o.direct = 1 AND o.buyer_id = ? AND o.sale_id = ? AND o.status IN ('pending', 'paid')
      AND o.id != COALESCE(?, -1)
    ORDER BY o.id
  `).all(buyerId, saleId, excludeId);
}

const boxesIn = (orders) => orders.reduce((n, o) => n + o.quantity * unitsOf(o), 0);

/** Shipping on one order in a parcel: the parcel's price, less what its other orders carry. */
export function parcelShippingCents(product, quantity, others = [], rule = shippingRule()) {
  const boxes = quantity * unitsOf(product) + boxesIn(others);
  const carried = others.reduce((n, o) => n + (o.shipping_cents || 0), 0);
  return Math.max(0, shippingCentsForBoxes(boxes, rule) - carried);
}

/** What a parcel's orders should carry between them: the price for all its boxes. */
export function parcelTarget(orders, rule = shippingRule()) {
  return shippingCentsForBoxes(boxesIn(orders), rule);
}

/** The table in words, as the supplier gave it. */
export function describeRule(rule = shippingRule()) {
  const sign = rule.currency === 'AUD' ? '$' : '¥';
  const pts = rule.points.map(([n, p]) => `${n} box${n === 1 ? '' : 'es'} ${sign}${p}`).join(', ');
  const rate = rule.currency === 'AUD' ? '' : `, at ¥${perAudOf(rule)} to the dollar`;
  return `${pts}${rate}, up to ${rule.parcelMax} boxes a parcel`;
}
