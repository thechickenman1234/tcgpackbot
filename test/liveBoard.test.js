import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';

/*
 * The live scoreboard on made-up shows, packs, costs and buyers: which show it
 * picks, what counts as unknown, giveaways, the sign-in, and the page itself.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-board-test-'));
Object.assign(process.env, {
  DISCORD_TOKEN: 'x', DISCORD_CLIENT_ID: 'x', DISCORD_GUILD_ID: 'x', CLAIMS_CHANNEL_ID: 'x', STAFF_LOG_CHANNEL_ID: 'x',
  STAFF_ROLE_ID: 'x', PAYID: 'x', FROM_STREET: 'x', FROM_CITY: 'x', FROM_STATE: 'VIC', FROM_POSTCODE: '3000',
  DATABASE_PATH: path.join(tmp, 'bot.sqlite'),
  OPS_SECRET: 'made-up-secret-for-tests',
  RAILWAY_PUBLIC_DOMAIN: 'bot.example',
});

const NOW = Date.parse('2030-01-05T10:00:00Z');
const MIN = 60000;
const HOUR = 60 * MIN;
const at = (msAgo) => new Date(NOW - msAgo).toISOString();

let db;
let live;
let dash;
let setMeta;
let n = 0;

before(async () => {
  const database = await import('../src/db/database.js');
  database.initDatabase();
  db = database.getDb();
  ({ setMeta } = await import('../src/services/metaService.js'));
  live = await import('../src/services/liveBoard.js');
  dash = await import('../src/dashboard/dashboard.js');
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  for (const t of ['whatnot_shows', 'whatnot_orders', 'whatnot_lots', 'whatnot_title_map', 'products', 'bot_meta']) db.exec(`DELETE FROM ${t}`);
});

function addShow(id, status, startedAgo, endedAgo = null) {
  db.prepare('INSERT INTO whatnot_shows (id, title, status, started_at, ended_at, synced_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, `Show ${id}`, status, at(startedAgo), endedAgo == null ? null : at(endedAgo), at(0));
}

/** One sale. `cost` is what the pack cost in cents, or null when nobody has said. Fees are a flat 100. */
function sell(show, title, price, cost, { buyer = 'buyer_a', ago = MIN, status = 'completed', type = 'auction', by = cost == null ? null : 'hand', product = null, qty = 1, fee = 100 } = {}) {
  n += 1;
  const id = String(n).padStart(6, '0');
  db.prepare('INSERT INTO whatnot_orders (id, show_id, status, transaction_type, buyer, created_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, show, status, type, buyer, at(ago), at(0));
  db.prepare(`
    INSERT INTO whatnot_lots (id, order_id, show_id, title, title_key, buyer, quantity, price_cents, fee_cents, product_id, matched_by, cost_cents, profit_cents, created_at, synced_at)
    VALUES (?, ?, ?, ?, lower(?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(`${id}-1`, id, show, title, title.replace(/\s*#\d+$/, ''), buyer, qty, price, fee, product, by, cost, cost == null ? null : price - fee - cost, at(ago), at(0));
}

function addProduct(name, unit, cost) {
  return db.prepare(`
    INSERT INTO products (name, slug, price_cents, quantity_available, active, created_at, updated_at, unit, cost_cents)
    VALUES (?, ?, 0, 0, 0, 'now', 'now', ?, ?)
  `).run(name, name.replace(/ /g, '-'), unit, cost).lastInsertRowid;
}

test('the live show, with packs ranked by profit, buyers and the last 8 sales', () => {
  addShow('old', 'ended', 50 * HOUR, 48 * HOUR);
  sell('old', 'Moon Set pack #1', 9000, 100, { ago: 49 * HOUR });
  addShow('now', 'live', 2 * HOUR);
  sell('now', 'Moon Set pack #1', 2000, 500, { ago: 90 * MIN, buyer: 'buyer_a' });
  sell('now', 'moon set booster pack #2', 1000, 500, { ago: 80 * MIN, buyer: 'buyer_b' });
  sell('now', 'Sun Set pack #3', 300, 700, { ago: 70 * MIN, buyer: 'buyer_b' });
  sell('now', 'Star Set pack #4', 5000, 900, { ago: 60 * MIN, buyer: 'buyer_c' });
  for (let i = 0; i < 5; i++) sell('now', `Sun Set pack #${5 + i}`, 900, 700, { ago: (20 - i) * MIN, buyer: 'buyer_b' });

  const b = live.liveScoreboard(NOW);
  assert.equal(b.show.live, true);
  // Two names for the same pack are one row, best total profit first.
  assert.deepEqual(b.ranked.map((p) => [p.name, p.sold, p.profit, p.each]), [
    ['Star Set pack', 1, 4000, 4000],
    ['moon set booster pack', 2, 1800, 900],
    ['Sun Set pack', 6, 0, 0],
  ]);
  assert.deepEqual(b.losing, []);
  assert.deepEqual(b.totals, { profit: 5800, perHour: 2900, sales: 12800, packs: 9 });
  assert.equal(b.mostSold[0].name, 'Sun Set pack');
  assert.deepEqual(b.buyers, [
    { name: 'buyer_b', packs: 7, spend: 5800 },
    { name: 'buyer_c', packs: 1, spend: 5000 },
    { name: 'buyer_a', packs: 1, spend: 2000 },
  ]);
  assert.equal(b.recent.length, 8);
  assert.deepEqual(b.recent[0], { buyer: 'buyer_b', name: 'Sun Set pack', profit: 100 });
  assert.equal(b.lastSaleAt, at(16 * MIN));
});

test('a pack type that loses money is named', () => {
  addShow('now', 'live', HOUR);
  sell('now', 'Sun Set pack', 300, 700);
  sell('now', 'Moon Set pack', 900, 700);
  const b = live.liveScoreboard(NOW);
  assert.deepEqual(b.losing.map((p) => [p.name, p.profit]), [['Sun Set pack', -500]]);
});

test('no name or no cost is unknown: sold and in sales, never in the profit', () => {
  addShow('now', 'live', HOUR);
  sell('now', 'Moon Set pack', 1000, 400);
  sell('now', 'Moon Set pack', 1200, null);
  sell('now', 'Sun Set pack', 800, null, { ago: 0 });
  sell('now', 'Item on screen #9', 700, 100, { buyer: null, ago: -MIN });
  const b = live.liveScoreboard(NOW);
  assert.equal(b.totals.profit, 500);
  assert.equal(b.totals.sales, 3700);
  assert.equal(b.totals.packs, 4);
  assert.deepEqual(b.unknown, { packs: 3, sales: 2700 });
  const moon = b.ranked.find((p) => p.name === 'Moon Set pack');
  assert.deepEqual([moon.sold, moon.profit, moon.each, moon.unknown], [2, 500, 500, 1]);
  const sun = b.ranked.find((p) => p.name === 'Sun Set pack');
  assert.deepEqual([sun.profit, sun.each], [null, null]);
  assert.deepEqual(b.recent[0], { buyer: null, name: null, profit: null });
  assert.deepEqual(b.losing, []);
});

test('nothing with a cost: profit is unknown, not zero', () => {
  addShow('now', 'live', HOUR);
  sell('now', 'Sun Set pack', 800, null);
  const b = live.liveScoreboard(NOW);
  assert.equal(b.totals.profit, null);
  assert.equal(b.totals.perHour, null);
});

test('a listing that may be one pack never takes a whole box\'s cost', () => {
  const box = addProduct('moon set', 'box', 9000);
  addShow('now', 'live', HOUR);
  sell('now', 'Moon Set', 2500, 9000, { by: 'auto', product: box });
  sell('now', 'Moon Set box', 9900, 9000, { by: 'auto', product: box, ago: 0 });
  let b = live.liveScoreboard(NOW);
  assert.deepEqual(b.recent.map((s) => s.profit), [800, null]);
  assert.deepEqual(b.losing, []);

  // Once the name is matched for real, its cost counts.
  db.prepare("INSERT INTO whatnot_title_map (title_key, title, cost_cents, created_at) VALUES ('moon set', 'Moon Set', 900, 'now')").run();
  db.prepare("UPDATE whatnot_lots SET matched_by = 'map', product_id = NULL, cost_cents = 900, profit_cents = 1500 WHERE title = 'Moon Set'").run();
  b = live.liveScoreboard(NOW);
  assert.deepEqual(b.recent.map((s) => s.profit), [800, 1500]);
});

test('giveaways sit apart from the packs, and their known cost comes off the profit', () => {
  addShow('now', 'live', HOUR);
  sell('now', 'Moon Set pack', 1000, 400);
  sell('now', 'Giveaway', 0, 300, { type: 'giveaway', fee: 0, buyer: 'buyer_z', ago: 0 });
  sell('now', 'Giveaway', 0, null, { type: 'giveaway', fee: 0, buyer: 'buyer_z', ago: 0 });
  const b = live.liveScoreboard(NOW);
  assert.deepEqual(b.giveaways, { count: 2, cost: 300, unknown: 1 });
  assert.equal(b.totals.profit, 200);
  assert.equal(b.totals.packs, 1);
  assert.equal(b.ranked.length, 1);
  assert.equal(b.recent.length, 1);
  assert.deepEqual(b.buyers.map((x) => x.name), ['buyer_a']);
  assert.equal(b.lastSaleAt, at(MIN));
});

test('cancelled and failed sales are left out', () => {
  addShow('now', 'live', HOUR);
  sell('now', 'Moon Set pack', 1000, 400);
  sell('now', 'Moon Set pack', 5000, 400, { status: 'cancelled' });
  sell('now', 'Moon Set pack', 5000, 400, { status: 'failed' });
  assert.equal(live.liveScoreboard(NOW).totals.sales, 1000);
});

test('a show stuck on live never hides the real one', () => {
  addShow('stuck', 'live', 8 * HOUR);
  addShow('real', 'ended', 4 * HOUR, 2 * HOUR);
  sell('real', 'Moon Set pack', 1000, 400, { ago: 3 * HOUR });
  let b = live.liveScoreboard(NOW);
  assert.equal(b.show.live, false);
  assert.equal(b.totals.packs, 1);
  assert.equal(b.totals.perHour, 250); // $5 over the 2 hours it ran

  // On its own it still drops off after 12 hours, and an empty newer show doesn't win.
  addShow('empty', 'ended', HOUR, HOUR / 2);
  b = live.liveScoreboard(NOW + 24 * HOUR);
  assert.equal(b.totals.packs, 1);

  // A real new show takes over at once, before its first sale.
  addShow('tonight', 'live', 10 * MIN);
  b = live.liveScoreboard(NOW);
  assert.deepEqual([b.show.live, b.totals.packs, b.totals.profit, b.lastSaleAt], [true, 0, null, null]);
});

test('says when the bot has stopped hearing from Whatnot', () => {
  assert.equal(live.liveScoreboard(NOW).show, null);
  assert.equal(live.liveScoreboard(NOW).sync.ok, false);
  setMeta('whatnot_sync', JSON.stringify({ at: at(3 * MIN), errors: [] }));
  assert.equal(live.liveScoreboard(NOW).sync.ok, true);
  setMeta('whatnot_sync', JSON.stringify({ at: at(3 * MIN), errors: ['orders: said 401'] }));
  assert.equal(live.liveScoreboard(NOW).sync.ok, false);
  setMeta('whatnot_sync', JSON.stringify({ at: at(3 * MIN), errors: ['report: said 500'] }));
  assert.equal(live.liveScoreboard(NOW).sync.ok, true);
  setMeta('whatnot_sync', JSON.stringify({ at: at(40 * MIN), errors: [] }));
  assert.equal(live.liveScoreboard(NOW).sync.ok, false);
});

// ---------------------------------------------------------------- the door

async function get(url, cookie = null) {
  const req = Object.assign(Readable.from([]), { method: 'GET', url, headers: cookie ? { cookie } : {} });
  const res = { status: null, headers: {}, body: '', writeHead(s, h) { this.status = s; this.headers = h || {}; }, end(b) { this.body = b || ''; } };
  await dash.handleDashboard(null, req, res, new URL(url, 'http://ops'));
  return res;
}

test('the page and its numbers need the dashboard sign-in', async () => {
  addShow('now', 'live', HOUR);
  sell('now', 'Moon Set pack', 1000, 400, { buyer: 'buyer_secret' });
  for (const url of ['/dash/live', '/dash/api/live']) {
    const res = await get(url);
    assert.equal(res.status, 401);
    assert.ok(!res.body.includes('buyer_secret'));
  }

  const link = new URL(dash.loginLink('123'));
  const signedIn = await get(link.pathname + link.search);
  assert.equal(signedIn.status, 303);
  const cookie = signedIn.headers['Set-Cookie'].split(';')[0];

  const page = await get('/dash/live', cookie);
  assert.equal(page.status, 200);
  assert.match(page.body, /Best packs by profit/);
  assert.ok(!page.body.includes('buyer_secret'));
  // The page's own script has to at least parse.
  assert.doesNotThrow(() => new Function(page.body.match(/<script>([\s\S]*)<\/script>/)[1]));

  const api = await get('/dash/api/live', cookie);
  assert.equal(api.status, 200);
  assert.equal(JSON.parse(api.body).buyers[0].name, 'buyer_secret');
  assert.equal(api.headers['Cache-Control'], 'no-store');

  // The dashboard itself is where it was.
  assert.equal((await get('/dash', cookie)).status, 200);
  assert.equal((await get('/dash/api/nothing', cookie)).status, 404);
});
