import { getDb } from '../db/database.js';
import { config } from '../config.js';
import { nowIso } from '../utils/permissions.js';
import { melbourneToUtc, ZONE } from './scheduleService.js';

/**
 * Profit, worked out from what the bot already knows, so nothing gets typed
 * in per order:
 *
 *   sales    each paid order's total, shipping the buyer paid included
 *   stock    the unit cost x quantity (the order's own cost, else its product's)
 *   postage  the Label Pro label it took: standard or express, none for pickups
 *            (eBay orders always take one: postage is free to the buyer)
 *   fees     what eBay kept from an eBay order
 *   GST      1/11 of what the buyer paid, on sales paid from GST_FROM (1 Dec
 *            2026). A supplier-direct order only earns its cut, so only the
 *            cut carries GST. Profit is after GST from that day.
 *   expenses anything else typed on the dashboard (packaging, fees), by date
 *
 * The one thing to remember is a product's cost. It starts as the estimate
 * from the quote (set when the sale is queued) and becomes actual once the
 * real figure goes in on the dashboard; profit built on estimates says so.
 * Orders whose product has no cost at all are listed apart and left out of
 * the profit, never guessed, and the daily reminder asks for them.
 */

const DAY = 86400000;

export const PERIODS = {
  today: 'Today',
  week: 'This week',
  last_week: 'Last week',
  month: 'This month',
  last_month: 'Last month',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  all: 'All time',
};

