import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';

/*
 * The whole Whatnot path against a fake Whatnot and a throwaway database:
 * orders and their lots in, shows and stats, profit by the fee model, a
 * saved title match and a lot set by hand, the real fees from the report,
 * the boards, the webhook door, and the paging stop on a later sync.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whatnot-test-'));
const SECRET = 'wn_wh_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA='; // the docs' example secret
Object.assign(process.env, {
  DISCORD_TOKEN: 'x', DISCORD_CLIENT_ID: 'x', DISCORD_GUILD_ID: 'x', CLAIMS_CHANNEL_ID: 'x', STAFF_LOG_CHANNEL_ID: 'x',
  STAFF_ROLE_ID: 'x', PAYID: 'x', FROM_STREET: 'x', FROM_CITY: 'x', FROM_STATE: 'VIC', FROM_POSTCODE: '3000',
  DATABASE_PATH: path.join(tmp, 'bot.sqlite'),
  WHATNOT_TOKEN: 'fake-token-for-tests',
  WHATNOT_WEBHOOK_SECRET: SECRET,
});

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/whatnot/${name}`, import.meta.url), 'utf8');
const json = (name) => JSON.parse(fixture(name));
const S1 = '0b6f3c1e-8a52-4d2e-9f7a-3c5d1e2f4a6b';
const S0 = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

let db;
let sync;
let board;
let setProductCost;
let handleWhatnotHook;
let calls = [];
let ordersFirstPage = json('orders-page-1.json');
let reportStatus = 'pending';

/** A fake Whatnot: answers each call from the fixtures and notes what was asked. */
async function fakeFetch(url, opts = {}) {
  const u = new URL(url);
  const p = u.pathname.replace('/seller-api/rest/v2', '');
  const q = Object.fromEntries(u.searchParams);
  calls.push({ method: opts.method, path: p, query: q, auth: opts.headers?.Authorization || null, host: u.host });
  const ok = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
  if (u.host === 'files.example') return ok(fixture('report.csv'));
  if (p === '/orders') return ok(q.cursor === 'cursor-page-2' ? json('orders-page-2.json') : ordersFirstPage);
  const items = p.match(/^\/orders\/(\d+)\/items$/);
  if (items) return ok({ data: json('order-items.json')[items[1]] || [], next_cursor: null });
  if (p === '/shows') return ok(q.status === 'ended' ? json('shows-ended.json') : { data: [], next_cursor: null });
  const stats = p.match(/^\/analytics\/shows\/(.+)$/);
  if (stats) return ok(json('analytics.json')[stats[1]]);
  if (p === '/reports' && opts.method === 'POST') return ok({ id: 'rep-1', status: 'pending', report_url: null, report_parameters: JSON.parse(opts.body).report_parameters });
  if (p === '/reports/rep-1') return ok({ id: 'rep-1', status: reportStatus, report_url: reportStatus === 'completed' ? 'https://files.example/report.csv?sig=abc' : null });
  return { ok: false, status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ type: 'endpoint-not-found', status: 404 }) };
}

