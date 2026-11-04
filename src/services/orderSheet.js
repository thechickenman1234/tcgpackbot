import { EmbedBuilder } from 'discord.js';
import { config } from '../config.js';
import { getDb } from '../db/database.js';
import { getMeta, setMeta } from './metaService.js';
import { getProductById } from './productService.js';
import { money } from './profitService.js';
import { logToStaff } from './staffLog.js';
import { createStockBatch } from './stockTracker.js';
import { postStockCard } from '../handlers/stockCard.js';

/**
 * The supplier order for a sale night, so nobody counts tickets:
 *
 *   claims close   what was claimed, what's paid so far and what's still
 *                  to pay. Not an order yet: unpaid claims can still drop out.
 *   the final      once late claims have shut and every claim has paid or
 *                  run out of time: exactly what was paid, what it costs,
 *                  and a message for each supplier, ready to copy. It pings
 *                  staff, since it's the one to act on.
 *
 * A product the supplier posts himself (direct) needs no order: its lines
 * say what buyers paid him and the commission that's ours.
 *
 * Both go in the staff log, and /ordersheet shows the latest night, live,
 * any time. The first one also starts the night's stock tracker, with its
 * card. The nights are kept in bot_meta, not a table of their own: only the
 * last few matter, and only until their final has gone out.
 */

const KEY = 'order_sheets';
const KEEP = 10;
const HOUR = 3600000;
// A sale that ends twice in one night (sold out at 9pm, then its scheduled
// close at midnight) is still one night.
const SAME_NIGHT = 12 * HOUR;
// Without a scheduled sale to say when it opened, count back this far.
const FALLBACK_LOOKBACK = 18 * HOUR;
// A payment screenshot nobody has checked holds the final up to this long
// after its deadline; staff are pinged about it at the deadline.
const HELD_WAIT = 6 * HOUR;
// However stuck a night gets (deadlines pushed back, the deadline job down),
// its final goes out this long after the last deadline a late claim could have.
const GIVE_UP = 12 * HOUR;
const LANGUAGE = /^(japanese|chinese|english|korean|thai)\s+/i;

function loadSheets() {
  try {
    return JSON.parse(getMeta(KEY) || '[]');
  } catch {
    return [];
  }
}

function saveSheets(sheets) {
  setMeta(KEY, JSON.stringify(sheets.slice(-KEEP)));
}

const notTests = (ex) => (ex.length ? `AND buyer_id NOT IN (${ex.map(() => '?').join(', ')})` : '');

/** When the same product's next sale opened after this night closed: its claims belong to that night. */
function nextSaleAt(productId, afterIso) {
  if (!afterIso) return null;
  const sales = getDb().prepare(`
    SELECT product_ids, COALESCE(opened_at, start_at) AS at FROM scheduled_sales
    WHERE status IN ('open', 'closed') AND COALESCE(opened_at, start_at) > ?
    ORDER BY at
  `).all(afterIso);
  for (const sale of sales) {
    try {
      if (JSON.parse(sale.product_ids).map(Number).includes(Number(productId))) return sale.at;
    } catch {
      // A sale whose products can't be read isn't this one.
    }
  }
  return null;
}

