import { config } from '../config.js';
import { getDb } from '../db/database.js';
import { confirmPaid } from '../handlers/paymentProof.js';
import { addHoursIso, formatAud } from '../utils/permissions.js';
import { buyerDetailsFromRow, getBuyer } from './buyerService.js';
import { clearProof, getOrderById, getOrderByReference, markShipped, setTrackingCode } from './orderService.js';
import { buildPaymentEmbed } from './paymentEmbed.js';
import { pushToSheetInBackground } from './sheetService.js';
import { paypalLabel, paypalTotalCents, supplierPayment, supplierPaypalFee } from './supplierSettings.js';
import { logToStaff } from './staffLog.js';
import { parcelOrders, parcelTarget, unitsOf } from './supplierShipping.js';
import { readCodesFromText } from './trackingCodes.js';
import { postTrackingToThread } from './trackingService.js';

/**
 * Supplier-direct sales (from Nov 2026). A product switched to "supplier
 * ships" still runs through the bot like any claim: the claim, the ticket,
 * the screenshot, the deadline. What changes:
 *
 *   - buyers pay the supplier's Wise account, not Lachy's PayID. Lachy sets
 *     those details himself with /supplier payment, so they never go
 *     through a chat.
 *   - shipping is the supplier's price for that many boxes, and a buyer's
 *     orders from one sale night go in one parcel, each later order paying
 *     only the extra its boxes add (supplierShipping)
 *   - no PAID invoice in TCG Pack Bot's name: the supplier is the seller
 *   - the order stays out of Lachy's own shipping (labels, order sheet,
 *     stock nights): the supplier posts it from China
 *
 * The supplier works off one private page, /s/<token> (supplierPage.js).
 * He ticks the payments that reached his Wise, which marks them paid like
 * the Paid button, or flags a screenshot whose money never came; sees who
 * to post to; types or pastes the tracking, which marks each order shipped
 * and tells the buyer in their ticket; and sees the commission each night
 * owes us, worked out the same way as on our side.
 */

const DAY = 86400000;
// A buyer whose screenshot the supplier can't match gets at least this long
// to sort it: a bank transfer that isn't instant can take a business day.
const MISSING_RETRY_HOURS = 24;
const REF = /TCG-[0-9A-Z]{6}/i;
const cleanCode = (code) => String(code || '').replace(/\s+/g, '').toUpperCase();
const validCode = (code) => /^[A-Z0-9-]{8,40}$/.test(code);

// ---------------------------------------------------------------- what the page shows

function directRows(where, orderBy, ...args) {
  return getDb().prepare(`
    SELECT o.*, b.name AS buyer_name, b.phone, b.shipping_address, b.city, b.state, b.zip,
      p.display_name, p.unit, p.ship_units
    FROM orders o
    LEFT JOIN buyers b ON b.discord_id = o.buyer_id
    LEFT JOIN products p ON p.id = o.product_id
    WHERE o.direct = 1 AND ${where}
    ORDER BY ${orderBy}
  `).all(...args);
}

function shape(o, withPaypal = false) {
  return {
    id: o.id,
    ref: o.reference_code,
    test: config.profitExcludeBuyerIds.includes(o.buyer_id),
    product: o.display_name || o.product_name,
    qty: o.quantity,
    boxes: o.quantity * unitsOf(o),
    unit: o.unit || 'box',
    totalCents: o.total_cents,
    // What the same order comes to by PayPal, fee included, so he can match it.
    paypalCents: withPaypal ? paypalTotalCents(o.total_cents) : null,
    shippingCents: o.shipping_cents,
    proof: Boolean(o.proof_at),
    claimedAt: o.claimed_at,
    paidAt: o.paid_at,
    shippedAt: o.shipped_at,
    tracking: o.tracking_code,
    name: o.buyer_name || '',
    phone: o.phone || '',
    street: o.shipping_address || '',
    city: o.city || '',
    state: o.state || '',
    postcode: o.zip || '',
  };
}

/** Which parcel an order goes in: the buyer's one for that sale night, or its own. */
const parcelKey = (o) => (o.sale_id == null ? `order:${o.id}` : `${o.buyer_id}:${o.sale_id}`);

