import { getDb } from '../db/database.js';
import { getMeta } from './metaService.js';
import { formatMelbourne } from './scheduleService.js';
import { whatnotConnected } from './whatnotService.js';
import { lastWebhook, reportState } from './whatnotSync.js';
import { verdict } from './whatnotCore.js';
import { config } from '../config.js';

/**
 * What the Whatnot numbers say, for the ops door (and Stream Desk through it):
 *
 *   whatnotStatus     is it connected, when it last synced, what's unmatched
 *   showsBoard        every show: lots, sales, fees, cost, profit, per hour
 *   showBoard         one show in full: every lot, a table per product, top buyers
 *   productBoard      products ranked by profit per lot, one show or all shows
 *   buyersBoard       every buyer: lots, spend, shows, last seen
 *
 * Money comes back in dollars (2 decimals). Lots from cancelled or failed
 * orders are left out everywhere. Giveaways are counted apart and never
 * ranked. A lot with no cost has no profit: it's counted as "no cost" and
 * left out of profit, never guessed.
 */

const HOUR = 3600000;
const DAY = 86400000;
const QUIET_DAYS = 21;

const dollars = (cents) => (cents == null ? null : Math.round(cents) / 100);
const when = (iso) => (iso ? formatMelbourne(iso) : null);
const LIVE = "o.status NOT IN ('cancelled', 'failed')";

const LOT_SQL = `
  SELECT l.*, o.status AS order_status, o.transaction_type, o.total_cents AS order_total, o.url AS order_url,
    p.name AS product_name, p.display_name AS product_display, m.title AS map_title
  FROM whatnot_lots l
  JOIN whatnot_orders o ON o.id = l.order_id
  LEFT JOIN products p ON p.id = l.product_id
  LEFT JOIN whatnot_title_map m ON m.title_key = l.title_key
`;

/**
 * What a lot was, in words: the saved match's title (it says "pack" where the
 * product is the box), else its product, else its own title.
 */