/** The numbers for one night, read fresh from the orders. */
export function orderSheet({ productIds, sinceIso, closedAt = null }) {
  const ex = config.profitExcludeBuyerIds;
  // Claim-sale orders only: a wholesale sale logged by hand left with stock
  // that was already here.
  const stmt = getDb().prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status != 'cancelled' THEN quantity END), 0) AS claimed,
      COALESCE(SUM(CASE WHEN status NOT IN ('pending', 'cancelled') THEN quantity END), 0) AS paid,
      COALESCE(SUM(CASE WHEN status = 'pending' AND proof_at IS NOT NULL THEN quantity END), 0) AS proof,
      COALESCE(SUM(CASE WHEN status = 'cancelled' THEN quantity END), 0) AS dropped,
      COALESCE(SUM(CASE WHEN status != 'cancelled' AND source = 'late' THEN quantity END), 0) AS late,
      COUNT(DISTINCT CASE WHEN status != 'cancelled' THEN buyer_id END) AS buyers,
      COUNT(DISTINCT CASE WHEN status NOT IN ('pending', 'cancelled') THEN buyer_id END) AS paidBuyers,
      COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total_cents - shipping_cents END), 0) AS sales,
      COALESCE(SUM(CASE WHEN status NOT IN ('pending', 'cancelled') THEN total_cents - shipping_cents END), 0) AS paidSales,
      COALESCE(SUM(CASE WHEN status NOT IN ('pending', 'cancelled') THEN shipping_cents END), 0) AS paidShipping
    FROM orders
    WHERE product_id = ? AND claimed_at >= ? AND (? IS NULL OR claimed_at < ?)
      AND source IN ('claim', 'late') ${notTests(ex)}
  `);
  const now = new Date().toISOString();

  const items = productIds.map((id) => getProductById(id)).filter(Boolean).map((p) => {
    const until = nextSaleAt(p.id, closedAt);
    const r = stmt.get(p.id, sinceIso, until, until, ...ex);
    const direct = Boolean(p.direct);
    return {
      product: p.name,
      display: p.display_name || `${p.name} ${p.unit || 'box'}`,
      direct,
      ...r,
      toPay: r.claimed - r.paid,
      // Exactly what's paid: no spares, nothing for claims that may never pay.
      order: direct ? 0 : r.paid,
      cost: p.cost_cents,
      costActual: Boolean(p.cost_actual),
      orderCost: direct || p.cost_cents == null ? null : r.paid * p.cost_cents,
      // Boxes he posts himself: what buyers paid over his box price is ours.
      commission: direct && p.cost_cents != null ? r.paidSales - r.paid * p.cost_cents : null,
      lateUntil: p.late_until && p.late_until > now && p.quantity_available > 0 ? p.late_until : null,
    };
  });

  const sum = (xs, key) => xs.reduce((n, i) => n + (i[key] || 0), 0);
  const costed = items.filter((i) => !i.direct && i.cost != null);
  const sales = sum(costed, 'sales');
  const stock = costed.reduce((n, i) => n + i.claimed * i.cost, 0);
  const paidSales = sum(costed, 'paidSales');
  const paidStock = costed.reduce((n, i) => n + i.paid * i.cost, 0);
  return {
    items,
    claimed: sum(items, 'claimed'),
    paid: sum(items, 'paid'),
    toPay: sum(items, 'toPay'),
    dropped: sum(items, 'dropped'),
    sales,
    stock,
    profit: sales - stock,
    paidSales,
    paidStock,
    paidProfit: paidSales - paidStock,
    orderCost: sum(costed, 'orderCost'),
    commission: sum(items.filter((i) => i.direct), 'commission'),
    uncosted: items.filter((i) => i.cost == null && i.claimed).map((i) => i.product),
  };
}

/** The night's claims still waiting on a payment, soonest deadline first. */
function pendingFor(entry) {
  const ex = config.profitExcludeBuyerIds;
  const stmt = getDb().prepare(`
    SELECT id, reference_code, product_name, quantity, proof_at, payment_deadline_at FROM orders
    WHERE product_id = ? AND claimed_at >= ? AND (? IS NULL OR claimed_at < ?)
      AND source IN ('claim', 'late') AND status = 'pending' ${notTests(ex)}
  `);
  return entry.ids
    .flatMap((id) => {
      const until = nextSaleAt(id, entry.closedAt);
      return stmt.all(id, entry.sinceIso, until, until, ...ex);
    })
    .sort((a, b) => a.payment_deadline_at.localeCompare(b.payment_deadline_at));
}

/** What still keeps a night's count from being final: late claims, unpaid claims, unchecked screenshots. */
export function stillOpen(entry, now = new Date()) {
  const iso = now.toISOString();
  const lateUntil = entry.ids.map((id) => getProductById(id)).filter(Boolean)
    .map((p) => (p.late_until && p.late_until > iso && p.quantity_available > 0 ? p.late_until : null))
    .filter(Boolean).sort().at(-1) || null;
  const pending = pendingFor(entry);
  return { lateUntil, unpaid: pending.filter((o) => !o.proof_at), held: pending.filter((o) => o.proof_at) };
}

/**
 * The final goes out once late claims have shut and nobody is left to pay:
 * every claim has paid or been cancelled at its deadline. A screenshot
 * staff haven't checked holds it up to HELD_WAIT past its deadline, and
 * nothing holds it past GIVE_UP.
 */
export function finalDue(entry, now = new Date()) {
  const t = now.getTime();
  const latest = Date.parse(entry.closedAt) + (config.lateWindowHours + config.paymentDeadlineHours) * HOUR + GIVE_UP;
  if (t >= latest) return true;
  const open = stillOpen(entry, now);
  if (open.lateUntil || open.unpaid.length) return false;
  return open.held.every((o) => t >= Date.parse(o.payment_deadline_at) + HELD_WAIT);
}

/** By when the final should be out, for the first sheet to say. */
function finalBy(open) {
  if (open.lateUntil) return Date.parse(open.lateUntil) + config.paymentDeadlineHours * HOUR;
  const deadlines = [...open.unpaid, ...open.held].map((o) => Date.parse(o.payment_deadline_at));
  return deadlines.length ? Math.max(...deadlines) : null;
}

/** One message per supplier, told apart by the language the product is in. */
export function supplierMessages(items) {
  const groups = new Map();
  for (const item of items.filter((i) => i.order > 0)) {
    const m = item.display.match(LANGUAGE);
    const language = m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : '';
    const name = m ? item.display.slice(m[0].length) : item.display;
    if (!groups.has(language)) groups.set(language, []);
    groups.get(language).push(`• ${item.order} x ${name}`);
  }
  return [...groups].map(([language, lines]) => ({
    language,
    text: [
      'Hi! We\'d like to order:',
      ...lines,
      'Please send the total and payment details, and ship it to the usual address. Thank you!',
    ].join('\n'),
  }));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const stamp = (iso, style = 'f') => `<t:${Math.floor(Date.parse(iso) / 1000)}:${style}>`;
const costNote = (i) => `${money(i.cost)} each, ${i.costActual ? 'real cost' : 'estimate'}`;

export function sheetTitle(sheet, { final = false } = {}) {
  const names = sheet.items.map((i) => i.product).join(' / ');
  return `📦 ${final ? 'Final order sheet' : 'Order sheet'}: ${names}`.slice(0, 250);
}

/** One product when claims close: where the claims are up to. */
function closeLines(i) {
  const proof = i.proof ? ` (${i.proof} with a payment screenshot)` : '';
  const claims = `Claimed **${i.claimed}** by ${plural(i.buyers, 'buyer')}${i.late ? ` (${i.late} late)` : ''}: `
    + `${i.paid} paid, ${i.toPay} to pay${proof}`;
  if (i.direct) return [claims, 'The supplier posts these himself: nothing to order.'];
  return [claims, i.cost == null ? `No cost set yet, \`/cost ${i.product}\`` : costNote(i)];
}