/**
 * Everything on the supplier's page: payments to look for; parcels to post,
 * each a buyer's paid orders from one night, with any of their orders from
 * that night still unpaid so he waits and sends one box; the boxes needed
 * per product; and the last 30 days posted.
 */
export function supplierBoard(now = Date.now()) {
  const withPaypal = Boolean(paypalLabel(supplierPayment()));
  const checkRows = directRows("o.status = 'pending'", 'o.claimed_at ASC, o.id ASC');
  const toCheck = checkRows.map((o) => shape(o, withPaypal));
  const unpaid = new Map();
  for (const o of checkRows) unpaid.set(parcelKey(o), [...(unpaid.get(parcelKey(o)) || []), o.reference_code]);

  const parcels = new Map();
  for (const o of directRows("o.status = 'paid'", 'COALESCE(o.paid_at, o.claimed_at) ASC, o.id ASC')) {
    const key = parcelKey(o);
    if (!parcels.has(key)) parcels.set(key, { ...shape(o), orders: [], waiting: unpaid.get(key) || [] });
    const parcel = parcels.get(key);
    parcel.orders.push(shape(o));
    parcel.test = parcel.test || config.profitExcludeBuyerIds.includes(o.buyer_id);
  }
  const toPost = [...parcels.values()].map((p) => ({ ...p, refs: p.orders.map((o) => o.ref) }));

  const since = new Date(now - 30 * DAY).toISOString();
  const posted = directRows("o.status IN ('shipped', 'archived') AND o.shipped_at >= ?", 'o.shipped_at DESC, o.id DESC', since)
    .map((o) => shape(o));

  const totals = new Map();
  toPost.filter((p) => !p.test).forEach((p, i) => {
    for (const o of p.orders) {
      const t = totals.get(o.product) || { product: o.product, unit: o.unit, qty: 0, parcels: 0, seen: new Set() };
      t.qty += o.qty;
      if (!t.seen.has(i)) {
        t.seen.add(i);
        t.parcels += 1;
      }
      totals.set(o.product, t);
    }
  });
  return {
    toCheck,
    toPost,
    posted,
    totals: [...totals.values()].map(({ seen, ...t }) => t),
    nights: commissionByNight(now),
  };
}

/**
 * What each sale night of the last 30 days brought him and owes us: the
 * buyers' payments (boxes and shipping), and the commission, which is what
 * they paid for the boxes over his box price (the product's cost). Paid
 * orders only, test buyers left out. The same numbers the final order sheet
 * gives Lachy, so both sides settle from one figure.
 */
export function commissionByNight(now = Date.now()) {
  const ex = config.profitExcludeBuyerIds;
  const notTests = ex.length ? `AND o.buyer_id NOT IN (${ex.map(() => '?').join(', ')})` : '';
  const rows = getDb().prepare(`
    SELECT o.sale_id, o.quantity, o.unit_price_cents, o.shipping_cents, o.total_cents, o.paid_at, o.claimed_at,
      p.cost_cents, s.start_at
    FROM orders o
    LEFT JOIN products p ON p.id = o.product_id
    LEFT JOIN scheduled_sales s ON s.id = o.sale_id
    WHERE o.direct = 1 AND o.status IN ('paid', 'shipped', 'archived') AND COALESCE(o.paid_at, o.claimed_at) >= ? ${notTests}
  `).all(new Date(now - 30 * DAY).toISOString(), ...ex);

  const nights = new Map();
  for (const o of rows) {
    const key = o.sale_id ?? 'other';
    const n = nights.get(key) || { night: o.start_at || o.claimed_at, boxes: 0, paidCents: 0, shippingCents: 0, commissionCents: 0, uncosted: 0 };
    n.boxes += o.quantity;
    n.paidCents += o.total_cents;
    n.shippingCents += o.shipping_cents || 0;
    if (o.cost_cents == null) n.uncosted += o.quantity;
    else n.commissionCents += (o.unit_price_cents - o.cost_cents) * o.quantity;
    if ((o.start_at || o.claimed_at) < n.night) n.night = o.start_at || o.claimed_at;
    nights.set(key, n);
  }
  return [...nights.values()]
    .map((n) => ({ ...n, keepCents: n.paidCents - n.commissionCents }))
    .sort((a, b) => b.night.localeCompare(a.night));
}