before(async () => {
  const database = await import('../src/db/database.js');
  database.initDatabase();
  db = database.getDb();
  ({ setProductCost } = await import('../src/services/productService.js'));
  const service = await import('../src/services/whatnotService.js');
  service.setWhatnotTestHooks({ fetch: fakeFetch, gapMs: 0, sleep: async () => {} });
  sync = await import('../src/services/whatnotSync.js');
  board = await import('../src/services/whatnotBoard.js');
  ({ handleWhatnotHook } = await import('../src/ops/whatnotDoors.js'));

  const add = db.prepare(`
    INSERT INTO products (name, slug, price_cents, quantity_available, active, created_at, updated_at, display_name, unit, cost_cents)
    VALUES (?, ?, 0, 0, 0, 'now', 'now', ?, ?, ?)
  `);
  add.run('coin set', 'coin-set', '30th coin set', 'coin set', 1816);
  add.run('30th bb w3', '30th-bb-w3', 'Chinese 30th booster box', 'box', 9236);
  add.run('pika box', 'pika-box', null, 'box', 2922);
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const lot = (id) => db.prepare('SELECT * FROM whatnot_lots WHERE id = ?').get(id);
const NOW = new Date('2026-12-15T00:00:00Z');

test('first sync: every order, its lots, the shows and their stats', async () => {
  const orders = await sync.syncOrders({ now: NOW });
  assert.equal(orders.read, 7);
  assert.equal(orders.lots, 7);
  assert.equal(calls.filter((c) => c.path === '/orders').length, 2);
  // The token goes in the header and nowhere else.
  assert.ok(calls.every((c) => c.auth === 'Bearer fake-token-for-tests'));
  assert.ok(calls.every((c) => !JSON.stringify(c.query).includes('fake-token')));

  const shows = await sync.syncShows({ now: NOW });
  assert.equal(shows.stats, 2);
  const s = db.prepare('SELECT * FROM whatnot_shows WHERE id = ?').get(S1);
  assert.equal(s.started_by, 'hayden');
  assert.equal(s.peak_viewers, 34);
  assert.equal(s.distinct_viewers, 210);
  assert.equal(s.started_at, '2026-12-13T09:02:00.000Z');
  assert.equal(s.analytics_status, 'GENERATED');

  // Usernames only: the display name ("Real Name Not Kept") is nowhere.
  const everything = JSON.stringify([db.prepare('SELECT * FROM whatnot_orders').all(), db.prepare('SELECT * FROM whatnot_lots').all()]);
  assert.ok(!everything.includes('Real Name'));
  assert.equal(lot('2105').buyer, 'pikachu_pete');
  assert.equal(lot('2102').sale_number, 12);
});

test('profit by the fee model, with matching by product name', () => {
  sync.refreshLots(NOW);
  // $25 coin set: fees $3.53 (8% + 2.9% of $31.50 + 30c + GST), cost $18.16.
  assert.equal(lot('2105').product_id, 1);
  assert.equal(lot('2105').matched_by, 'auto');
  assert.equal(lot('2105').fee_cents, 353);
  assert.equal(lot('2105').profit_cents, 2500 - 353 - 1816);
  // Pika box matched by its name; a box title can match a box product.
  assert.equal(lot('2099').product_id, 3);
  assert.equal(lot('2099').profit_cents, 1500 - 233 - 2922);
  // A pack title never takes a box's cost, and "Item on screen" stays unmatched.
  assert.equal(lot('2103').product_id, null);
  assert.equal(lot('2103').profit_cents, null);
  assert.equal(lot('2102').product_id, null);
});

test('a saved title match, and a lot set by hand', () => {
  const saved = sync.saveTitleMatch('Chinese 30th pack', { productId: 2, units: 1 / 20 });
  assert.equal(saved.lots, 1);
  sync.saveTitleMatch('Giveaway - Chinese 30th pack', { productId: 2, units: 1 / 20 });
  assert.equal(lot('2103').matched_by, 'map');
  assert.equal(lot('2103').cost_cents, 462); // $92.36 box / 20
  assert.equal(lot('2103').profit_cents, 900 - 162 - 462);

  const found = sync.findLots({ showId: S1, sale: 12 });
  assert.deepEqual(found.map((l) => l.id), ['2102']);
  const set = sync.setLotByHand('2102', { costCents: 500 });
  assert.equal(set.matched_by, 'hand');
  assert.equal(set.profit_cents, 1200 - 198 - 500);
  // A later sync never undoes a hand match.
  sync.refreshLots(NOW);
  assert.equal(lot('2102').matched_by, 'hand');
  assert.equal(lot('2102').cost_cents, 500);
});

test('a dearer later batch never rewrites old lots (same rule as claim orders)', () => {
  setProductCost(1, 2000);
  sync.refreshLots(NOW);
  assert.equal(lot('2105').unit_cost_cents, 1816);
  assert.equal(lot('2105').cost_cents, 1816);
  setProductCost(1, 1816, { fix: true });
  sync.refreshLots(NOW);
  assert.equal(lot('2105').unit_cost_cents, null);
  assert.equal(lot('2105').cost_cents, 1816);
});

test('real fees from the report replace the model', async () => {
  calls = [];
  const asked = await sync.syncReport({ now: NOW });
  assert.equal(asked.requested, 'rep-1');
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.path, '/reports');
  // Still pending: nothing applied, nothing asked again.
  const waiting = await sync.syncReport({ now: NOW });
  assert.equal(waiting.waiting, 'pending');

  reportStatus = 'completed';
  calls = [];
  const done = await sync.syncReport({ now: NOW });
  assert.equal(done.applied, 3);
  // The file link is presigned: no token goes to it.
  const file = calls.find((c) => c.host === 'files.example');
  assert.equal(file.auth, null);
  assert.equal(sync.reportState().backfilled, true);

  sync.refreshLots(NOW);
  assert.equal(lot('2105').fees_real, 1);
  assert.equal(lot('2105').fee_cents, 353);
  assert.equal(lot('2103').fee_cents, 161);
  assert.equal(lot('2103').postage_cents, 207);
  assert.equal(lot('2103').profit_cents, 900 - 161 - 207 - 462);
  assert.equal(lot('2102').postage_cents, 207);
  assert.equal(lot('2102').profit_cents, 1200 - 198 - 207 - 500);
  assert.equal(JSON.parse(lot('2105').fee_detail).source, 'report');
  // The giveaway wasn't in the report: still on the model.
  assert.equal(lot('2104').fees_real, 0);
});

test('one show: totals, per hour, products, top buyers', () => {
  const b = board.showBoard(S1, { now: NOW.getTime() });
  assert.equal(b.show.host, 'hayden');
  assert.equal(b.show.lots, 3);
  assert.equal(b.show.giveaways, 1);
  assert.equal(b.cancelled, 1);
  assert.equal(b.show.sales, 46);
  // 331 + 70 + 295 - 462 (the giveaway's pack)
  assert.equal(b.show.profit, 2.34);
  assert.equal(b.show.hours, 2);
  assert.equal(b.show.profitPerHour, 1.17);
  assert.equal(b.show.peakViewers, 34);
  // Engagement from Whatnot's show stats, and the busiest 10 minutes of selling.
  assert.deepEqual(
    [b.show.engagement.impressions, b.show.engagement.clickthroughRate, b.show.engagement.shares, b.show.engagement.returningBuyers],
    [900, 4.1, 0, 1],
  );
  assert.equal(b.show.engagement.buyersPer100Viewers, 1); // 2 buyers / 210 viewers
  assert.equal(b.show.busiest10Minutes.lots, 1);
  assert.equal(b.lots[0].title, '30th coin set #3'); // newest first
  assert.equal(b.lots[0].n, 4);

  assert.deepEqual(b.products.map((p) => [p.product, p.profitEach, p.verdict]), [
    ['30th coin set', 3.31, 'OK'],
    ['Item on screen (not named)', 2.95, 'OK'],
    ['Chinese 30th pack', 0.7, 'bad'],
  ]);
  assert.equal(b.products[0].vsUsual, 'above'); // $25 tonight vs $23 usual

  const top = b.topBuyers[0];
  assert.deepEqual([top.buyer, top.lots, top.spend, top.regular], ['pikachu_pete', 2, 34, true]);
  assert.equal(b.topBuyers.find((x) => x.buyer === 'steph_cards').regular, false);
  assert.equal(b.unmatched.length, 0);
});

test('shows list, product ranking all time, buyers', () => {
  const list = board.showsBoard({ now: NOW.getTime() });
  assert.deepEqual(list.shows.map((s) => s.id), [S1, S0]);
  assert.equal(list.shows[1].profit, (-22 - 1655) / 100);

  const all = board.productBoard();
  assert.equal(all.scope, 'all');
  const pika = all.products.find((p) => p.product === 'pika box');
  assert.equal(pika.verdict, 'losing');
  assert.equal(all.products[all.products.length - 1].product, 'pika box');

  const buyers = board.buyersBoard({ sort: 'spend', now: NOW.getTime() });
  assert.equal(buyers.buyers[0].buyer, 'pikachu_pete');
  assert.equal(buyers.buyers[0].shows, 2);
  assert.equal(buyers.buyers[0].lots, 3);
  assert.equal(buyers.buyers[0].favourite, '30th coin set');
  // Gone quiet: nothing for 3+ weeks (old_timer's last lot was 25 Nov).
  assert.equal(board.buyersBoard({ quiet: true, now: NOW.getTime() }).buyers.length, 0);
  const quiet = board.buyersBoard({ quiet: true, now: Date.parse('2026-12-20T00:00:00Z') });
  assert.deepEqual(quiet.buyers.map((x) => x.buyer), ['old_timer']);

  const status = board.whatnotStatus();
  assert.equal(status.connected, true);
  assert.equal(status.webhookUrl.endsWith('/whatnot/webhook'), true);
});

// ---------------------------------------------------------------- webhook door

function delivery(event, { id = crypto.randomUUID(), ts = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
  const body = Buffer.from(JSON.stringify(event));
  const key = Buffer.from(secret.replace(/^wn_wh_/, ''), 'base64');
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.`).update(body).digest('base64');
  const req = Readable.from([body]);
  req.headers = { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` };
  const res = { status: null, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = b; } };
  return { req, res };
}