/** One product in the final: exactly what was paid, and what didn't make it. */
function finalLines(i) {
  const lines = [];
  if (i.direct) {
    lines.push(i.paid
      ? `**${i.paid} paid** in ${plural(i.paidBuyers, 'parcel')}. Buyers paid him **${money(i.paidSales + i.paidShipping)}** `
        + `(${money(i.paidShipping)} of it shipping)`
      : 'Nothing paid.');
    if (i.paid) {
      lines.push(i.commission == null
        ? `Your commission: no cost set, \`/cost ${i.product}\` with his box price`
        : `Your commission: **${money(i.commission)}**`);
    }
  } else if (!i.paid) {
    lines.push('Nothing paid, nothing to order.');
  } else {
    lines.push(`Order **${i.paid}**: paid by ${plural(i.paidBuyers, 'buyer')}`
      + (i.cost == null ? ` · no cost set yet, \`/cost ${i.product}\`` : ` · ${costNote(i)} · **${money(i.orderCost)}**`));
  }
  if (i.dropped) lines.push(`${i.dropped} more ${i.dropped === 1 ? 'was' : 'were'} claimed but never paid, so cancelled.`);
  return lines;
}

export function sheetText(sheet, { final = false, open = null } = {}) {
  const lines = [];
  for (const i of sheet.items) {
    lines.push(`**${i.display}**`);
    if (!i.claimed && !i.dropped) {
      lines.push('Nothing claimed.', '');
      continue;
    }
    lines.push(...(final ? finalLines(i) : closeLines(i)), '');
  }
  if (!sheet.claimed && !sheet.dropped) return lines.join('\n').trim();

  lines.push('**The night**');
  if (final) {
    if (sheet.paidSales) {
      lines.push(
        `Paid claims bring in ${money(sheet.paidSales)}, their stock costs ${money(sheet.paidStock)}`,
        `Profit about **${money(sheet.paidProfit)}** (${((sheet.paidProfit / sheet.paidSales) * 100).toFixed(1)}%) before postage`,
        `The order: **${money(sheet.orderCost)}**`,
      );
    }
    if (sheet.commission) lines.push(`Commission to collect from the supplier: **${money(sheet.commission)}**`);
  } else if (sheet.sales) {
    lines.push(
      `Claims bring in ${money(sheet.sales)}, their stock costs ${money(sheet.stock)}`,
      `Profit about **${money(sheet.profit)}** (${((sheet.profit / sheet.sales) * 100).toFixed(1)}%) before postage, if everyone pays`,
    );
  }
  if (sheet.uncosted.length) lines.push(`Leaves out ${sheet.uncosted.join(', ')}: no cost set.`);

  if (final) {
    // Sent at GIVE_UP or past HELD_WAIT, so these can still change the order.
    const left = open ? [...open.held, ...open.unpaid] : [];
    if (left.length) {
      lines.push('', '**Not counted yet**');
      for (const o of left) {
        lines.push(`• \`${o.reference_code}\` ${o.quantity}x ${o.product_name}: `
          + (o.proof_at ? 'payment screenshot nobody has checked. Press Paid or Not paid on it.' : 'still unpaid.'));
      }
      lines.push('If any of them pay, order that many more.');
    }
    for (const m of supplierMessages(sheet.items)) {
      lines.push('', `**Message for the ${m.language ? `${m.language} ` : ''}supplier**`, '```', m.text, '```');
    }
    if (sheet.items.some((i) => i.order > 0)) lines.push('Already have some in hand or on the way? Take them off before sending.');
  } else if (open && sheet.items.some((i) => !i.direct && i.claimed)) {
    const by = finalBy(open);
    lines.push('', open.lateUntil
      ? `⏳ **Don't order yet.** Late claims are open until ${stamp(open.lateUntil)} at +${config.lateMarkupPercent}%. `
        + `The exact paid count posts here once the last of them has paid or run out of time${by ? `, by ${stamp(new Date(by).toISOString())} at the latest` : ''}.`
      : '⏳ **Don\'t order yet.** Unpaid claims can still drop out. The exact paid count posts here once every claim '
        + `has paid or run out of time${by ? `, ${stamp(new Date(by).toISOString(), 'R')}` : ''}.`);
  }
  return lines.join('\n').trim();
}