function lotProduct(l) {
  if (l.matched_by === 'map' && l.map_title) return l.map_title;
  if (l.product_id != null && (l.product_display || l.product_name)) return l.product_display || l.product_name;
  if (/^item on screen$/.test(l.title_key || '') || !l.title_key) return 'Item on screen (not named)';
  return String(l.title || '').replace(/(\s*#\s*\d+)+\s*$/, '');
}
const groupKey = (l) => {
  if (l.matched_by === 'map' && l.map_title) return `m${l.title_key}`;
  if (l.product_id != null) return `p${l.product_id}`;
  return `t${/^item on screen$/.test(l.title_key || '') ? '' : l.title_key || ''}`;
};
const isGiveaway = (l) => l.transaction_type === 'giveaway';

function lotView(l, n = null) {
  return {
    id: l.id,
    n,
    sale: l.sale_number,
    title: l.title,
    product: lotProduct(l),
    matchedBy: l.matched_by,
    buyer: l.buyer,
    price: dollars(l.price_cents),
    fees: dollars(l.fee_cents),
    feesReal: Boolean(l.fees_real),
    postage: dollars(l.postage_cents),
    cost: dollars(l.cost_cents),
    profit: dollars(l.profit_cents),
    giveaway: isGiveaway(l),
    at: l.created_at,
    atText: when(l.created_at),
  };
}

/** Totals over some lots. */
function totals(lots) {
  const sold = lots.filter((l) => !isGiveaway(l));
  const gives = lots.filter(isGiveaway);
  const sum = (arr, f) => arr.reduce((n, l) => n + (f(l) || 0), 0);
  const costed = lots.filter((l) => l.cost_cents != null);
  return {
    lots: sold.length,
    costedLots: sold.filter((l) => l.cost_cents != null).length,
    giveaways: gives.length,
    sales: dollars(sum(lots, (l) => l.price_cents)),
    fees: dollars(sum(lots, (l) => l.fee_cents)),
    postage: dollars(sum(lots, (l) => l.postage_cents)),
    // No cost on any lot: profit is unknown, not zero.
    cost: costed.length ? dollars(sum(costed, (l) => l.cost_cents)) : null,
    profit: costed.length ? dollars(sum(costed, (l) => l.profit_cents)) : null,
    giveawayCost: dollars(sum(gives, (l) => (l.cost_cents || 0) + (l.postage_cents || 0) + (l.fee_cents || 0))),
    noCost: lots.length - costed.length,
    feesReal: lots.filter((l) => l.fees_real).length,
    buyers: new Set(lots.map((l) => l.buyer).filter(Boolean)).size,
    averageSale: sold.length ? dollars(sum(sold, (l) => l.price_cents) / sold.length) : null,
  };
}

/** Live hours: Whatnot's stream minutes, else start to end, else (still live) start to now, else first to last sale. */
export function liveHours(show, lots, now = Date.now()) {
  if (show?.stream_minutes) return show.stream_minutes / 60;
  const start = Date.parse(show?.started_at || show?.scheduled_start || '');
  const end = show?.ended_at ? Date.parse(show.ended_at) : show?.status === 'live' ? now : NaN;
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) return (end - start) / HOUR;
  const times = lots.map((l) => Date.parse(l.created_at)).filter(Number.isFinite).sort((a, b) => a - b);
  return times.length > 1 ? (times[times.length - 1] - times[0]) / HOUR : null;
}

const perHour = (cents, hours) => (cents != null && hours ? dollars(cents / hours) : null);
const aud = (v) => (v == null ? 'unknown' : `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`);

/** Products ranked by profit per lot. With `usual` (all-time lots), tonight's price is set against the usual one. */
function rankProducts(lots, usual = null) {
  const groups = new Map();
  for (const l of lots.filter((x) => !isGiveaway(x))) {
    const k = groupKey(l);
    if (!groups.has(k)) groups.set(k, { product: lotProduct(l), lots: [] });
    groups.get(k).lots.push(l);
  }
  const usualAvg = new Map();
  if (usual) {
    const all = new Map();
    for (const l of usual.filter((x) => !isGiveaway(x))) {
      const k = groupKey(l);
      if (!all.has(k)) all.set(k, []);
      all.get(k).push(l.price_cents);
    }
    for (const [k, prices] of all) usualAvg.set(k, prices.reduce((a, b) => a + b, 0) / prices.length);
  }
  const rows = [...groups.entries()].map(([k, g]) => {
    const costed = g.lots.filter((l) => l.cost_cents != null);
    const sales = g.lots.reduce((n, l) => n + l.price_cents, 0);
    const profit = costed.reduce((n, l) => n + l.profit_cents, 0);
    const avg = sales / g.lots.length;
    const each = costed.length ? profit / costed.length : null;
    const row = {
      product: g.product,
      lots: g.lots.length,
      averagePrice: dollars(avg),
      profitEach: dollars(each),
      totalProfit: costed.length ? dollars(profit) : null,
      verdict: verdict(each),
      noCost: g.lots.length - costed.length,
    };
    if (usual && usualAvg.has(k)) {
      const u = usualAvg.get(k);
      row.usualPrice = dollars(u);
      row.vsUsual = avg > u * 1.02 ? 'above' : avg < u * 0.98 ? 'below' : 'usual';
    }
    return row;
  });
  return rows.sort((a, b) => (b.profitEach ?? -Infinity) - (a.profitEach ?? -Infinity) || b.lots - a.lots);
}

/** Buyers over some lots: lots won, spend, shows, last seen, favourite product. */
function rankBuyers(lots, { sort = 'spend', now = Date.now() } = {}) {
  const by = new Map();
  for (const l of lots) {
    if (!l.buyer) continue;
    if (!by.has(l.buyer)) by.set(l.buyer, { buyer: l.buyer, lots: 0, giveaways: 0, spend: 0, shows: new Set(), first: null, last: null, products: new Map() });
    const b = by.get(l.buyer);
    if (isGiveaway(l)) b.giveaways += 1;
    else b.lots += 1;
    b.spend += l.price_cents;
    if (l.show_id) b.shows.add(l.show_id);
    if (!b.first || l.created_at < b.first) b.first = l.created_at;
    if (!b.last || l.created_at > b.last) b.last = l.created_at;
    if (!isGiveaway(l)) {
      const p = lotProduct(l);
      b.products.set(p, (b.products.get(p) || 0) + 1);
    }
  }
  const rows = [...by.values()].map((b) => ({
    buyer: b.buyer,
    lots: b.lots,
    giveaways: b.giveaways,
    spend: dollars(b.spend),
    shows: b.shows.size,
    firstSeen: b.first,
    lastSeen: b.last,
    lastSeenText: when(b.last),
    favourite: [...b.products.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || null,
    quiet: b.last ? now - Date.parse(b.last) > QUIET_DAYS * DAY : false,
  }));
  const order = {
    spend: (a, b) => b.spend - a.spend || b.lots - a.lots,
    lots: (a, b) => b.lots - a.lots || b.spend - a.spend,
    recent: (a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)),
  };
  return rows.sort(order[sort] || order.spend);
}

const liveLots = (where = '', params = []) => getDb().prepare(`${LOT_SQL} WHERE ${LIVE}${where ? ` AND ${where}` : ''} ORDER BY l.created_at, l.id`).all(...params);

/** A show by id, or "latest": the live one, else the newest show that sold something. */
export function findShow(id) {
  const db = getDb();
  const key = String(id || 'latest').trim();
  if (key !== 'latest') return db.prepare('SELECT * FROM whatnot_shows WHERE id = ?').get(key) || null;
  return db.prepare("SELECT * FROM whatnot_shows WHERE status = 'live' ORDER BY COALESCE(started_at, scheduled_start) DESC LIMIT 1").get()
    || db.prepare(`
      SELECT s.* FROM whatnot_shows s JOIN whatnot_lots l ON l.show_id = s.id
      GROUP BY s.id ORDER BY MAX(l.created_at) DESC LIMIT 1
    `).get()
    || null;
}

/**
 * Whatnot's engagement numbers for a show (from /analytics/shows), plus two
 * of ours: buyers per 100 viewers, and lots per 100 viewers.
 */
function engagement(s, lots) {
  let a = {};
  try {
    a = JSON.parse(s.analytics || '{}') || {};
  } catch {
    a = {};
  }
  const per100 = (n, of) => (n != null && of ? Math.round((n / of) * 1000) / 10 : null);
  const sold = lots.filter((l) => !isGiveaway(l)).length;
  return {
    peakViewers: s.peak_viewers ?? a.max_concurrent_viewers ?? null,
    distinctViewers: s.distinct_viewers ?? a.distinct_viewers_count ?? null,
    totalViews: s.total_views ?? a.total_views ?? null,
    impressions: a.show_impression_count ?? null,
    clickthroughRate: a.show_clickthrough_rate ?? null,
    shares: a.buyer_shares_count ?? null,
    buyers: a.buyers_count ?? null,
    firstTimeBuyers: a.first_time_buyers_count ?? null,
    returningBuyers: a.returning_buyers_count ?? null,
    giveawayWinners: a.giveaway_winners_count ?? null,
    averageRating: a.average_rating ?? null,
    buyersPer100Viewers: per100(a.buyers_count, s.distinct_viewers),
    lotsPer100Viewers: per100(sold, s.distinct_viewers),
  };
}

/**
 * The busiest stretch of selling: the 10 minutes with the most lots sold (then
 * the most sales). Whatnot gives no minute-by-minute viewers or chat, so this
 * is the show's peak by what people bought.
 */
function busiest(lots, windowMs = 10 * 60000) {
  const sold = lots.filter((l) => !isGiveaway(l) && l.created_at).map((l) => ({ t: Date.parse(l.created_at), c: l.price_cents }))
    .sort((a, b) => a.t - b.t);
  let best = null;
  let j = 0;
  let cents = 0;
  for (let i = 0; i < sold.length; i++) {
    cents += sold[i].c;
    while (sold[i].t - sold[j].t >= windowMs) cents -= sold[j++].c;
    const n = i - j + 1;
    if (!best || n > best.lots || (n === best.lots && cents > best.cents)) best = { from: sold[j].t, to: sold[i].t, lots: n, cents };
  }
  if (!best) return null;
  return {
    from: new Date(best.from).toISOString(), fromText: when(new Date(best.from).toISOString()),
    lots: best.lots, sales: dollars(best.cents), minutes: Math.max(1, Math.round((best.to - best.from) / 60000)),
  };
}

function showHead(s, lots, now) {
  const t = totals(lots);
  const hours = liveHours(s, lots, now);
  const profitCents = t.profit == null ? null : Math.round(t.profit * 100);
  return {
    id: s.id,
    title: s.title,
    status: s.status,
    start: s.started_at || s.scheduled_start,
    startText: when(s.started_at || s.scheduled_start),
    end: s.ended_at,
    host: s.started_by || (s.analytics_status ? 'main account' : null),
    hours: hours == null ? null : Math.round(hours * 100) / 100,
    ...t,
    profitPerHour: perHour(profitCents, hours),
    // Giveaways' cost is in the profit, spread over the lots that paid for them.
    profitPerLot: t.costedLots && profitCents != null ? dollars(profitCents / t.costedLots) : null,
    lotsPerHour: hours ? Math.round((t.lots / hours) * 10) / 10 : null,
    peakViewers: s.peak_viewers,
    distinctViewers: s.distinct_viewers,
    engagement: engagement(s, lots),
    busiest10Minutes: busiest(lots),
    whatnotSales: dollars(s.wn_sales_cents),
    whatnotEarnings: dollars(s.wn_earnings_cents),
    statsFinal: s.analytics_status === 'GENERATED',
    url: s.url,
  };
}

// ---------------------------------------------------------------- the boards

export function whatnotStatus(now = new Date()) {
  const db = getDb();
  let sync = null;
  try {
    sync = JSON.parse(getMeta('whatnot_sync') || 'null');
  } catch {
    sync = null;
  }
  const count = (sql, ...p) => db.prepare(sql).get(...p).n;
  const unmatched = db.prepare(`
    SELECT l.title_key, MIN(l.title) AS title, COUNT(*) AS n FROM whatnot_lots l JOIN whatnot_orders o ON o.id = l.order_id
    WHERE ${LIVE} AND l.product_id IS NULL AND l.lot_cost_cents IS NULL
    GROUP BY l.title_key ORDER BY n DESC LIMIT 15
  `).all();
  const report = reportState();
  const hook = lastWebhook();
  const status = {
    connected: whatnotConnected(),
    webhookReady: Boolean(config.whatnotWebhookSecret),
    webhookUrl: `${config.publicUrl}/whatnot/webhook`,
    lastSync: sync?.at || null,
    lastSyncText: sync?.at ? when(sync.at) : 'never',
    errors: sync?.errors || [],
    shows: count('SELECT COUNT(*) AS n FROM whatnot_shows'),
    orders: count('SELECT COUNT(*) AS n FROM whatnot_orders'),
    lots: count(`SELECT COUNT(*) AS n FROM whatnot_lots l JOIN whatnot_orders o ON o.id = l.order_id WHERE ${LIVE}`),
    lotsOnFeeModel: count(`SELECT COUNT(*) AS n FROM whatnot_lots l JOIN whatnot_orders o ON o.id = l.order_id WHERE ${LIVE} AND l.fees_real = 0`),
    lotsWithoutCost: count(`SELECT COUNT(*) AS n FROM whatnot_lots l JOIN whatnot_orders o ON o.id = l.order_id WHERE ${LIVE} AND l.cost_cents IS NULL`),
    itemsWaiting: count('SELECT COUNT(*) AS n FROM whatnot_orders WHERE items_at IS NULL'),
    unmatched: unmatched.map((u) => ({ title: String(u.title || '').replace(/(\s*#\s*\d+)+\s*$/, ''), lots: u.n })),
    report: {
      backfilled: Boolean(report.backfilled),
      waiting: report.pending ? { since: report.pending.requestedAt } : null,
      lastApplied: report.lastApplied || null,
      lastError: report.lastError || null,
    },
    lastWebhook: hook ? { type: hook.type, at: hook.at, atText: when(hook.at) } : null,
  };
  status.text = !status.connected
    ? 'Whatnot is off: WHATNOT_TOKEN is not set on Railway.'
    : `Whatnot synced ${status.lastSyncText}${status.errors.length ? ` with problems: ${status.errors.join('; ')}` : ''}. `
      + `${status.shows} shows, ${status.lots} lots, ${status.lotsWithoutCost} without a cost, ${status.lotsOnFeeModel} on estimated fees.`;
  return status;
}

export function showsBoard({ limit = 30, now = Date.now() } = {}) {
  const db = getDb();
  const shows = db.prepare(`
    SELECT s.* FROM whatnot_shows s
    WHERE COALESCE(s.status, '') NOT IN ('cancelled', 'scheduled')
       OR EXISTS (SELECT 1 FROM whatnot_lots l WHERE l.show_id = s.id)
    ORDER BY COALESCE(s.started_at, s.scheduled_start, s.synced_at) DESC LIMIT ?
  `).all(Math.min(200, Math.max(1, Number(limit) || 30)));
  const rows = shows.map((s) => {
    const lots = liveLots('l.show_id = ?', [s.id]);
    const {
      lots: n, giveaways, sales, fees, cost, profit, profitPerHour, profitPerLot, hours, peakViewers, distinctViewers, engagement: e,
      host, startText, noCost, feesReal, buyers,
    } = showHead(s, lots, now);
    return {
      id: s.id, title: s.title, status: s.status, startText, host, hours, lots: n, giveaways, buyers, sales, fees, cost, profit,
      profitPerHour, profitPerLot, peakViewers, distinctViewers, clickthroughRate: e.clickthroughRate, shares: e.shares,
      buyersPer100Viewers: e.buyersPer100Viewers, noCost, feesReal: `${feesReal} of ${n + giveaways}`,
    };
  });
  const off = liveLots('l.show_id IS NULL');
  if (off.length) {
    const t = totals(off);
    rows.push({ id: 'none', title: 'Sold outside a show (marketplace)', lots: t.lots, sales: t.sales, fees: t.fees, cost: t.cost, profit: t.profit, noCost: t.noCost });
  }
  const sum = (k) => Math.round(rows.reduce((n, r) => n + (r[k] || 0), 0) * 100) / 100;
  return {
    text: rows.length
      ? `${rows.length} shows. Profit ${aud(sum('profit'))} on ${aud(sum('sales'))} of sales${rows.some((r) => r.noCost) ? ' (lots with no cost left out)' : ''}.`
      : 'No Whatnot shows yet.',
    shows: rows,
  };
}

export function showBoard(id = 'latest', { now = Date.now() } = {}) {
  const db = getDb();
  const s = id === 'none' ? { id: 'none', title: 'Sold outside a show (marketplace)' } : findShow(id);
  if (!s) return null;
  const lots = s.id === 'none' ? liveLots('l.show_id IS NULL') : liveLots('l.show_id = ?', [s.id]);
  const head = showHead(s, lots, now);
  // A buyer is a regular if they won anything in an earlier show.
  const earlier = db.prepare(`
    SELECT 1 FROM whatnot_lots l JOIN whatnot_orders o ON o.id = l.order_id
    WHERE ${LIVE} AND l.buyer = ? AND (l.show_id IS NULL OR l.show_id <> ?) AND l.created_at < ? LIMIT 1
  `);
  const firstAt = lots[0]?.created_at || new Date(now).toISOString();
  const buyers = rankBuyers(lots, { sort: 'lots', now }).map((b) => ({
    buyer: b.buyer, lots: b.lots, giveaways: b.giveaways, spend: b.spend, favourite: b.favourite,
    regular: Boolean(earlier.get(b.buyer, s.id, firstAt)),
  }));
  const cancelled = s.id === 'none' ? 0 : db.prepare("SELECT COUNT(*) AS n FROM whatnot_orders WHERE show_id = ? AND status IN ('cancelled', 'failed')").get(s.id).n;
  const all = liveLots();
  return {
    text: `${head.title || 'Show'}${head.startText ? `, ${head.startText}` : ''}: ${head.lots} lots, sales ${aud(head.sales)}, `
      + `profit ${aud(head.profit)}${head.profitPerHour != null ? ` (${aud(head.profitPerHour)} an hour)` : ''}`
      + `${head.peakViewers != null ? `. Peak ${head.peakViewers} viewers, ${head.distinctViewers ?? '?'} in all` : ''}`
      + `${head.busiest10Minutes ? `. Busiest 10 minutes from ${head.busiest10Minutes.fromText}: ${head.busiest10Minutes.lots} lots` : ''}`
      + `${head.noCost ? `. ${head.noCost} lot${head.noCost === 1 ? ' has' : 's have'} no cost yet, so profit leaves them out` : ''}.`,
    show: head,
    cancelled,
    lots: lots.map((l, i) => lotView(l, i + 1)).reverse(),
    products: rankProducts(lots, all),
    topBuyers: buyers.slice(0, 10),
    newBuyers: buyers.filter((b) => !b.regular).length,
    unmatched: lots.map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => l.product_id == null && l.lot_cost_cents == null)
      .map(({ l, n }) => ({ id: l.id, n, sale: l.sale_number, title: l.title, price: dollars(l.price_cents) })),
  };
}

/** Products ranked by profit per lot: one show (`show` = id or "latest"), or every show. */
export function productBoard({ show = null } = {}) {
  const all = liveLots();
  if (show) {
    const s = findShow(show);
    if (!s) return null;
    const lots = all.filter((l) => l.show_id === s.id);
    return { scope: 'show', show: { id: s.id, title: s.title, startText: when(s.started_at || s.scheduled_start) }, products: rankProducts(lots, all) };
  }
  return { scope: 'all', products: rankProducts(all) };
}

/** Buyers: every show (or one), sorted by spend, lots or recent. `quiet` keeps only those gone 3+ weeks. */
export function buyersBoard({ show = null, sort = 'spend', limit = 50, quiet = false, now = Date.now() } = {}) {
  let lots = liveLots();
  let scope = 'all';
  if (show) {
    const s = findShow(show);
    if (!s) return null;
    lots = lots.filter((l) => l.show_id === s.id);
    scope = s.title || s.id;
  }
  let rows = rankBuyers(lots, { sort, now });
  if (quiet) rows = rows.filter((b) => b.quiet);
  return { scope, buyers: rows.slice(0, Math.min(500, Math.max(1, Number(limit) || 50))), total: rows.length };
}
