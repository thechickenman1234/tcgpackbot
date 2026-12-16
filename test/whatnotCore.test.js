import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  commissionRate, feesFromReport, fourWeekSales, matchTitle, modelFees, pageOrders, parseCsv, saleNumber, splitCents,
  titleKey, toCents, verdict, verifyWebhook,
} from '../src/services/whatnotCore.js';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/whatnot/${name}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------- signature

// The example delivery and secret from Whatnot's webhooks guide.
const DOC = {
  secret: 'wn_wh_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=',
  headers: {
    'webhook-id': '0b7e4f6c-3d1a-4a8e-9f2b-5c6d7e8f9a0b',
    'webhook-timestamp': '1792512005',
    'webhook-signature': 'v1,8m/VX9GLLqhNZJndMpPw7OTUKSDI4szDXAmIFY8ffBI=',
  },
  body: '{"type": "shows.started", "timestamp": "2026-10-20T16:00:00.123Z", "data": {"show_id": "9b2f6c1e-4d3a-4f8b-a1c2-3d4e5f6a7b8c"}, "version": "v2", "seller_id": "1234567"}',
  now: 1792512005,
};

test('signature: the docs example passes', () => {
  assert.equal(verifyWebhook(DOC.body, DOC.headers, DOC.secret, { now: DOC.now }), true);
  assert.equal(verifyWebhook(Buffer.from(DOC.body), DOC.headers, DOC.secret, { now: DOC.now + 299 }), true);
});

test('signature: a changed body, a stale time or the wrong secret fail', () => {
  assert.equal(verifyWebhook(DOC.body.replace('1234567', '7654321'), DOC.headers, DOC.secret, { now: DOC.now }), false);
  assert.equal(verifyWebhook(DOC.body, DOC.headers, DOC.secret, { now: DOC.now + 301 }), false);
  assert.equal(verifyWebhook(DOC.body, DOC.headers, DOC.secret, { now: DOC.now - 301 }), false);
  assert.equal(verifyWebhook(DOC.body, DOC.headers, 'wn_wh_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', { now: DOC.now }), false);
  assert.equal(verifyWebhook(DOC.body, DOC.headers, '', { now: DOC.now }), false);
  assert.equal(verifyWebhook(DOC.body, { ...DOC.headers, 'webhook-signature': undefined }, DOC.secret, { now: DOC.now }), false);
  assert.equal(verifyWebhook(DOC.body, { ...DOC.headers, 'webhook-signature': 'v2,8m/VX9GLLqhNZJndMpPw7OTUKSDI4szDXAmIFY8ffBI=' }, DOC.secret, { now: DOC.now }), false);
});

test('signature: the "wn_wh_" prefix is stripped, and any one of several signatures is enough', () => {
  // Leaving the prefix on makes a different key: the docs warn some libraries do this.
  const wrongKey = Buffer.from(DOC.secret, 'utf8');
  const wrong = crypto.createHmac('sha256', wrongKey).update(`${DOC.headers['webhook-id']}.${DOC.headers['webhook-timestamp']}.${DOC.body}`).digest('base64');
  assert.notEqual(`v1,${wrong}`, DOC.headers['webhook-signature']);
  const several = { ...DOC.headers, 'webhook-signature': `v1,${wrong} ${DOC.headers['webhook-signature']}` };
  assert.equal(verifyWebhook(DOC.body, several, DOC.secret, { now: DOC.now }), true);
  // The secret without its prefix works too.
  assert.equal(verifyWebhook(DOC.body, DOC.headers, DOC.secret.slice(6), { now: DOC.now }), true);
});

// ---------------------------------------------------------------- fees

test('fees: commission tier by 4-week sales', () => {
  assert.equal(commissionRate(0), 0.08);
  assert.equal(commissionRate(999999), 0.08);
  assert.equal(commissionRate(1000000), 0.0775);
  assert.equal(commissionRate(2000000), 0.07);
  assert.equal(commissionRate(3500000), 0.0675);
  assert.equal(commissionRate(7000000), 0.065);
  assert.equal(commissionRate(10000000), 0.0625);
  assert.equal(commissionRate(13000000), 0.06);
  assert.equal(commissionRate(50000000), 0.06);
});