/** The ping on the final: it's the one to act on, so it should reach his phone. */
function finalPing(sheet) {
  const own = sheet.items.filter((i) => !i.direct && i.order > 0);
  const direct = sheet.items.filter((i) => i.direct && i.paid > 0);
  const parts = [];
  if (own.length) parts.push(`Order exactly ${own.map((i) => `${i.order} ${i.product}`).join(', ')}.`);
  if (direct.length) {
    parts.push(`The supplier posts ${direct.map((i) => `${i.paid} ${i.product}`).join(', ')}`
      + (sheet.commission ? `, your commission ${money(sheet.commission)}.` : '.'));
  }
  if (!parts.length) parts.push('Nothing was paid, so nothing to order.');
  return `<@&${config.staffRoleId}> 📦 Every payment deadline for **${sheet.items.map((i) => i.product).join(' / ')}** `
    + `is over. ${parts.join(' ')}`;
}

function sheetFor(entry) {
  return orderSheet({ productIds: entry.ids, sinceIso: entry.sinceIso, closedAt: entry.closedAt });
}

async function send(client, entry, final, now = new Date()) {
  const sheet = sheetFor(entry);
  if (final && !sheet.claimed && !sheet.dropped) return;
  const open = stillOpen(entry, now);
  const embed = {
    title: sheetTitle(sheet, { final }),
    description: sheetText(sheet, { final, open }).slice(0, 4000),
    color: final ? 0x27ae60 : 0x3498db,
  };
  if (!final) {
    await logToStaff(client, embed);
    return;
  }
  try {
    const channel = await client.channels.fetch(config.staffLogChannelId);
    if (!channel?.isTextBased()) return;
    await channel.send({
      content: finalPing(sheet),
      embeds: [new EmbedBuilder().setTitle(embed.title).setDescription(embed.description).setColor(embed.color).setTimestamp()],
      allowedMentions: { roles: [config.staffRoleId] },
    });
  } catch (err) {
    console.error('Final order sheet failed to post:', err);
  }
}