test('webhook: a signed order is saved once and starts one sync', async () => {
  const order = { ...json('orders-page-1.json').data[0], id: '1107', created_at: '2026-12-15T09:00:00.000Z' };
  const event = { type: 'orders.created', timestamp: '2026-12-15T09:00:00.000Z', data: order, version: 'v2', seller_id: '1234567' };
  let kicks = 0;
  const kick = () => { kicks += 1; };
  const first = delivery(event, { id: 'evt-1' });
  await handleWhatnotHook(first.req, first.res, { kick });
  assert.equal(first.res.status, 200);
  assert.equal(kicks, 1);
  assert.equal(sync.getWhatnotOrder('1107').status, 'pending_fulfillment');

  // Whatnot retries the same webhook-id: answered, not run again.
  const retry = delivery(event, { id: 'evt-1' });
  await handleWhatnotHook(retry.req, retry.res, { kick });
  assert.equal(retry.res.status, 200);
  assert.equal(kicks, 1);
});

test('webhook: a bad signature is turned away', async () => {
  const forged = delivery({ type: 'orders.created', data: { id: '9999' } }, { secret: 'wn_wh_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' });
  let kicks = 0;
  await handleWhatnotHook(forged.req, forged.res, { kick: () => { kicks += 1; } });
  assert.equal(forged.res.status, 401);
  assert.equal(kicks, 0);
  assert.equal(sync.getWhatnotOrder('9999'), undefined);
});

