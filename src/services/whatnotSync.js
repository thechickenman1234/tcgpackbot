import { getDb } from '../db/database.js';
import { getMeta, setMeta } from './metaService.js';
import { fetchFile, wn, WhatnotError } from './whatnotService.js';
import {
  DEAD, feesFromReport, fourWeekSales, matchTitle, modelFees, pageOrders, parseCsv, saleNumber, splitCents, titleKey, toCents,
} from './whatnotCore.js';

/**
 * Whatnot's orders and shows, copied into the bot's own tables so profit can
 * be worked out with our costs (Whatnot only knows earnings before stock):
 *
 *   orders    GET /orders has no date filter, so it's read newest first
 *             until we reach orders we already have (re-reading the last 2
 *             days each time, and 21 days every 6 hours, so cancellations
 *             land). Each new order's line items are its lots.
 *   shows     ended and live shows, then each show's stats from
 *             /analytics/shows (peak and distinct viewers, who started it).
 *   fees      the real ones from Whatnot's financial report once it has them
 *             (up to a day late), the fee model until then.
 *   profit    every lot gets its product (by title, a saved match, or by
 *             hand), its cost, its fees and its profit, worked out again on
 *             each run so a new cost or match lands everywhere.
 *
 * Buyers are kept by Whatnot username only: never a name or an address.
 */

const HOUR = 3600000;
const DAY = 86400000;
const REPORT_KEY = 'whatnot_report';
const RECENT_DAYS = 21;
const REPORT_EVERY = 3 * HOUR;
const REPORT_CHUNK = 31 * DAY;
const ITEMS_PER_RUN = 300;
const ANALYTICS_PER_RUN = 20;

const iso = (t) => (t == null ? null : new Date(t).toISOString());
const floorHour = (t) => Math.floor(t / HOUR) * HOUR;