/**
 * Called when claims close. Every product the sale had counts, so one that
 * sold out at 9pm is still on the midnight sheet. A night only gets one.
 * A night already settled (everyone paid, no late window) gets its final
 * straight away instead.
 */
export async function postOrderSheet(client, { productIds, sinceIso = null, now = new Date() }) {
  const ids = [...new Set(productIds.map(Number))].filter(Boolean).sort((a, b) => a - b);
  if (!ids.length) return null;

  const sheets = loadSheets();
  const key = ids.join(',');
  if (sheets.some((s) => s.ids.join(',') === key && now - Date.parse(s.closedAt) < SAME_NIGHT)) return null;

  const entry = {
    ids,
    sinceIso: sinceIso || new Date(now - FALLBACK_LOOKBACK).toISOString(),
    closedAt: now.toISOString(),
    finalPostedAt: null,
  };
  const final = finalDue(entry, now);
  if (final) entry.finalPostedAt = now.toISOString();
  sheets.push(entry);
  saveSheets(sheets);
  await send(client, entry, final, now);
  // A product the supplier posts himself has no stock of ours to follow.
  const batch = createStockBatch({ productIds: ids, sinceIso: entry.sinceIso, closedAt: entry.closedAt });
  if (batch) await postStockCard(client, batch);
  return entry;
}

/** The night that closed last, with its numbers as they are now. */
export function latestOrderSheet(now = new Date()) {
  const entry = loadSheets().at(-1);
  if (!entry) return null;
  const sheet = sheetFor(entry);
  const final = Boolean(entry.finalPostedAt);
  const open = stillOpen(entry, now);
  return { entry, sheet, final, title: sheetTitle(sheet, { final }), text: sheetText(sheet, { final, open }) };
}

export async function runFinalOrderSheets(client, now = new Date()) {
  const sheets = loadSheets();
  const due = sheets.filter((s) => !s.finalPostedAt && finalDue(s, now));
  if (!due.length) return;
  // Stored before posting, so a restart or a failed post can never send it twice.
  for (const s of due) s.finalPostedAt = now.toISOString();
  saveSheets(sheets);
  for (const s of due) await send(client, s, true, now);
}

export function startOrderSheetJob(client, intervalMs = 5 * 60000) {
  return setInterval(() => {
    runFinalOrderSheets(client).catch((err) => console.error('Order sheet job failed:', err));
  }, intervalMs);
}