test('webhook: show started and ended are noted', async () => {
  for (const [type, ts] of [['shows.started', '2026-12-16T09:00:00.000Z'], ['shows.ended', '2026-12-16T11:30:00.000Z']]) {
    const d = delivery({ type, timestamp: ts, data: { show_id: 'show-live' }, version: 'v2', seller_id: '1' });
    await handleWhatnotHook(d.req, d.res, { kick: () => {} });
    assert.equal(d.res.status, 200);
  }
  const s = db.prepare('SELECT * FROM whatnot_shows WHERE id = ?').get('show-live');
  assert.equal(s.status, 'ended');
  assert.equal(s.started_at, '2026-12-16T09:00:00.000Z');
  assert.equal(s.ended_at, '2026-12-16T11:30:00.000Z');
});

// ---------------------------------------------------------------- paging stop on a later sync

test('a later sync stops at orders already stored and never asks for page 2', async () => {
  ordersFirstPage = json('orders-page-1.json');
  ordersFirstPage.data.unshift({ ...ordersFirstPage.data[0], id: '1108', created_at: '2026-12-19T09:00:00.000Z' });
  calls = [];
  const r = await sync.syncOrders({ now: new Date('2026-12-20T00:00:00Z'), recheckMs: 2 * 86400000 });
  assert.equal(calls.filter((c) => c.path === '/orders').length, 1);
  assert.ok(!calls.some((c) => c.query.cursor === 'cursor-page-2'));
  assert.equal(r.stoppedAt, '1105');
  assert.equal(r.added, 1);
  // Items asked for the two new orders only (1107 from the webhook, 1108 now).
  assert.deepEqual(calls.filter((c) => c.path.endsWith('/items')).map((c) => c.path).sort(), ['/orders/1107/items', '/orders/1108/items']);
});