test('fees: a $25 lot with $6.50 postage at 8%', () => {
  // 8% of $25 = $2.00; 2.9% of $31.50 + 30c = $1.21; 10% GST on $3.21 = 32c.
  assert.deepEqual(modelFees({ subtotal_cents: 2500, total_cents: 3150 }), { rate: 0.08, commission: 200, processing: 121, gst: 32, total: 353 });
  // At $20K of sales in the 4 weeks: 7%.
  assert.deepEqual(modelFees({ subtotal_cents: 2500, total_cents: 3150 }, 2000000), { rate: 0.07, commission: 175, processing: 121, gst: 30, total: 326 });
});

test('fees: a coupon lowers commission, a $0 giveaway has no processing', () => {
  assert.equal(modelFees({ subtotal_cents: 2500, discount_cents: 500, total_cents: 2650 }).commission, 160);
  assert.deepEqual(modelFees({ subtotal_cents: 0, total_cents: 0 }), { rate: 0.08, commission: 0, processing: 0, gst: 0, total: 0 });
});

test('fees: 4-week sales count earlier live orders only', () => {
  const orders = [
    { id: 'a', status: 'completed', subtotal_cents: 900000, created_at: '2026-11-01T00:00:00.000Z' },
    { id: 'b', status: 'cancelled', subtotal_cents: 500000, created_at: '2026-11-20T00:00:00.000Z' },
    { id: 'c', status: 'completed', subtotal_cents: 200000, created_at: '2026-11-25T00:00:00.000Z' },
    { id: 'd', status: 'pending', subtotal_cents: 1000, created_at: '2026-11-27T00:00:00.000Z' },
    { id: 'e', status: 'pending', subtotal_cents: 1000, created_at: '2026-12-01T00:00:00.000Z' },
  ];
  const w = fourWeekSales(orders);
  assert.equal(w.get('a'), 0);
  assert.equal(w.get('c'), 900000); // b was cancelled
  assert.equal(w.get('d'), 1100000); // a and c: over $10K, so 7.75%
  assert.equal(commissionRate(w.get('d')), 0.0775);
  assert.equal(w.get('e'), 201000); // a is more than 28 days before e
});

test('fees: splitting cents always adds back up', () => {
  assert.deepEqual(splitCents(100, [1, 1, 1]), [33, 33, 34]);
  assert.deepEqual(splitCents(353, [2500]), [353]);
  assert.deepEqual(splitCents(10, [0, 0]), [5, 5]);
  assert.deepEqual(splitCents(0, []), []);
});

test('money strings become cents', () => {
  assert.equal(toCents({ amount: '42', currency: 'AUD' }), 4200);
  assert.equal(toCents({ amount: '5.99', currency: 'AUD' }), 599);
  assert.equal(toCents('-2.07'), -207);
  assert.equal(toCents(null), 0);
});

// ---------------------------------------------------------------- titles

const PRODUCTS = [
  { id: 1, name: 'coin set', display_name: '30th coin set', unit: 'coin set', cost_cents: 1816 },
  { id: 2, name: 'chasing glory', display_name: 'Chasing Glory coin set', unit: 'coin set', cost_cents: 867 },
  { id: 3, name: '30th bb w3', display_name: 'Chinese 30th booster box', unit: 'box', cost_cents: 9236 },
  { id: 4, name: 'pika box', display_name: null, unit: 'box', cost_cents: 2922 },
  { id: 5, name: 'jumbo', display_name: 'Black Bolt jumbo pack', unit: 'pack', cost_cents: 1265 },
  { id: 6, name: 'jumbo bundle', display_name: 'White Flare jumbo pack', unit: 'pack', cost_cents: 1300 },
  { id: 7, name: 'ebay 123456', display_name: 'Pika box', unit: 'box', cost_cents: null },
];

test('titles: the sale number and the key', () => {
  assert.equal(saleNumber('Coin set #3'), 3);
  assert.equal(saleNumber('Item on screen #12'), 12);
  assert.equal(saleNumber('Pika box'), null);
  assert.equal(titleKey('30th Coin Set #3'), '30th coin set');
  assert.equal(titleKey('Chinese 30th pack (Pokémon) #20'), 'chinese 30th pack pokemon');
});

