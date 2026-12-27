/**
 * The hype meter at the top of the live scoreboard: how keen buyers are right
 * now, as one needle from cold to hot.
 *
 * The needle is one thing only: what the last five packs sold for against what
 * each of those packs usually sells for (the middle one of the five, so one
 * odd sale can't swing it). It says how the last few went, not what the next
 * one will do. Chat speed, number of buyers, money a minute, winning streaks
 * and hits left in the box were tried on past shows. There wasn't enough data
 * to show that any of them help, so they don't move it. A few are shown under
 * the needle as plain facts.
 *
 * Pure sums on a list of sales, oldest first: { key, price, total, profit, buyer, at },
 * where price is for one pack and total is the whole sale.
 * Money is in cents. No database, no clock of its own.
 */

const LOOK_BACK = 5;
const NEED = 3;
const USUAL_MIN = 3;
const TONIGHT_MIN = 2;
const STRETCH = 0.45;
const OLD_MS = 12 * 60000;
// Going in and coming out sit at different points, so it doesn't flicker.
const HOT_IN = 65;
const HOT_OUT = 58;
const COLD_IN = 35;
const COLD_OUT = 42;

export function middle(list) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * What each pack usually goes for: the middle price over past shows, for packs
 * sold at least three times. A `typed` price (key to cents) wins over that.
 */
export function usualPrices(past, typed = {}) {
  const groups = new Map();
  for (const l of past) {
    if (!l.key || !(l.price > 0)) continue;
    if (!groups.has(l.key)) groups.set(l.key, []);
    groups.get(l.key).push(l.price);
  }
  const usual = new Map([...groups].filter(([, p]) => p.length >= USUAL_MIN).map(([k, p]) => [k, middle(p)]));
  for (const [k, cents] of Object.entries(typed)) usual.set(k, cents);
  return usual;
}

/** Each sale as "how far off usual", or null when nobody knows what's usual. Only ever looks at sales before it. */
export function offUsual(sold, usual) {
  const tonight = new Map();
  return sold.map((l) => {
    if (!l.key || !(l.price > 0)) return null;
    const seen = tonight.get(l.key) || [];
    const normal = usual.get(l.key) ?? (seen.length >= TONIGHT_MIN ? middle(seen) : null);
    tonight.set(l.key, [...seen, l.price]);
    return normal ? Math.log(l.price / normal) : null;
  });
}

function needleAt(rated) {
  if (rated.length < NEED) return null;
  return Math.round(50 + 50 * Math.tanh(middle(rated.slice(-LOOK_BACK)) / STRETCH));
}

function nextZone(zone, needle) {
  if (needle == null) return null;
  if (needle >= HOT_IN || (zone === 'hot' && needle >= HOT_OUT)) return 'hot';
  if (needle <= COLD_IN || (zone === 'cold' && needle <= COLD_OUT)) return 'cold';
  return 'warm';
}

/** Someone who won at least three of the last five. */
function onRoll(last) {
  const wins = new Map();
  for (const l of last) if (l.buyer) wins.set(l.buyer, (wins.get(l.buyer) || 0) + 1);
  const [name, count] = [...wins].sort((a, b) => b[1] - a[1])[0] || [];
  return count >= 3 ? { name, count, of: last.length } : null;
}

/** How many of these buyers hadn't won anything earlier tonight. */
function firstTimers(sold, recent) {
  const before = new Set(sold.slice(0, sold.length - recent.length).map((l) => l.buyer));
  return new Set(recent.map((l) => l.buyer).filter((b) => b && !before.has(b))).size;
}

export function hypeMeter(sold, usual, now) {
  const rates = offUsual(sold, usual);
  const rated = [];
  let zone = null;
  let needle = null;
  for (const r of rates) {
    if (r == null) continue;
    rated.push(r);
    needle = needleAt(rated);
    zone = nextZone(zone, needle);
  }
  const last = sold.slice(-LOOK_BACK);
  const lastPriced = rates.findLastIndex((r) => r != null);
  const lastAt = Date.parse(sold[lastPriced]?.at || '');
  const profits = last.map((l) => l.profit);
  const recent = sold.slice(-2 * LOOK_BACK);
  const noUsual = rates.slice(-LOOK_BACK).filter((r) => r == null).length;
  return {
    needle,
    zone,
    need: needle == null ? NEED - rated.length : 0,
    // Too long since a sale, or most of the last few couldn't be priced: don't trust it.
    old: needle != null && !(now - lastAt < OLD_MS),
    thin: needle != null && noUsual > LOOK_BACK / 2,
    noUsual,
    last: last.length,
    sales: last.reduce((n, l) => n + (l.total ?? l.price), 0),
    profit: profits.length && profits.every((p) => p != null) ? profits.reduce((n, p) => n + p, 0) : null,
    people: new Set(recent.map((l) => l.buyer).filter(Boolean)).size,
    peopleOf: recent.length,
    fresh: sold.length > recent.length ? firstTimers(sold, recent) : null,
    roll: onRoll(last),
  };
}