/** The parcels to post as a CSV, for his courier's system or a spreadsheet. */
export function toPostCsv() {
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Reference', 'Name', 'Phone', 'Address', 'City', 'State', 'Postcode', 'Country', 'Items', 'Quantity', 'Tracking'];
  const rows = supplierBoard().toPost.filter((p) => !p.test).map((p) => [
    p.refs.join(' + '), p.name, p.phone, p.street, p.city, p.state, p.postcode, 'Australia',
    p.orders.map((o) => `${o.qty} x ${o.product}`).join('; '), p.orders.reduce((n, o) => n + o.qty, 0), '',
  ]);
  // A byte-order mark so Excel opens it as UTF-8.
  return `\uFEFF${[head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------- what the page does

async function postToTicket(client, order, message) {
  if (!order.thread_id) return;
  try {
    const thread = await client.channels.fetch(order.thread_id);
    if (thread?.isTextBased?.()) await thread.send(typeof message === 'string' ? { content: message } : message);
  } catch (err) {
    console.error(`Supplier page: couldn't post in ticket ${order.reference_code}:`, err.message);
  }
}

/**
 * The payments he found in his Wise. Each is marked paid the same way the
 * Paid button does it (status, sheet, Buyer role), and the buyer is told.
 */
export async function markReceived(client, refs = []) {
  const done = [];
  const skipped = [];
  for (const raw of [...new Set(refs.map((r) => String(r).trim().toUpperCase()))]) {
    const order = getOrderByReference(raw);
    if (!order?.direct) { skipped.push(`${raw}: no such order`); continue; }
    if (order.status !== 'pending') { skipped.push(`${raw}: already ${order.status}`); continue; }
    const result = await confirmPaid(client, order);
    if (!result.ok) { skipped.push(`${raw}: couldn't be marked paid`); continue; }
    await postToTicket(client, order,
      `✅ <@${order.buyer_id}> payment received for **${order.reference_code}** (${formatAud(order.total_cents)}). Thanks! `
      + 'It will be posted to you with tracking.'
      + (result.gotRole ? '\n🏅 Buyer role given.' : ''));
    done.push(result.order);
  }
  if (done.length) {
    logToStaff(client, {
      title: 'Supplier confirmed payments',
      description: done.map((o) => `• \`${o.reference_code}\` ${o.quantity}x ${o.product_name}, ${formatAud(o.total_cents)}`)
        .join('\n').slice(0, 4000),
      color: 0x2ecc71,
    });
  }
  return { done: done.map((o) => o.reference_code), skipped };
}

/**
 * Screenshots whose money never reached him. The hold comes off and the
 * buyer is asked to check the amount and the reference, with at least a day
 * before the claim can expire; staff are told. Only a held order (one with a
 * screenshot) can be flagged: without one there's nothing to dispute yet.
 */
export async function markNotReceived(client, refs = []) {
  const done = [];
  const skipped = [];
  for (const raw of [...new Set(refs.map((r) => String(r).trim().toUpperCase()))]) {
    const order = getOrderByReference(raw);
    if (!order?.direct) { skipped.push(`${raw}: no such order`); continue; }
    if (order.status !== 'pending') { skipped.push(`${raw}: already ${order.status}`); continue; }
    if (!order.proof_at) { skipped.push(`${raw}: no screenshot yet, nothing to flag`); continue; }
    const updated = clearProof(order.id, addHoursIso(MISSING_RETRY_HOURS));
    const deadline = Math.floor(Date.parse(updated.payment_deadline_at) / 1000);
    await postToTicket(client, updated, [
      `❌ <@${order.buyer_id}> our supplier can't find your payment for \`${order.reference_code}\` in his account yet.`,
      `Please check it went to the account in the payment details above, for **${formatAud(order.total_cents)}** `
        + `(or the PayPal amount shown), with \`${order.reference_code}\` in the description. `
        + 'If your bank sent it as a normal transfer, it can take up to a business day to arrive.',
      `Then post a new screenshot here. If it isn't sorted by <t:${deadline}:F> (<t:${deadline}:R>), the claim is cancelled.`,
    ].join('\n'));
    done.push(updated);
  }
  if (done.length) {
    logToStaff(client, {
      title: 'Supplier says these payments never arrived',
      description: [
        ...done.map((o) => `• \`${o.reference_code}\` ${o.quantity}x ${o.product_name}, ${formatAud(o.total_cents)}`),
        '',
        `Each buyer was asked to check and has until ${MISSING_RETRY_HOURS} hours from now before the claim expires.`,
      ].join('\n').slice(0, 4000),
      color: 0xe67e22,
    });
  }
  return { done: done.map((o) => o.reference_code), skipped };
}

