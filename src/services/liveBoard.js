import { getDb } from '../db/database.js';
import { getMeta, setMeta } from './metaService.js';
import { hypeMeter, usualPrices } from './hypeMeter.js';
import { namePacks, packTaps, readNote, roomNow, saveNote } from './roomNotes.js';
import { formatMelbourne } from './scheduleService.js';
import { liveHours } from './whatnotBoard.js';
import { isUnnamed, titleKey } from './whatnotCore.js';

/**
 * The live scoreboard (/dash/live): what's making money on tonight's Whatnot
 * show, from the sales whatnotSync has already brought in. Reads only.
 *
 * A sale with no name or no cost is "unknown": it counts as sold and in the
 * sales total, but never in any profit, so it can't pass for free. Giveaways
 * are kept apart from the packs; the ones with a known cost come off the
 * night's profit. Money is in cents.
 */

const HOUR = 3600000;
// A show Whatnot still calls live after this long is one that never got closed.
const LIVE_MAX_MS = 12 * HOUR;
const MIN_HOURS = 1 / 6;
const SYNC_LATE_MS = 15 * 60000;
const TOP = 5;
const RECENT = 8;
const PACK_CHOICES = 8;
const NOT_DEAD = "COALESCE(o.status, '') NOT IN ('cancelled', 'failed')";
const STARTED = 'COALESCE(s.started_at, s.scheduled_start, s.synced_at)';

/**
 * The show on right now, else the newest show that sold something. Whatnot can
 * leave an abandoned show marked live for days, so a live show only counts if
 * it's the newest one to have started, and started in the last 12 hours.
 */
export function pickShow(now = Date.now()) {
  const db = getDb();
  const newest = db.prepare(`SELECT s.* FROM whatnot_shows s WHERE s.status IN ('live', 'ended') ORDER BY ${STARTED} DESC LIMIT 1`).get();
  if (newest?.status === 'live') {
    const start = Date.parse(newest.started_at || newest.scheduled_start || newest.synced_at);
    if (now - start < LIVE_MAX_MS) return { show: newest, live: true };
  }
  const show = db.prepare(`
    SELECT s.* FROM whatnot_shows s
    JOIN whatnot_lots l ON l.show_id = s.id JOIN whatnot_orders o ON o.id = l.order_id
    WHERE ${NOT_DEAD} AND COALESCE(o.transaction_type, '') <> 'giveaway'
    GROUP BY s.id ORDER BY MAX(l.created_at) DESC LIMIT 1
  `).get();
  return show ? { show, live: false } : null;
}

const LANGUAGE = { japanese: 'jp', jap: 'jp', jpn: 'jp', chinese: 'cn', chi: 'cn', english: 'en', eng: 'en' };
const FILLER = /^(pack|packs|booster|boosters)$/;

/** The same pack under two listing names is one row: "Moon Set pack" and "moon set booster pack". */
function packKey(name) {
  const words = titleKey(name).split(' ').filter((w) => !FILLER.test(w)).map((w) => LANGUAGE[w] || w);
  return [...new Set(words)].sort().join(' ') || titleKey(name);
}

/**
 * The bot matches a listing to a product by name, and most products are whole
 * boxes. If the listing doesn't say so ("Moon Set", not "Moon Set box") it may
 * well be one pack, so that guess isn't trusted here: the cost is unknown
 * until the listing is matched for real (POST /ops/whatnot/match).
 */
function guessed(l) {
  if (l.matched_by !== 'auto') return false;
  const title = new Set(titleKey(l.title).split(' '));
  return !titleKey(l.product_unit || 'box').split(' ').every((w) => title.has(w));
}

/** "Item on screen", "Pack on screen": a listing that doesn't say what it is. */
const onScreen = (title) => isUnnamed(title) || /\bon screen$/.test(titleKey(title));

/**
 * What the hype meter calls the same pack: the product it's matched to if
 * there is one, so a listing renamed between shows still counts, else its
 * name. "Pack on screen" and the like say nothing, so they get none.
 */
function packId(l, name, trusted) {
  if (!name || onScreen(l.title)) return '';
  return trusted && l.product_id != null ? `p${l.product_id}x${l.units ?? 1}` : packKey(name);
}

