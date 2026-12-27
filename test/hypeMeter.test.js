import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hypeMeter, usualPrices } from '../src/services/hypeMeter.js';

/* The hype meter on made-up packs, prices and buyers. */

const NOW = Date.parse('2030-01-05T10:00:00Z');
const MIN = 60000;
const usual = usualPrices([...Array(3).fill({ key: 'moon', price: 1000 }), ...Array(3).fill({ key: 'sun', price: 4000 })]);

/** Sales two minutes apart, the last one a minute ago. */
const sales = (list) => list.map(([key, price, buyer = null], i) => ({
  key, price, buyer: buyer || `buyer_${i}`, profit: price - 500, at: new Date(NOW - MIN - (list.length - 1 - i) * 2 * MIN).toISOString(),
}));

test('usual is the middle price, and only for packs sold three times', () => {
  const u = usualPrices([
    { key: 'moon', price: 500 }, { key: 'moon', price: 700 }, { key: 'moon', price: 9000 },
    { key: 'sun', price: 100 }, { key: 'sun', price: 100 }, { key: '', price: 100 }, { key: 'moon', price: 0 },
  ]);
  assert.deepEqual([...u], [['moon', 700]]);
});

test('usual prices put the needle in the middle, dear ones make it hot, cheap ones cold', () => {
  const at = (p) => hypeMeter(sales(Array(5).fill(['moon', p])), usual, NOW);
  assert.deepEqual([at(1000).needle, at(1000).zone], [50, 'warm']);
  assert.equal(at(1500).zone, 'hot');
  assert.equal(at(600).zone, 'cold');
});

test('a dear pack at its usual price is not heat', () => {
  assert.equal(hypeMeter(sales([['moon', 1000], ['moon', 1000], ['sun', 4000], ['sun', 4000]]), usual, NOW).needle, 50);
});

test('needs three sales it can price, and says how many more', () => {
  assert.deepEqual([hypeMeter([], usual, NOW).needle, hypeMeter([], usual, NOW).need], [null, 3]);
  const m = hypeMeter(sales([['moon', 1500], ['', 900], ['moon', 1500]]), usual, NOW);
  assert.deepEqual([m.needle, m.zone, m.need, m.noUsual], [null, null, 1, 1]);
});

test('a pack nobody has sold before counts once two have sold tonight', () => {
  const m = hypeMeter(sales([['new', 1000], ['new', 1000], ['new', 2000], ['new', 2000], ['new', 2000]]), usual, NOW);
  assert.equal(m.noUsual, 2);
  assert.equal(m.zone, 'hot');
});

test('one odd sale can\'t swing it', () => {
  const four = Array(4).fill(['moon', 1000]);
  assert.equal(hypeMeter(sales([...four, ['moon', 9000]]), usual, NOW).needle, 50);
});

test('it takes less to stay in a zone than to get into it', () => {
  const steady = hypeMeter(sales([...Array(3).fill(['moon', 1500]), ...Array(3).fill(['moon', 1120])]), usual, NOW);
  const fresh = hypeMeter(sales(Array(5).fill(['moon', 1120])), usual, NOW);
  assert.deepEqual([steady.needle < 65, steady.zone], [true, 'hot']);
  assert.equal(fresh.zone, 'warm');
});

test('a typed price fills a gap and wins over past sales', () => {
  const past = [...Array(3).fill({ key: 'moon', price: 1000 }), { key: 'sun', price: 100 }];
  assert.deepEqual([...usualPrices(past, { sun: 4000, moon: 900 })], [['moon', 900], ['sun', 4000]]);
});

test('says when most of the last few could not be priced', () => {
  const list = sales([['moon', 1000], ['moon', 1000], ['moon', 1000], ['', 900], ['', 900], ['', 900]]);
  assert.equal(hypeMeter(list, usual, NOW).thin, true);
  assert.equal(hypeMeter(list.slice(0, 5), usual, NOW).thin, false);
});

test('says when the reading is old', () => {
  const list = sales(Array(4).fill(['moon', 1000]));
  assert.equal(hypeMeter(list, usual, NOW).old, false);
  assert.equal(hypeMeter(list, usual, NOW + 15 * MIN).old, true);
  // A sale it can't price doesn't make the reading fresh again.
  assert.equal(hypeMeter([...list, { key: '', price: 500, at: new Date(NOW + 14 * MIN).toISOString() }], usual, NOW + 15 * MIN).old, true);
});

test('one buyer on a roll is pointed out, and an unknown cost leaves the profit out', () => {
  const list = sales([['moon', 1000, 'a'], ['moon', 1000, 'b'], ['moon', 1000, 'a'], ['moon', 1000, 'c'], ['moon', 1000, 'a']]);
  const m = hypeMeter(list, usual, NOW);
  assert.deepEqual(m.roll, { name: 'a', count: 3, of: 5 });
  assert.deepEqual([m.sales, m.profit, m.people, m.peopleOf], [5000, 2500, 3, 5]);
  assert.equal(m.fresh, null);
  list[4].profit = null;
  assert.equal(hypeMeter(list, usual, NOW).profit, null);
  assert.equal(hypeMeter(sales([['moon', 1000, 'a'], ['moon', 1000, 'b']]), usual, NOW).roll, null);
});