/** The paid parcel for this buyer name, when there's exactly one: its first order. */
function byName(name) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return { error: 'no reference or name' };
  const hits = directRows("o.status = 'paid' AND LOWER(TRIM(b.name)) = ?", 'o.id', want);
  const count = new Set(hits.map(parcelKey)).size;
  if (count === 1) return { order: hits[0] };
  return { error: count ? `${count} parcels for that name, use the reference` : 'no parcel to post for that name' };
}

/**
 * The orders one tracking code is for: a paid order's whole parcel (the
 * buyer's paid orders from that night), or for a parcel already sent, every
 * order that went under its old code, so fixing a typo fixes all of them.
 */
function parcelFor(order) {
  const db = getDb();
  if (order.status === 'paid') {
    if (order.sale_id == null) return [order];
    return db.prepare(`
      SELECT * FROM orders WHERE direct = 1 AND buyer_id = ? AND sale_id = ? AND status = 'paid' ORDER BY id
    `).all(order.buyer_id, order.sale_id);
  }
  if (!order.tracking_code) return [order];
  return db.prepare(`
    SELECT * FROM orders
    WHERE direct = 1 AND buyer_id = ? AND tracking_code = ? AND status IN ('shipped', 'archived') ORDER BY id
  `).all(order.buyer_id, order.tracking_code);
}

/**
 * Tracking from the page: the box next to each parcel ({ ref: code }), and
 * or a pasted list or CSV with each order's reference (or the buyer's exact
 * name) and its code. Each order is marked shipped and the buyer gets the
 * code in their ticket straight away; Lachy gets one summary.
 */
export async function applySupplierTracking(client, { codes = {}, paste = '' } = {}) {
  const entries = Object.entries(codes || {})
    .filter(([, code]) => String(code || '').trim())
    .map(([ref, code]) => ({ ref, tracking: cleanCode(code), line: `${ref} ${code}` }));
  for (const e of readCodesFromText(paste)) {
    if (!e.tracking) { if (e.unreadable) entries.push({ unreadable: e.unreadable }); continue; }
    const ref = (e.ref || '').match(REF)?.[0] || (e.name || '').match(REF)?.[0] || null;
    entries.push({ ref, name: e.name, tracking: e.tracking, line: `${ref || e.name || ''} ${e.tracking}` });
  }

  const done = [];
  const failed = [];
  const synced = [];
  for (const e of entries) {
    if (e.unreadable) { failed.push(`couldn't read "${e.unreadable.slice(0, 60)}"`); continue; }
    if (!validCode(e.tracking)) { failed.push(`${e.line.trim()}: that doesn't look like a tracking number`); continue; }
    let order;
    if (e.ref) {
      order = getOrderByReference(String(e.ref).trim().toUpperCase());
      if (!order?.direct) { failed.push(`${e.ref}: no such order`); continue; }
    } else {
      const hit = byName(e.name);
      if (hit.error) { failed.push(`${e.name || e.line}: ${hit.error}`); continue; }
      order = hit.order;
    }
    if (!['paid', 'shipped', 'archived'].includes(order.status)) {
      failed.push(`${order.reference_code}: not paid yet (${order.status}), so not posted`);
      continue;
    }
    // One code covers the whole parcel, and each of its tickets is told.
    const parcel = parcelFor(order);
    if (parcel.every((o) => o.tracking_code === e.tracking)) continue;
    for (const o of parcel) {
      const updated = o.status === 'paid' ? markShipped(o.id, e.tracking).order : setTrackingCode(o.id, e.tracking);
      await postTrackingToThread(client, updated);
      synced.push(updated);
    }
    done.push(`${parcel.map((o) => o.reference_code).join(' + ')} → ${e.tracking}`);
  }

  if (synced.length) {
    pushToSheetInBackground(synced, 'shipped');
    logToStaff(client, {
      title: `Supplier posted ${done.length} parcel${done.length === 1 ? '' : 's'}`,
      description: [...done.map((d) => `• ${d}`), ...(failed.length ? ['', `Skipped ${failed.length}:`, ...failed.map((f) => `• ${f}`)] : [])]
        .join('\n').slice(0, 4000),
      color: 0x3498db,
    });
  }
  return { done, failed };
}