function readLot(l) {
  const trusted = !guessed(l);
  let name = null;
  if (l.matched_by === 'map' && l.map_title) name = l.map_title;
  else if (l.product_id != null && trusted) name = l.product_display || l.product_name;
  if (!name && !isUnnamed(l.title)) name = String(l.title).replace(/(\s*#\s*\d+)+\s*$/, '').trim();
  const giveaway = l.transaction_type === 'giveaway';
  const known = trusted && l.cost_cents != null && l.profit_cents != null && (giveaway || Boolean(name));
  return {
    name: name || null,
    key: name ? packKey(name) : '',
    show: l.show_id,
    pack: packId(l, name, trusted),
    unnamed: onScreen(l.title),
    buyer: l.buyer || null,
    packs: l.quantity || 1,
    price: l.price_cents || 0,
    profit: known ? l.profit_cents : null,
    giveaway,
    feesReal: Boolean(l.fees_real),
    at: l.created_at,
  };
}

const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);

/** One row per pack type: how many sold, the profit on the ones with a cost, and how many have none. */
function byPack(sold) {
  const groups = new Map();
  for (const l of sold) {
    if (!groups.has(l.key)) groups.set(l.key, []);
    groups.get(l.key).push(l);
  }
  return [...groups.values()].map((lots) => {
    const known = lots.filter((l) => l.profit != null);
    const packs = sum(known, (l) => l.packs);
    const profit = known.length ? sum(known, (l) => l.profit) : null;
    return {
      name: lots[lots.length - 1].name,
      sold: sum(lots, (l) => l.packs),
      profit,
      each: profit == null ? null : Math.round(profit / packs),
      unknown: sum(lots, (l) => l.packs) - packs,
    };
  });
}

function topBuyers(sold) {
  const buyers = new Map();
  for (const l of sold) {
    if (!l.buyer) continue;
    const b = buyers.get(l.buyer) || { name: l.buyer, packs: 0, spend: 0 };
    b.packs += l.packs;
    b.spend += l.price;
    buyers.set(l.buyer, b);
  }
  return [...buyers.values()].sort((a, b) => b.spend - a.spend || b.packs - a.packs).slice(0, TOP);
}

/** Hours on air: start to now while live (from the first sale if that came before the booked time), else as the show board counts them. */
function hoursOnAir(show, live, lots, now) {
  if (!live) return liveHours(show, lots.map((l) => ({ created_at: l.at })), now);
  const starts = [show.started_at || show.scheduled_start, lots[0]?.at].map((t) => Date.parse(t || '')).filter(Number.isFinite);
  return starts.length ? (now - Math.min(...starts)) / HOUR : null;
}

/** When the bot last read Whatnot, and whether reading the sales went wrong (a late fee report doesn't matter here). */
function syncState(now) {
  let last = null;
  try {
    last = JSON.parse(getMeta('whatnot_sync') || 'null');
  } catch {
    last = null;
  }
  const at = last?.at || null;
  const failed = (last?.errors || []).some((e) => /^(orders|shows):/.test(e));
  return { at, ok: Boolean(at) && !failed && now - Date.parse(at) < SYNC_LATE_MS };
}

const LOTS_SQL = `
  SELECT l.*, o.transaction_type, p.name AS product_name, p.display_name AS product_display, p.unit AS product_unit, m.title AS map_title
  FROM whatnot_lots l
  JOIN whatnot_orders o ON o.id = l.order_id
  LEFT JOIN products p ON p.id = l.product_id
  LEFT JOIN whatnot_title_map m ON m.title_key = l.title_key`;

/** A sale as the hype meter wants it: the price of one pack. */
const forMeter = (l) => ({ key: l.pack, price: l.price / l.packs, total: l.price, profit: l.profit, buyer: l.buyer, at: l.at });

/** Usual prices typed in for packs no past show has a price for, kept in the bot's own database by listing name: { key: { title, cents } }. */
export function typedUsual() {
  try {
    return JSON.parse(getMeta('whatnot_usual') || '{}') || {};
  } catch {
    return {};
  }
}

/** Saves one, or forgets it when cents is null. */
export function saveUsual(title, cents) {
  if (isUnnamed(title)) return false;
  const all = typedUsual();
  if (cents == null) delete all[packKey(title)];
  else all[packKey(title)] = { title, cents };
  setMeta('whatnot_usual', JSON.stringify(all));
  return true;
}

const pastSales = (showId, before) => getDb().prepare(`${LOTS_SQL} WHERE l.show_id <> ? AND l.created_at < ? AND ${NOT_DEAD} ORDER BY l.created_at, l.id`)
  .all(showId, before).map(readLot).filter((l) => !l.giveaway);

/** The packs the hosts can tap: the last ones sold under a real name, tonight's first. */
function packChoices(sold, past) {
  const seen = new Map();
  for (const l of [...past, ...sold].reverse()) if (l.pack && l.name && !seen.has(l.pack)) seen.set(l.pack, l.name);
  return [...seen].slice(0, PACK_CHOICES).map(([id, name]) => ({ id, name }));
}

function room(show, live, sold, now) {
  if (!live) return null;
  const at = new Date(now).toISOString();
  const { pack } = namePacks([...sold, { pack: '', unnamed: true, at }], packTaps()[show.id]).pop();
  return { ...roomNow(show.id, now), pack: pack || null, packs: packChoices(sold, pastSales(show.id, at)) };
}

/** A tap from the live page. Only while a show is on. */
export function tapNote(kind, value, now = Date.now()) {
  const board = liveScoreboard(now);
  if (!board.show?.live) return { status: 409, error: 'No show is live right now.' };
  const clean = readNote(String(kind || ''), value, board.room.packs);
  if (clean == null) return { status: 400, error: 'That didn\'t make sense. Try again.' };
  saveNote(pickShow(now).show.id, kind, clean, now);
  return { text: 'Saved.' };
}

/** The hype meter, only while on air. What's "usual" comes from shows before this one. */
function meter(show, live, sold, now) {
  if (!live) return null;
  const from = sold[0]?.at || new Date(now).toISOString();
  const taps = packTaps();
  const nights = new Map();
  for (const l of pastSales(show.id, from)) nights.set(l.show, [...(nights.get(l.show) || []), l]);
  const past = [...nights].flatMap(([id, lots]) => namePacks(lots, taps[id]));
  const tonight = namePacks(sold, taps[show.id]);
  const byName = typedUsual();
  const typed = {};
  for (const l of [...past, ...sold]) if (l.pack && byName[l.key]) typed[l.pack] = byName[l.key].cents;
  return hypeMeter(tonight.map(forMeter), usualPrices(past.map(forMeter), typed), now);
}

export function liveScoreboard(now = Date.now()) {
  const picked = pickShow(now);
  const base = { now: new Date(now).toISOString(), sync: syncState(now) };
  if (!picked) return { ...base, show: null };
  const { show, live } = picked;

  const lots = getDb().prepare(`${LOTS_SQL} WHERE l.show_id = ? AND ${NOT_DEAD} ORDER BY l.created_at, l.id`)
    .all(show.id).map(readLot);
  const sold = lots.filter((l) => !l.giveaway);
  const gifts = lots.filter((l) => l.giveaway);
  const known = sold.filter((l) => l.profit != null);
  const unknown = sold.filter((l) => l.profit == null);
  const knownGifts = gifts.filter((l) => l.profit != null);

  // A giveaway's profit is minus what it cost: the pack, plus any postage and fees.
  const giftCost = 0 - sum(knownGifts, (l) => l.profit);
  const profit = known.length ? sum(known, (l) => l.profit) - giftCost : null;
  const hours = hoursOnAir(show, live, lots, now);
  const packs = byPack(sold);

  return {
    ...base,
    show: { live, startText: formatMelbourne(show.started_at || show.scheduled_start || lots[0]?.at || show.synced_at) },
    lastSaleAt: sold[sold.length - 1]?.at || null,
    hype: meter(show, live, sold, now),
    room: room(show, live, sold, now),
    totals: {
      profit,
      perHour: profit != null && hours >= MIN_HOURS ? Math.round(profit / hours) : null,
      sales: sum(sold, (l) => l.price),
      packs: sum(sold, (l) => l.packs),
    },
    unknown: { packs: sum(unknown, (l) => l.packs), sales: sum(unknown, (l) => l.price) },
    giveaways: {
      count: sum(gifts, (l) => l.packs),
      cost: knownGifts.length ? giftCost : null,
      unknown: sum(gifts, (l) => l.packs) - sum(knownGifts, (l) => l.packs),
    },
    feesFinal: known.every((l) => l.feesReal),
    ranked: [...packs].sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity) || b.sold - a.sold),
    losing: packs.filter((p) => p.profit < 0).sort((a, b) => a.profit - b.profit),
    mostSold: packs.filter((p) => p.name).sort((a, b) => b.sold - a.sold).slice(0, TOP),
    buyers: topBuyers(sold),
    recent: sold.slice(-RECENT).reverse().map((l) => ({ buyer: l.buyer, name: l.name, profit: l.profit })),
  };
}