/** "$1,234.50", or "-$12.00". */
export function money(cents) {
  const n = Math.abs(cents) / 100;
  const s = n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${cents < 0 ? '-' : ''}$${s}`;
}

/** Postage for one order: one order is one parcel is one label. */
export function labelCostFor(order) {
  // The supplier posts these, and the buyer's shipping goes to him in full.
  if (order.direct) return order.shipping_cents || 0;
  if (!order.shipping_cents && order.source !== 'ebay') return 0;
  const express = order.shipping_method === 'express'
    || (!order.shipping_method && order.shipping_cents >= config.expressShippingCents);
  return express ? config.labelCostExpressCents : config.labelCostStandardCents;
}

function melbourneToday(now) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(now)) parts[p.type] = p.value;
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), weekday: parts.weekday };
}

/** A calendar date as "YYYY-MM-DD", with day and month overflow rolled over. */
function ymd(y, m, d) {
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
}

const midnight = (date) => melbourneToUtc(date, '00:00').toISOString();

/** Start (inclusive) and end (exclusive) of a period, in Melbourne days. */
export function periodRange(key, now = new Date()) {
  const { y, m, d, weekday } = melbourneToday(now);
  const sinceMonday = (['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(weekday) + 7) % 7;
  const label = PERIODS[key] || PERIODS.week;
  switch (key) {
    case 'today':
      return { label, sinceIso: midnight(ymd(y, m, d)), untilIso: null };
    case 'last_week':
      return { label, sinceIso: midnight(ymd(y, m, d - sinceMonday - 7)), untilIso: midnight(ymd(y, m, d - sinceMonday)) };
    case 'month':
      return { label, sinceIso: midnight(ymd(y, m, 1)), untilIso: null };
    case 'last_month':
      return { label, sinceIso: midnight(ymd(y, m - 1, 1)), untilIso: midnight(ymd(y, m, 1)) };
    case '30d':
      return { label, sinceIso: new Date(now.getTime() - 30 * DAY).toISOString(), untilIso: null };
    case '90d':
      return { label, sinceIso: new Date(now.getTime() - 90 * DAY).toISOString(), untilIso: null };
    case 'all':
      return { label, sinceIso: null, untilIso: null };
    default:
      return { label: PERIODS.week, sinceIso: midnight(ymd(y, m, d - sinceMonday)), untilIso: null };
  }
}

/** Every sale paid in the window, tests left out, with its unit cost resolved. */
export function soldOrders({ sinceIso = null, untilIso = null, product = null, claimedSinceIso = null } = {}) {
  const ex = config.profitExcludeBuyerIds;
  const notTests = ex.length ? `AND o.buyer_id NOT IN (${ex.map(() => '?').join(', ')})` : '';
  return getDb().prepare(`
    SELECT o.*, COALESCE(o.unit_cost_cents, p.cost_cents) AS cost_each,
      CASE WHEN o.unit_cost_cents IS NOT NULL THEN COALESCE(o.unit_cost_actual, 0) ELSE p.cost_actual END AS cost_actual
    FROM orders o LEFT JOIN products p ON p.id = o.product_id
    WHERE o.status IN ('paid', 'shipped', 'archived') ${notTests}
      AND (? IS NULL OR COALESCE(o.paid_at, o.claimed_at) >= ?)
      AND (? IS NULL OR COALESCE(o.paid_at, o.claimed_at) < ?)
      AND (? IS NULL OR LOWER(o.product_name) = LOWER(?))
      AND (? IS NULL OR o.claimed_at >= ?)
    ORDER BY o.paid_at ASC
  `).all(...ex, sinceIso, sinceIso, untilIso, untilIso, product, product, claimedSinceIso, claimedSinceIso);
}

/**
 * Orders claimed before claimedBeforeIso that were posted in the window, tests
 * left out: the older orders' part of the profit split, counted when posted.
 */
export function shippedOlderOrders({ claimedBeforeIso, sinceIso = null, untilIso = null } = {}) {
  const ex = config.profitExcludeBuyerIds;
  const notTests = ex.length ? `AND o.buyer_id NOT IN (${ex.map(() => '?').join(', ')})` : '';
  return getDb().prepare(`
    SELECT o.*, COALESCE(o.unit_cost_cents, p.cost_cents) AS cost_each,
      CASE WHEN o.unit_cost_cents IS NOT NULL THEN COALESCE(o.unit_cost_actual, 0) ELSE p.cost_actual END AS cost_actual
    FROM orders o LEFT JOIN products p ON p.id = o.product_id
    WHERE o.status IN ('shipped', 'archived') ${notTests}
      AND o.claimed_at < ?
      AND o.shipped_at IS NOT NULL
      AND (? IS NULL OR o.shipped_at >= ?)
      AND (? IS NULL OR o.shipped_at < ?)
    ORDER BY o.shipped_at ASC
  `).all(...ex, claimedBeforeIso, sinceIso, sinceIso, untilIso, untilIso);
}

/** Adds a list of orders up into sales, costs and profit, overall and per product. */
export function summarise(orders) {
  const t = {
    orders: 0, units: 0, sales: 0, stock: 0, postage: 0, fees: 0, gst: 0, profit: 0, costedSales: 0, estimatedSales: 0,
    gstAll: 0, // GST on every sale, costed or not: what to put aside
  };
  const products = new Map();
  const missing = new Map();
  const gstFrom = config.gstFrom ? midnight(config.gstFrom) : null;

  for (const o of orders) {
    const postage = labelCostFor(o);
    const paidAt = o.paid_at || o.claimed_at;
    const owesGst = Boolean(gstFrom && paidAt && paidAt >= gstFrom);
    t.orders += 1;
    t.units += o.quantity;
    t.sales += o.total_cents;

    const p = products.get(o.product_name)
      || {
        product: o.product_name, productId: o.product_id, units: 0, sales: 0, profit: 0, costed: true, estimated: false,
        // the costed orders' parts, for the dashboard's profit per product
        stock: 0, postage: 0, fees: 0, gst: 0, costedUnits: 0, costedSales: 0,
      };
    p.units += o.quantity;
    p.sales += o.total_cents;
    products.set(o.product_name, p);

    if (o.cost_each == null) {
      const miss = missing.get(o.product_name) || { product: o.product_name, productId: o.product_id, units: 0, orders: 0 };
      miss.units += o.quantity;
      miss.orders += 1;
      missing.set(o.product_name, miss);
      p.costed = false;
      // a direct order's cut needs its cost, so only a normal sale's GST is known here
      if (owesGst && !o.direct) t.gstAll += Math.round(o.total_cents / 11);
      continue;
    }
    const stock = o.cost_each * o.quantity;
    const fees = o.fee_cents || 0;
    const before = o.total_cents - stock - postage - fees;
    const gst = !owesGst ? 0 : o.direct ? Math.max(0, Math.round(before / 11)) : Math.round(o.total_cents / 11);
    const profit = before - gst;
    t.stock += stock;
    t.postage += postage;
    t.fees += fees;
    t.gst += gst;
    t.gstAll += gst;
    t.profit += profit;
    t.costedSales += o.total_cents;
    p.profit += profit;
    p.stock += stock;
    p.postage += postage;
    p.fees += fees;
    p.gst += gst;
    p.costedUnits += o.quantity;
    p.costedSales += o.total_cents;
    if (!o.cost_actual) {
      t.estimatedSales += o.total_cents;
      p.estimated = true;
    }
  }

  return {
    ...t,
    margin: t.costedSales ? t.profit / t.costedSales : null,
    products: [...products.values()].map((p) => ({
      ...p,
      costEach: p.costedUnits ? Math.round(p.stock / p.costedUnits) : null,
      profitEach: p.costedUnits ? Math.round(p.profit / p.costedUnits) : null,
      margin: p.costedSales ? p.profit / p.costedSales : null,
      uncostedUnits: p.units - p.costedUnits,
    })).sort((a, b) => b.sales - a.sales),
    missing: [...missing.values()].sort((a, b) => b.units - a.units),
  };
}

export function profitFor(periodKey, { product = null, now = new Date() } = {}) {
  const range = periodRange(periodKey, now);
  const s = summarise(soldOrders({ ...range, product }));
  // Expenses aren't tied to a product, so a one-product view leaves them out.
  const expenses = product ? 0 : sumExpenses(range);
  return { ...range, ...s, expenses, net: s.profit - expenses };
}

// ---------------------------------------------------------------- expenses

/** spentOn is a Melbourne date, "YYYY-MM-DD"; it counts from that day's midnight. */
export function addExpense({ spentOn, amountCents, what }) {
  const result = getDb().prepare(`
    INSERT INTO expenses (spent_on, amount_cents, what, created_at) VALUES (?, ?, ?, ?)
  `).run(melbourneToUtc(spentOn, '00:00').toISOString(), amountCents, what, nowIso());
  return getDb().prepare('SELECT * FROM expenses WHERE id = ?').get(result.lastInsertRowid);
}

export function deleteExpense(id) {
  return getDb().prepare('DELETE FROM expenses WHERE id = ?').run(id).changes > 0;
}

export function listExpenses({ sinceIso = null, untilIso = null, limit = 100 } = {}) {
  return getDb().prepare(`
    SELECT * FROM expenses
    WHERE (? IS NULL OR spent_on >= ?) AND (? IS NULL OR spent_on < ?)
    ORDER BY spent_on DESC, id DESC LIMIT ?
  `).all(sinceIso, sinceIso, untilIso, untilIso, limit);
}

export function sumExpenses({ sinceIso = null, untilIso = null } = {}) {
  return getDb().prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) AS total FROM expenses
    WHERE (? IS NULL OR spent_on >= ?) AND (? IS NULL OR spent_on < ?)
  `).get(sinceIso, sinceIso, untilIso, untilIso).total;
}