function loadJson(key) {
  try {
    return JSON.parse(getMeta(key) || '{}');
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- orders and lots

export const getWhatnotOrder = (id) => getDb().prepare('SELECT * FROM whatnot_orders WHERE id = ?').get(String(id));

/** An Order from the API or a webhook, saved. Keeps a buyer or show already known if this copy lacks one. */
export function upsertOrder(o, now = new Date()) {
  if (!o?.id) return null;
  const db = getDb();
  const a = o.amounts || {};
  const discount = a.applied_discount ? toCents(a.applied_discount.amount) : 0;
  const buyer = o.buyer?.username || null;
  db.prepare(`
    INSERT INTO whatnot_orders (id, show_id, status, transaction_type, buyer, subtotal_cents, shipping_cents, tax_cents,
      discount_cents, total_cents, currency, url, created_at, updated_at, cancelled_at, synced_at)
    VALUES (@id, @show_id, @status, @type, @buyer, @subtotal, @shipping, @tax, @discount, @total, @currency, @url,
      @created_at, @updated_at, @cancelled_at, @now)
    ON CONFLICT(id) DO UPDATE SET
      show_id = COALESCE(excluded.show_id, show_id),
      status = COALESCE(excluded.status, status),
      transaction_type = COALESCE(excluded.transaction_type, transaction_type),
      buyer = COALESCE(excluded.buyer, buyer),
      subtotal_cents = excluded.subtotal_cents, shipping_cents = excluded.shipping_cents, tax_cents = excluded.tax_cents,
      discount_cents = excluded.discount_cents, total_cents = excluded.total_cents,
      currency = COALESCE(excluded.currency, currency), url = COALESCE(excluded.url, url),
      created_at = COALESCE(created_at, excluded.created_at),
      updated_at = COALESCE(excluded.updated_at, updated_at),
      cancelled_at = COALESCE(excluded.cancelled_at, cancelled_at),
      synced_at = excluded.synced_at
  `).run({
    id: String(o.id),
    show_id: o.show_id || null,
    status: o.status || null,
    type: o.transaction_type || null,
    buyer,
    subtotal: toCents(a.subtotal),
    shipping: toCents(a.shipping),
    tax: toCents(a.tax),
    discount,
    total: toCents(a.total),
    currency: a.total?.currency || a.subtotal?.currency || null,
    url: o.url || null,
    created_at: o.created_at || null,
    updated_at: o.updated_at || null,
    cancelled_at: o.cancelled_at || null,
    now: now.toISOString(),
  });
  const saved = getWhatnotOrder(o.id);
  db.prepare('UPDATE whatnot_lots SET buyer = ?, show_id = ? WHERE order_id = ?').run(saved.buyer, saved.show_id, saved.id);
  return saved;
}

/** An order's line items, saved as its lots. An order Whatnot gives no items for still gets one lot, so totals add up. */
export function saveLots(order, items, now = new Date()) {
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO whatnot_lots (id, order_id, show_id, title, title_key, sale_number, sku, buyer, quantity, price_cents, created_at, synced_at)
    VALUES (@id, @order_id, @show_id, @title, @key, @sale, @sku, @buyer, @qty, @price, @created_at, @now)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title, title_key = excluded.title_key, sale_number = excluded.sale_number, sku = excluded.sku,
      quantity = excluded.quantity, price_cents = excluded.price_cents, show_id = excluded.show_id,
      buyer = excluded.buyer, synced_at = excluded.synced_at
  `);
  const rows = items.length
    ? items.map((it) => {
      const qty = Number(it.quantity) || 1;
      const title = String(it.purchased_item?.title || 'Item on screen').slice(0, 300);
      return { id: String(it.id), title, sku: it.purchased_item?.sku || null, qty, price: toCents(it.unit_price) * qty };
    })
    : [{ id: `${order.id}-0`, title: 'Item on screen', sku: null, qty: 1, price: Math.max(0, order.subtotal_cents - order.discount_cents) }];
  db.transaction(() => {
    for (const r of rows) {
      insert.run({
        ...r,
        order_id: order.id,
        show_id: order.show_id,
        key: titleKey(r.title),
        sale: saleNumber(r.title),
        buyer: order.buyer,
        created_at: order.created_at,
        now: now.toISOString(),
      });
    }
    db.prepare('UPDATE whatnot_orders SET items_at = ? WHERE id = ?').run(now.toISOString(), order.id);
  })();
  return rows.length;
}

async function readItems(orderId) {
  const items = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = await wn('GET', `/orders/${encodeURIComponent(orderId)}/items`, { query: { limit: 50, cursor } });
    items.push(...(page?.data || []));
    cursor = page?.next_cursor || null;
    pages += 1;
  } while (cursor && pages < 20);
  return items;
}

/**
 * New and changed orders in, then line items for any order that has none
 * yet. `recheckMs` is how far back known orders are read again.
 */
export async function syncOrders({ now = new Date(), recheckMs = 2 * DAY, maxPages = 100 } = {}) {
  const db = getDb();
  const known = db.prepare('SELECT 1 FROM whatnot_orders WHERE id = ? AND items_at IS NOT NULL');
  const paged = await pageOrders(
    (cursor) => wn('GET', '/orders', { query: { limit: 50, reverse: true, cursor } }),
    { isKnown: (o) => Boolean(known.get(String(o.id))), now, recheckMs, maxPages },
  );
  let added = 0;
  for (const o of paged.orders) {
    const before = getWhatnotOrder(o.id);
    upsertOrder(o, now);
    if (!before) added += 1;
  }
  const waiting = db.prepare(`
    SELECT * FROM whatnot_orders WHERE items_at IS NULL ORDER BY created_at DESC LIMIT ?
  `).all(ITEMS_PER_RUN);
  let lots = 0;
  for (const order of waiting) {
    try {
      lots += saveLots(order, await readItems(order.id), now);
    } catch (err) {
      // An order Whatnot no longer has: give it its one stand-in lot rather than asking forever.
      if (err instanceof WhatnotError && err.status === 404) lots += saveLots(order, [], now);
      else throw err;
    }
  }
  const itemsLeft = db.prepare('SELECT COUNT(*) AS n FROM whatnot_orders WHERE items_at IS NULL').get().n;
  return { read: paged.orders.length, added, pages: paged.pages, stoppedAt: paged.stoppedAt, lots, itemsLeft };
}

// ---------------------------------------------------------------- shows

export const getWhatnotShow = (id) => getDb().prepare('SELECT * FROM whatnot_shows WHERE id = ?').get(String(id));

/** A Show from the API or a webhook, saved. */
export function upsertShow(s, now = new Date()) {
  if (!s?.id) return null;
  getDb().prepare(`
    INSERT INTO whatnot_shows (id, title, status, url, scheduled_start, ended_at, synced_at)
    VALUES (@id, @title, @status, @url, @scheduled, @ended, @now)
    ON CONFLICT(id) DO UPDATE SET
      title = COALESCE(excluded.title, title), status = COALESCE(excluded.status, status), url = COALESCE(excluded.url, url),
      scheduled_start = COALESCE(excluded.scheduled_start, scheduled_start),
      ended_at = COALESCE(excluded.ended_at, ended_at), synced_at = excluded.synced_at
  `).run({
    id: String(s.id),
    title: s.title || null,
    status: s.status || null,
    url: s.url || null,
    scheduled: s.scheduled_start_at || null,
    ended: s.ended_at || null,
    now: now.toISOString(),
  });
  return getWhatnotShow(s.id);
}

/** A show went live, ended or was cancelled (webhook): note when, before the API has it. */
export function noteShowEvent(type, showId, at, now = new Date()) {
  if (!showId) return;
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO whatnot_shows (id, synced_at) VALUES (?, ?)").run(String(showId), now.toISOString());
  if (type === 'shows.started') {
    db.prepare("UPDATE whatnot_shows SET status = 'live', started_at = COALESCE(started_at, ?), ended_at = NULL WHERE id = ?").run(at, String(showId));
  } else if (type === 'shows.ended') {
    db.prepare("UPDATE whatnot_shows SET status = 'ended', ended_at = COALESCE(ended_at, ?) WHERE id = ?").run(at, String(showId));
  } else if (type === 'shows.cancelled') {
    db.prepare("UPDATE whatnot_shows SET status = 'cancelled' WHERE id = ?").run(String(showId));
  }
}

const FINAL = new Set(['GENERATED', 'WILL_NOT_BE_CALCULATED']);

function saveAnalytics(id, a, now) {
  getDb().prepare(`
    UPDATE whatnot_shows SET
      title = COALESCE(title, @title), started_at = COALESCE(@start, started_at), started_by = @by,
      stream_minutes = @minutes, peak_viewers = @peak, distinct_viewers = @distinct, total_views = @views,
      wn_sales_cents = @sales, wn_earnings_cents = @earnings, analytics_status = @status, analytics = @json, analytics_at = @now
    WHERE id = @id
  `).run({
    id: String(id),
    title: a.title || null,
    start: a.start_time || null,
    by: a.started_by_username || null,
    minutes: a.stream_minutes ?? null,
    peak: a.max_concurrent_viewers ?? null,
    distinct: a.distinct_viewers_count ?? null,
    views: a.total_views ?? null,
    sales: a.sales ? toCents(a.sales) : null,
    earnings: a.estimated_earnings ? toCents(a.estimated_earnings) : null,
    status: a.calculation_status || null,
    json: JSON.stringify(a),
    now: now.toISOString(),
  });
}

/**
 * Ended shows (newest first, until a page holds nothing new), the live show
 * if there is one, any show an order points at that we haven't seen, then
 * stats for every show whose numbers aren't final yet.
 */
export async function syncShows({ now = new Date() } = {}) {
  const db = getDb();
  let found = 0;
  let cursor = null;
  let pages = 0;
  do {
    const page = await wn('GET', '/shows', { query: { status: 'ended', limit: 50, cursor } });
    let fresh = 0;
    for (const s of page?.data || []) {
      const had = getWhatnotShow(s.id);
      if (!had || had.status !== 'ended' || !had.title) fresh += 1;
      upsertShow(s, now);
    }
    found += fresh;
    cursor = fresh ? page?.next_cursor : null;
    pages += 1;
  } while (cursor && pages < 20);

  const live = await wn('GET', '/shows', { query: { status: 'live', limit: 10 } });
  for (const s of live?.data || []) upsertShow(s, now);

  const missing = db.prepare(`
    SELECT DISTINCT o.show_id AS id FROM whatnot_orders o
    LEFT JOIN whatnot_shows s ON s.id = o.show_id
    WHERE o.show_id IS NOT NULL AND (s.id IS NULL OR s.title IS NULL) LIMIT 10
  `).all();
  for (const { id } of missing) {
    try {
      upsertShow(await wn('GET', `/shows/${encodeURIComponent(id)}`), now);
    } catch (err) {
      if (!(err instanceof WhatnotError && err.status === 404)) throw err;
      // Gone from Whatnot: named "Show" so it isn't asked for again every run.
      db.prepare('INSERT OR IGNORE INTO whatnot_shows (id, synced_at) VALUES (?, ?)').run(id, now.toISOString());
      db.prepare("UPDATE whatnot_shows SET title = COALESCE(title, 'Show') WHERE id = ?").run(id);
    }
  }

  // Stats: shows not final yet, asked again at most every 15 minutes.
  const due = db.prepare(`
    SELECT id FROM whatnot_shows
    WHERE COALESCE(status, '') <> 'cancelled' AND COALESCE(status, '') <> 'scheduled'
      AND (analytics_status IS NULL OR analytics_status NOT IN ('GENERATED', 'WILL_NOT_BE_CALCULATED'))
      AND (analytics_at IS NULL OR analytics_at < ?)
    ORDER BY COALESCE(started_at, scheduled_start, synced_at) DESC LIMIT ?
  `).all(iso(now.getTime() - 15 * 60000), ANALYTICS_PER_RUN);
  let stats = 0;
  for (const { id } of due) {
    try {
      saveAnalytics(id, await wn('GET', `/analytics/shows/${encodeURIComponent(id)}`), now);
      stats += 1;
    } catch (err) {
      if (!(err instanceof WhatnotError && err.status === 404)) throw err;
      db.prepare("UPDATE whatnot_shows SET analytics_status = 'WILL_NOT_BE_CALCULATED', analytics_at = ? WHERE id = ?").run(now.toISOString(), id);
    }
  }
  return { found, stats, final: db.prepare(`SELECT COUNT(*) AS n FROM whatnot_shows WHERE analytics_status IN (${[...FINAL].map(() => '?').join(',')})`).get(...FINAL).n };
}

// ---------------------------------------------------------------- real fees from the financial report

/** The report's fees, put on each order's lots (split by price). Returns how many orders got real fees. */
export function applyReport(rows) {
  const db = getDb();
  const byOrder = feesFromReport(rows);
  const lotsOf = db.prepare('SELECT id, price_cents FROM whatnot_lots WHERE order_id = ? ORDER BY id');
  const setLot = db.prepare('UPDATE whatnot_lots SET fee_cents = ?, postage_cents = ?, fees_real = 1, fee_detail = ? WHERE id = ?');
  const setBuyer = db.prepare('UPDATE whatnot_orders SET buyer = COALESCE(buyer, ?) WHERE id = ?');
  const setLotBuyer = db.prepare('UPDATE whatnot_lots SET buyer = COALESCE(buyer, ?) WHERE order_id = ?');
  let applied = 0;
  db.transaction(() => {
    for (const [orderId, f] of byOrder) {
      const lots = lotsOf.all(orderId);
      if (!lots.length) continue;
      const weights = lots.map((l) => l.price_cents);
      const fees = splitCents(f.fees, weights);
      const postage = splitCents(f.postage, weights);
      const detail = JSON.stringify({
        source: 'report', commission: f.commission, commissionTax: f.commissionTax, processing: f.processing,
        processingTax: f.processingTax, postage: f.postage, net: f.net, currency: f.currency, lots: lots.length,
      });
      lots.forEach((l, i) => setLot.run(fees[i], postage[i], detail, l.id));
      if (f.buyer) {
        setBuyer.run(f.buyer, orderId);
        setLotBuyer.run(f.buyer, orderId);
      }
      applied += 1;
    }
  })();
  return applied;
}

function reportRange(state, now) {
  const db = getDb();
  const end = floorHour(now.getTime());
  if (!state.backfilled) {
    const oldest = db.prepare('SELECT MIN(created_at) AS t FROM whatnot_orders').get().t;
    if (!oldest) return null;
    const start = floorHour(Math.max(Date.parse(oldest), Date.parse(state.backfillFrom || oldest)));
    return start < end ? { start, end: Math.min(end, start + REPORT_CHUNK), backfill: true } : null;
  }
  if (state.lastRequestedAt && now.getTime() - Date.parse(state.lastRequestedAt) < REPORT_EVERY) return null;
  const oldest = db.prepare(`
    SELECT MIN(o.created_at) AS t FROM whatnot_lots l JOIN whatnot_orders o ON o.id = l.order_id
    WHERE l.fees_real = 0 AND o.status NOT IN ('cancelled', 'failed') AND o.created_at >= ? AND o.created_at <= ?
  `).get(iso(now.getTime() - RECENT_DAYS * DAY), iso(now.getTime() - HOUR)).t;
  if (!oldest) return null;
  const start = floorHour(Date.parse(oldest));
  return start < end ? { start, end, backfill: false } : null;
}

/**
 * One step of the report cycle each run: ask for a report, or check on the
 * one asked for and apply it when it's ready. The first time, it walks every
 * order since the first show a month at a time; after that, every 3 hours,
 * it covers orders from the last 3 weeks still on the fee model.
 */
export async function syncReport({ now = new Date() } = {}) {
  const state = loadJson(REPORT_KEY);
  const save = (next) => setMeta(REPORT_KEY, JSON.stringify(next));
  if (state.pending) {
    const r = await wn('GET', `/reports/${encodeURIComponent(state.pending.id)}`);
    if (r?.status === 'completed' && r.report_url) {
      const rows = parseCsv(await fetchFile(r.report_url));
      const applied = applyReport(rows);
      const done = state.pending.backfill && state.pending.end >= floorHour(now.getTime());
      save({
        ...state,
        pending: null,
        backfilled: state.backfilled || done,
        backfillFrom: state.pending.backfill ? iso(state.pending.end) : state.backfillFrom,
        lastApplied: { at: now.toISOString(), rows: rows.length, orders: applied, start: iso(state.pending.start), end: iso(state.pending.end) },
        lastError: null,
      });
      return { applied, rows: rows.length };
    }
    const age = now.getTime() - Date.parse(state.pending.requestedAt);
    if (['failed', 'cancelled'].includes(r?.status) || age > 6 * HOUR) {
      save({ ...state, pending: null, lastError: `Report ${r?.status || 'timed out'} (${iso(state.pending.start)} to ${iso(state.pending.end)})` });
      return { status: r?.status || 'timed out' };
    }
    return { waiting: r?.status || 'pending' };
  }
  const range = reportRange(state, now);
  if (!range) return { skipped: true };
  const r = await wn('POST', '/reports', {
    body: { report_parameters: { report_type: 'seller_financial_report', start_date: iso(range.start), end_date: iso(range.end) } },
  });
  save({ ...state, pending: { id: r.id, requestedAt: now.toISOString(), ...range }, lastRequestedAt: now.toISOString() });
  return { requested: r.id, start: iso(range.start), end: iso(range.end) };
}

export const reportState = () => loadJson(REPORT_KEY);

// ---------------------------------------------------------------- matching, cost, fees, profit

/**
 * Every lot again: its product (unless set by hand), its cost, its fees (the
 * model's, unless the report's are in) and its profit. Cheap enough for every
 * run, and it means a new cost, product or saved match reaches every show.
 */
export function refreshLots(now = new Date()) {
  const db = getDb();
  const products = db.prepare('SELECT id, name, display_name, unit, cost_cents FROM products').all();
  const byId = new Map(products.map((p) => [p.id, p]));
  const maps = new Map(db.prepare('SELECT * FROM whatnot_title_map').all().map((m) => [m.title_key, m]));
  const orders = db.prepare('SELECT * FROM whatnot_orders').all();
  const window = fourWeekSales(orders, now.getTime());
  const lotsByOrder = new Map();
  for (const l of db.prepare('SELECT * FROM whatnot_lots ORDER BY id').all()) {
    if (!lotsByOrder.has(l.order_id)) lotsByOrder.set(l.order_id, []);
    lotsByOrder.get(l.order_id).push(l);
  }
  const update = db.prepare(`
    UPDATE whatnot_lots SET product_id = ?, units = ?, lot_cost_cents = ?, unit_cost_cents = ?, matched_by = ?,
      fee_cents = ?, fee_detail = ?, cost_cents = ?, profit_cents = ?, title_key = ?, sale_number = ?
    WHERE id = ?
  `);
  let matched = 0;
  let costed = 0;
  db.transaction(() => {
    for (const order of orders) {
      const lots = lotsByOrder.get(order.id);
      if (!lots?.length) continue;
      const model = modelFees(order, window.get(order.id) || 0);
      const shares = splitCents(model.total, lots.map((l) => l.price_cents));
      lots.forEach((l, i) => {
        let { product_id: productId, units, lot_cost_cents: lotCost, unit_cost_cents: unitCost, matched_by: by } = l;
        if (by !== 'hand') {
          const m = matchTitle(l.title, products, maps, { priceCents: Math.round(l.price_cents / (l.quantity || 1)) });
          const next = m?.productId ?? null;
          if (next !== productId) unitCost = null;
          productId = next;
          units = m?.units ?? 1;
          lotCost = m?.costCents ?? null;
          by = m?.by ?? null;
        }
        const product = productId != null ? byId.get(productId) : null;
        if (productId != null && !product) {
          productId = null;
          unitCost = null;
        }
        const qty = l.quantity || 1;
        const each = unitCost ?? product?.cost_cents ?? null;
        const cost = lotCost != null ? lotCost * qty : each != null ? Math.round(each * (units || 1) * qty) : null;
        const fee = l.fees_real ? (l.fee_cents || 0) : shares[i];
        const detail = l.fees_real ? l.fee_detail : JSON.stringify({
          source: 'model', rate: model.rate, commission: model.commission, processing: model.processing, gst: model.gst, lots: lots.length,
        });
        const profit = cost == null ? null : l.price_cents - fee - (l.postage_cents || 0) - cost;
        if (productId != null || lotCost != null) matched += 1;
        if (cost != null) costed += 1;
        // The key is worked out again too, so a lot saved under an older rule groups right.
        update.run(productId, units || 1, lotCost, unitCost, by, fee, detail, cost, profit, titleKey(l.title), saleNumber(l.title), l.id);
      });
    }
  })();
  return { lots: [...lotsByOrder.values()].reduce((n, ls) => n + ls.length, 0), matched, costed };
}

// ---------------------------------------------------------------- matching by hand

/**
 * The lots a request means: one lot by its id, an order's lots by the order
 * id, or by show and sale number ("Item on screen #12" in a show is sale 12),
 * narrowed by title if two share it.
 */
export function findLots({ id = null, orderId = null, showId = null, sale = null, title = null } = {}) {
  const db = getDb();
  if (id) return db.prepare('SELECT * FROM whatnot_lots WHERE id = ?').all(String(id));
  if (orderId) return db.prepare('SELECT * FROM whatnot_lots WHERE order_id = ?').all(String(orderId));
  if (!showId || sale == null) return [];
  const lots = db.prepare('SELECT * FROM whatnot_lots WHERE show_id = ? AND sale_number = ?').all(String(showId), Number(sale));
  if (!title || lots.length < 2) return lots;
  return lots.filter((l) => l.title_key === titleKey(title));
}

/**
 * One lot's product or cost, set by hand: { productId, units } or
 * { costCents } (per lot). { clear: true } hands it back to matching by title.
 */
export function setLotByHand(lotId, { productId = null, units = 1, costCents = null, clear = false } = {}, now = new Date()) {
  const db = getDb();
  if (clear) {
    db.prepare('UPDATE whatnot_lots SET matched_by = NULL, product_id = NULL, lot_cost_cents = NULL, unit_cost_cents = NULL, units = 1 WHERE id = ?').run(lotId);
  } else {
    db.prepare(`
      UPDATE whatnot_lots SET matched_by = 'hand', product_id = ?, units = ?, lot_cost_cents = ?, unit_cost_cents = NULL WHERE id = ?
    `).run(productId, units || 1, costCents, lotId);
  }
  refreshLots(now);
  return db.prepare('SELECT * FROM whatnot_lots WHERE id = ?').get(lotId);
}

/** A listing title always means this product (or this cost per lot), for every lot with that title, past and future. */
export function saveTitleMatch(title, { productId = null, units = 1, costCents = null } = {}, now = new Date()) {
  const key = titleKey(title);
  if (!key) return null;
  getDb().prepare(`
    INSERT INTO whatnot_title_map (title_key, title, product_id, units, cost_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(title_key) DO UPDATE SET title = excluded.title, product_id = excluded.product_id, units = excluded.units, cost_cents = excluded.cost_cents
  `).run(key, String(title).replace(/(\s*#\s*\d+)+\s*$/, '').trim(), productId, units || 1, costCents, now.toISOString());
  refreshLots(now);
  return { key, lots: getDb().prepare('SELECT COUNT(*) AS n FROM whatnot_lots WHERE title_key = ?').get(key).n };
}

export function removeTitleMatch(title, now = new Date()) {
  const r = getDb().prepare('DELETE FROM whatnot_title_map WHERE title_key = ?').run(titleKey(title));
  refreshLots(now);
  return r.changes > 0;
}

export const titleMatches = () => getDb().prepare(`
  SELECT m.*, p.name AS product_name, (SELECT COUNT(*) FROM whatnot_lots l WHERE l.title_key = m.title_key) AS lots
  FROM whatnot_title_map m LEFT JOIN products p ON p.id = m.product_id ORDER BY m.title
`).all();

// ---------------------------------------------------------------- webhooks

/** True the first time a webhook id is seen; a retry of the same delivery is false. */
export function firstSighting(id, type, now = new Date()) {
  const db = getDb();
  const r = db.prepare('INSERT OR IGNORE INTO whatnot_events (id, type, received_at) VALUES (?, ?, ?)').run(String(id), type || null, now.toISOString());
  if (Math.random() < 0.02) db.prepare('DELETE FROM whatnot_events WHERE received_at < ?').run(iso(now.getTime() - 14 * DAY));
  return r.changes > 0;
}

export const lastWebhook = () => getDb().prepare('SELECT type, received_at AS at FROM whatnot_events ORDER BY received_at DESC LIMIT 1').get() || null;

/** What a verified webhook means here, done before the sync it triggers. */
export function applyWebhookEvent(event, now = new Date()) {
  const type = String(event?.type || '');
  const data = event?.data || {};
  if ((type === 'orders.created' || type === 'orders.updated') && data.id) {
    upsertOrder(data, now);
    return 'order';
  }
  if (type === 'shows.created' || type === 'shows.updated') {
    upsertShow(data, now);
    return 'show';
  }
  if (type === 'shows.started' || type === 'shows.ended' || type === 'shows.cancelled') {
    noteShowEvent(type, data.show_id, event.timestamp || now.toISOString(), now);
    return 'show';
  }
  return null;
}

export const isDead = (status) => DEAD.has(status);