test('titles: a listing matches its product by name', () => {
  assert.deepEqual(matchTitle('30th coin set #3', PRODUCTS), { productId: 1, units: 1, costCents: null, by: 'auto' });
  assert.equal(matchTitle('Chasing Glory coin set #1', PRODUCTS).productId, 2);
  assert.equal(matchTitle('Pika box', PRODUCTS).productId, 4); // never the eBay stand-in
  // The most specific name wins: "coin set" is in both, "chasing glory" only in one.
  assert.equal(matchTitle('NEW Chasing Glory coin set!! #4', PRODUCTS).productId, 2);
});

test('titles: Item on screen is never matched by itself', () => {
  assert.equal(matchTitle('Item on screen #12', PRODUCTS), null);
  assert.equal(matchTitle('Item On Screen #1', PRODUCTS, new Map([['item on screen', { product_id: 1 }]])), null);
});

test('titles: a pack never matches a box product, and a tie matches nothing', () => {
  assert.equal(matchTitle('Chinese 30th pack #2', PRODUCTS), null);
  assert.equal(matchTitle('Jumbo pack #1', PRODUCTS).productId, 5); // only "jumbo" fits; "jumbo bundle" needs both words
  assert.equal(matchTitle('Jumbo bundle #1', PRODUCTS).productId, 6); // both fit; the longer name wins
  const tie = [{ id: 1, name: 'coin set', unit: 'pack' }, { id: 2, name: 'set coin', unit: 'pack' }];
  assert.equal(matchTitle('coin set #1', tie).productId, 1); // exact name first
  assert.equal(matchTitle('big coin set #1', tie), null); // both fit equally: left for a hand match
});

test('titles: "Item on screen #58 #60" (a numbered listing, numbered again by Whatnot)', () => {
  assert.equal(titleKey('Item on screen #58 #60'), 'item on screen');
  assert.equal(saleNumber('Item on screen #58 #60'), 60);
  assert.equal(matchTitle('ITEM ON SCREEN #58 #60', PRODUCTS), null);
  assert.equal(titleKey('Entertainment card #2 #2'), 'entertainment card');
});

test('titles: a giveaway or a piece of a box never takes the whole box\'s cost', () => {
  // Live data, 15 Nov: a giveaway pack titled "Storm" matched the $138 Storm box.
  const boxes = [{ id: 9, name: 'storm', unit: 'box', cost_cents: 13800 }, { id: 10, name: 'mega dream', unit: 'box', cost_cents: 11900 }];
  assert.equal(matchTitle('Storm', boxes, new Map(), { priceCents: 0 }), null);
  assert.equal(matchTitle('mega dream', boxes, new Map(), { priceCents: 900 }), null);
  assert.equal(matchTitle('Storm pack #3', boxes, new Map(), { priceCents: 15000 }), null); // says pack, the box doesn't
  // The whole box sold: fine, even below cost.
  assert.equal(matchTitle('Storm', boxes, new Map(), { priceCents: 9000 }).productId, 9);
  // A saved match is Lachy's own choice: no checks.
  const maps = new Map([['storm', { product_id: 9, units: 1 / 30, cost_cents: null }]]);
  assert.equal(matchTitle('Storm #4', boxes, maps, { priceCents: 0 }).productId, 9);
});

test('titles: a saved match wins, with how much of the product one lot is', () => {
  const maps = new Map([
    ['chinese 30th pack', { product_id: 3, units: 0.05, cost_cents: null }],
    ['japanese ssr single', { product_id: null, units: 1, cost_cents: 159 }],
  ]);
  assert.deepEqual(matchTitle('Chinese 30th pack #2', PRODUCTS, maps), { productId: 3, units: 0.05, costCents: null, by: 'map' });
  assert.deepEqual(matchTitle('Japanese SSR single #7', PRODUCTS, maps), { productId: null, units: 1, costCents: 159, by: 'map' });
});