/**
 * After a pending order leaves a buyer's parcel (cancelled), the rest of the
 * parcel can carry the wrong shipping: the one that left often paid for the
 * first box. The difference goes on one of the parcel's other orders: a
 * pending one if there is one (its ticket gets the new payment details),
 * else the last paid one (the buyer is asked for the extra, or told about a
 * refund). Staff are told either way.
 */
export async function rebalanceParcel(client, cancelled) {
  if (!cancelled?.direct || cancelled.sale_id == null) return null;
  const rest = parcelOrders(cancelled.buyer_id, cancelled.sale_id);
  if (!rest.length) return null;
  const diff = parcelTarget(rest) - rest.reduce((n, o) => n + (o.shipping_cents || 0), 0);
  if (!diff) return null;

  const target = rest.find((o) => o.status === 'pending') || rest[rest.length - 1];
  const shipping = Math.max(0, target.shipping_cents + diff);
  const change = shipping - target.shipping_cents;
  getDb().prepare('UPDATE orders SET shipping_cents = ?, total_cents = ? WHERE id = ?')
    .run(shipping, target.unit_price_cents * target.quantity + shipping, target.id);
  const order = getOrderById(target.id);
  const amount = formatAud(Math.abs(change));

  const why = `<@${order.buyer_id}> \`${cancelled.reference_code}\` was cancelled, so the shipping on your parcel changed`;
  if (order.status === 'pending') {
    const details = buyerDetailsFromRow(getBuyer(order.buyer_id));
    await postToTicket(client, order, {
      content: `📦 ${why}: shipping on this order is now **${formatAud(shipping)}**. New total **${formatAud(order.total_cents)}**, details below.`,
      embeds: details ? [buildPaymentEmbed(order, details)] : [],
    });
  } else if (change > 0) {
    await postToTicket(client, order,
      `📦 ${why}: it's **${amount} more**, since the first box costs the most to post. `
      + `Please pay ${amount} the same way as before, with \`${order.reference_code}\` in the description, `
      + 'and post a screenshot here.');
  } else if (change < 0) {
    await postToTicket(client, order, `📦 ${why}: it's **${amount} less**, so we'll refund that.`);
  }
  logToStaff(client, {
    title: 'Parcel shipping changed',
    description: `\`${cancelled.reference_code}\` was cancelled, so \`${order.reference_code}\` now carries `
      + `${formatAud(shipping)} shipping (${change > 0 ? '+' : '-'}${amount}).`
      + (order.status === 'pending' ? '' : ` It was already paid: ${change > 0 ? 'collect the extra' : 'refund the difference'}.`),
    color: 0xf1c40f,
  });
  return { order, change };
}

/** For the ops door and /supplier: is it all set up, and what's waiting. */
export function supplierStatus() {
  const board = supplierBoard();
  const products = getDb().prepare('SELECT name, ship_units FROM products WHERE direct = 1 ORDER BY name').all();
  const pay = supplierPayment();
  return {
    paymentSet: Boolean(pay),
    bankSet: Boolean(pay?.bsb && pay?.account),
    paypalSet: Boolean(paypalLabel(pay)),
    paypalFee: supplierPaypalFee(),
    products,
    toCheck: board.toCheck.length,
    toPost: board.toPost.length,
    postedLast30: board.posted.length,
  };
}