/** Products sold recently whose cost is still the quote's estimate: the Monday report lists them. */
export function estimatedCosts({ days = 60, now = new Date() } = {}) {
  return summarise(soldOrders({ sinceIso: new Date(now.getTime() - days * DAY).toISOString() }))
    .products.filter((p) => p.costed && p.estimated);
}

/** Products sold recently with no cost yet: what the daily reminder asks for. */
export function missingCosts({ days = 14, now = new Date() } = {}) {
  return summarise(soldOrders({ sinceIso: new Date(now.getTime() - days * DAY).toISOString() })).missing;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (date) => `${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;

/**
 * Each person's part of the profit while PROFIT_SPLIT is set (Lachy, 16 Nov
 * 2026, for while he's in Jakarta: "20 me, 80 him. of profit"). Last week's
 * profit after expenses, then the running total. Only orders CLAIMED from
 * PROFIT_SPLIT_FROM count ("every claim sale after UPC"), so a sale run before
 * that day never counts, however late its buyers pay or are marked paid;
 * expenses count from that day. Empty when no split is set or last week ended
 * before it started. For the Monday brief.
 */
export function splitLines({ now = new Date() } = {}) {
  const shares = config.profitSplit;
  if (!shares.length) return [];
  const week = periodRange('last_week', now);
  const from = config.profitSplitFrom ? midnight(config.profitSplitFrom) : null;
  if (from && from >= week.untilIso) return [];
  const take = (sinceIso, untilIso) => {
    const s = summarise(soldOrders({ sinceIso, untilIso, claimedSinceIso: from }));
    const spentFrom = from && from > sinceIso ? from : sinceIso;
    return { ...s, net: s.profit - sumExpenses({ sinceIso: spentFrom, untilIso }) };
  };
  const cut = (list, cents) => list.map((x) => ({ name: x.name, cents: Math.round((cents * x.pct) / 100) }));
  const show = (list) => list.map((x) => `${x.name} ${money(x.cents)}`).join(' · ');
  const named = (list) => list.map((x) => `${x.name} ${x.pct}%`).join(', ');
  // Older orders (claimed before the start day) count when they're posted,
  // at PROFIT_SPLIT_OLDER; expenses stay with the new sales.
  const olderShares = from ? config.profitSplitOlder : [];
  const older = (sinceIso, untilIso) => summarise(shippedOlderOrders({ claimedBeforeIso: from, sinceIso, untilIso }));
  const partial = Boolean(from && from > week.sinceIso);
  const w = take(week.sinceIso, week.untilIso);
  const lines = [`**Split** (${named(shares)}${partial ? `, sales from ${dayLabel(config.profitSplitFrom)}` : ''}): ${show(cut(shares, w.net))}`];
  let counted = [w];
  if (olderShares.length) {
    const o = older(partial ? from : week.sinceIso, week.untilIso);
    if (o.orders) lines.push(`**Older orders posted** (${named(olderShares)}): ${show(cut(olderShares, o.profit))}`);
    counted.push(o);
  }
  if (from && from < week.sinceIso) {
    const all = take(from, week.untilIso);
    const allOld = olderShares.length ? older(from, week.untilIso) : null;
    const totals = cut(shares, all.net).map((x) => ({
      name: x.name,
      cents: x.cents + (allOld ? (cut(olderShares, allOld.profit).find((y) => y.name === x.name)?.cents || 0) : 0),
    }));
    lines.push(`Since ${dayLabel(config.profitSplitFrom)}${allOld ? ', all together' : ''}: ${show(totals)}`);
    counted = [all, ...(allOld ? [allOld] : [])];
  }
  if (counted.some((s) => s.estimatedSales || s.missing.length)) lines.push('_Not final: some costs are still estimates or missing._');
  return lines;
}

/** The lines both /profit and the Monday report show. */
export function profitLines(s, { top = 8 } = {}) {
  if (!s.orders) return ['No sales in this period.'];
  const lines = [
    `**Sales** ${money(s.sales)} · ${s.orders} order${s.orders === 1 ? '' : 's'}, ${s.units} unit${s.units === 1 ? '' : 's'}`,
    `**Stock cost** ${money(-s.stock)}`,
    `**Postage** ${money(-s.postage)}`,
    ...(s.fees ? [`**eBay fees** ${money(-s.fees)}`] : []),
    ...(s.gst ? [`**GST** ${money(-s.gst)} (1/11 of sales)`] : []),
    `**Profit${s.gst ? ' after GST' : ''}** ${money(s.profit)}${s.margin == null ? '' : ` (${(s.margin * 100).toFixed(1)}% margin)`}`,
  ];
  if (s.expenses) lines.push(`**Other expenses** ${money(-s.expenses)}`, `**Profit after expenses** ${money(s.net)}`);
  if (s.estimatedSales) {
    const share = Math.round((s.estimatedSales / s.costedSales) * 100);
    lines.push(`_${share}% of this uses estimated costs. Put the real ones in on the dashboard._`);
  }
  if (s.gstAll) lines.push(`🏦 **Put aside for GST:** ${money(s.gstAll)}`);
  const costed = s.products.filter((p) => p.costed);
  if (costed.length) {
    lines.push('', '**By product**');
    for (const p of costed.slice(0, top)) {
      lines.push(`• ${p.product}: ${p.units} sold · ${money(p.sales)} · profit ${money(p.profit)}${p.estimated ? ' (est.)' : ''}`);
    }
    if (costed.length > top) lines.push(`…and ${costed.length - top} more.`);
  }
  if (s.missing.length) {
    lines.push('', `⚠️ **Not counted yet, no cost set** (${money(s.sales - s.costedSales)} of sales):`);
    for (const m of s.missing.slice(0, top)) lines.push(`• ${m.product}: ${m.units} unit${m.units === 1 ? '' : 's'}`);
    if (s.missing.length > top) lines.push(`…and ${s.missing.length - top} more.`);
    lines.push('Add their costs on the dashboard.');
  }
  return lines;
}

// ---------------------------------------------------------------- GST on a sale's price

/**
 * What one unit at this price leaves after GST, and the price that keeps
 * `targetPct` once GST is out (cost x 1.1 for the margin x 1.1 for GST, in
 * whole dollars). Null when GST isn't being counted or the cost is unknown.
 */
export function gstPriceCheck(priceCents, costCents, { targetPct = 10 } = {}) {
  if (!config.gstFrom || !priceCents || costCents == null) return null;
  const exGst = (priceCents * 10) / 11;
  const profit = Math.round(exGst - costCents);
  const pct = (profit / exGst) * 100;
  const keep = Math.ceil((costCents * (1 + targetPct / 100) * 1.1) / 100) * 100;
  return { profit, pct, keep, thin: pct < targetPct };
}

/** One line for the reply when a sale is queued: " After GST it makes $8.40 each (9%)." */
export function gstPriceLine(priceCents, costCents, unit = 'box') {
  const c = gstPriceCheck(priceCents, costCents);
  if (!c) return '';
  return `After GST it makes ${money(c.profit)} a ${unit} (${Math.round(c.pct)}%).`
    + (c.thin ? ` ⚠️ Thin: ${money(c.keep)} a ${unit} keeps 10% after GST.` : '');
}