test('verdict per lot', () => {
  assert.equal(verdict(636), 'great');
  assert.equal(verdict(500), 'great');
  assert.equal(verdict(275), 'OK');
  assert.equal(verdict(60), 'bad');
  assert.equal(verdict(-909), 'losing');
  assert.equal(verdict(null), 'no cost');
});

// ---------------------------------------------------------------- paging

function pager(pages) {
  const asked = [];
  return {
    asked,
    fetchPage: async (cursor) => {
      asked.push(cursor);
      return pages[cursor || 'first'];
    },
  };
}

test('paging: the first sync reads every page', async () => {
  const p = pager({ first: JSON.parse(fixture('orders-page-1.json')), 'cursor-page-2': JSON.parse(fixture('orders-page-2.json')) });
  const r = await pageOrders(p.fetchPage, { isKnown: () => false, now: new Date('2026-12-14T00:00:00Z') });
  assert.deepEqual(p.asked, [null, 'cursor-page-2']);
  assert.equal(r.orders.length, 7);
  assert.equal(r.stoppedAt, null);
});

test('paging: stops at the first known order older than the recheck window, without the next page', async () => {
  const page1 = JSON.parse(fixture('orders-page-1.json'));
  page1.data.unshift({ ...page1.data[0], id: '1106', created_at: '2026-12-19T09:00:00.000Z' });
  const p = pager({ first: page1, 'cursor-page-2': JSON.parse(fixture('orders-page-2.json')) });
  const known = new Set(['1105', '1104', '1103', '1102', '1101', '1100', '1099']);
  const r = await pageOrders(p.fetchPage, { isKnown: (o) => known.has(o.id), now: new Date('2026-12-20T00:00:00Z'), recheckMs: 2 * 86400000 });
  assert.deepEqual(p.asked, [null]);
  assert.deepEqual(r.orders.map((o) => o.id), ['1106']);
  assert.equal(r.stoppedAt, '1105');
});

test('paging: known orders inside the recheck window are read again', async () => {
  const p = pager({ first: JSON.parse(fixture('orders-page-1.json')), 'cursor-page-2': JSON.parse(fixture('orders-page-2.json')) });
  const r = await pageOrders(p.fetchPage, { isKnown: () => true, now: new Date('2026-12-14T00:00:00Z'), recheckMs: 2 * 86400000 });
  assert.deepEqual(r.orders.map((o) => o.id), ['1105', '1104', '1103', '1102', '1101']);
  assert.equal(r.stoppedAt, '1100');
  assert.deepEqual(p.asked, [null, 'cursor-page-2']);
});

test('paging: a page cap stops a runaway', async () => {
  const page = { data: [{ id: 'x', created_at: '2026-12-13T00:00:00.000Z' }], next_cursor: 'again' };
  let calls = 0;
  const r = await pageOrders(async () => { calls += 1; return page; }, { isKnown: () => false, now: new Date('2026-12-14T00:00:00Z'), maxPages: 3 });
  assert.equal(calls, 3);
  assert.equal(r.more, true);
});

// ---------------------------------------------------------------- the report

test('report: CSV with quotes, commas and line breaks', () => {
  const rows = parseCsv(fixture('report.csv'));
  assert.equal(rows.length, 5);
  assert.equal(rows[0].listing_description, 'Sealed, "Chinese" coin set\ntwo lines');
  assert.equal(rows[0].order_id, '1105');
  assert.equal(rows[4].transaction_type, 'TIP');
});

test('report: fees per order, postage never counted twice', () => {
  const fees = feesFromReport(parseCsv(fixture('report.csv')));
  assert.deepEqual([...fees.keys()].sort(), ['1102', '1103', '1105']);
  const a = fees.get('1105');
  assert.equal(a.fees, 200 + 20 + 121 + 12);
  assert.equal(a.postage, 0);
  assert.equal(a.buyer, 'pikachu_pete');
  assert.equal(a.net, 2147);
  // Its own seller_shipping_charge.
  assert.equal(fees.get('1103').postage, 207);
  // A separate SHIPPING_CHARGE line when the order's own column is 0.
  assert.equal(fees.get('1102').postage, 207);
  assert.equal(fees.get('1102').fees, 96 + 10 + 84 + 8);
});
