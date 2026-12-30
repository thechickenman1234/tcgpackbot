// Shops can only order Chinese sets, in full sealed cases, from MIN_ORDER.
// Every set, price and shop here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';

// config.js won't load without these; nothing here connects to anything.
for (const k of [
  'CLAIMS_CHANNEL_ID', 'DISCORD_CLIENT_ID', 'DISCORD_GUILD_ID', 'DISCORD_TOKEN', 'FROM_CITY',
  'FROM_POSTCODE', 'FROM_STATE', 'FROM_STREET', 'PAYID', 'STAFF_LOG_CHANNEL_ID', 'STAFF_ROLE_ID',
]) process.env[k] ||= 'test';
const { buildCN, caseBoxes, matchTyped, MIN_ORDER, orderProblems, parseCartText, priceLines } = await import('../src/services/wholesalePrices.js');

const rows = [
  ['Product', 'Case spec', 'Boxes/case', 'CNY per case', 'CNY per box', 'AUD per box', 'src'],
  ['Test Gem', 'sealcase 20 boxes', '20', '4,000', '200', '$50', '1'],
  ['Test Gem', 'loose 40 boxes', '40', '7,000', '175', '$44', '2'],
  ['Test Twin', 'sealcase 15*2box', '2', '6,000', '3,000', '$750', '3'],
  ['Test Gift', '1 box', '1', '1,000', '1,000', '$250', '4'],
  ['Test Trio', '3 box', '3', '3,000', '1,000', '$250', '5'],
  ['Test Eevee', 'sealed case of 3 boxes', '3', '2,400', '800', '$200', '6'],
];
const data = {
  cn: buildCN(rows),
  jp: [{ region: 'jp', name: 'Test Dream', spec: 'Sealed box', stock: '', aud: 110, prices: [120, 119] }],
};
const line = (name, spec, qty, region = 'cn') => ({ region, name, spec, qty });

test('a case is read off the packing text', () => {
  assert.equal(caseBoxes('sealcase 20 boxes', '20'), 20);
  assert.equal(caseBoxes('sealcase 20box', '20'), 20);
  assert.equal(caseBoxes('sealcase 15*2box', '2'), 30);
  assert.equal(caseBoxes('case：4*16=64 boxes', '64'), 64);
  assert.equal(caseBoxes('64 boxes(1case)', '64'), 64);
  assert.equal(caseBoxes('sealed case of 3 boxes', '3'), 3);
  assert.equal(caseBoxes('loose 40 boxes', '40'), null);
  assert.equal(caseBoxes('loose40 boxes', '40'), null);
  assert.equal(caseBoxes('1 box', '1'), null);
  assert.equal(caseBoxes('3 box', '3'), null);
  assert.equal(caseBoxes('Sealed box', ''), null);
});

test('full Chinese cases over the minimum are fine', () => {
  const o = priceLines([line('Test Gem', 'sealcase 20 boxes', 60)], data);
  assert.equal(o.total, 3300);
  assert.deepEqual(o.problems, []);
});

test('under the minimum, exactly on it, and just over', () => {
  const at = (total) => orderProblems([{ region: 'cn', name: 'A', spec: 'sealcase 20 boxes', qty: 20, caseBoxes: 20, price: total / 20, total }]);
  assert.equal(at(MIN_ORDER - 20).length, 1);
  assert.match(at(MIN_ORDER - 20)[0], /\$3,000.*\$2,980/);
  assert.deepEqual(at(MIN_ORDER), []);
  assert.deepEqual(at(MIN_ORDER + 20), []);
});

test('part cases, loose boxes and Japanese sets are refused', () => {
  const why = (l) => priceLines([l, line('Test Gem', 'sealcase 20 boxes', 80)], data).problems;
  assert.match(why(line('Test Eevee', 'sealed case of 3 boxes', 4))[0], /cases of 3/);
  assert.match(why(line('Test Gem', 'loose 40 boxes', 40))[0], /isn't a full sealed case/);
  assert.match(why(line('Test Gift', '1 box', 1))[0], /isn't a full sealed case/);
  assert.match(why(line('Test Dream', 'Sealed box', 20, 'jp'))[0], /Japanese/);
});

test('the volume price still starts at 20 boxes', () => {
  assert.equal(priceLines([line('Test Eevee', 'sealed case of 3 boxes', 18)], data).cn.tierLabel, 'under 20 boxes');
  assert.equal(priceLines([line('Test Eevee', 'sealed case of 3 boxes', 21)], data).cn.tierLabel, '20+ boxes');
});

test('orders saved before the change are not called part cases', () => {
  const old = [{ region: 'cn', name: 'Old Gem', spec: 'sealcase 20 boxes', qty: 25, price: 200, total: 5000 }];
  assert.deepEqual(orderProblems(old), []);
});

test('the cart text the page copies still reads as an order', () => {
  const lines = parseCartText('TCG Pack Bot wholesale order\n\nCHINESE\n  60x Test Gem (sealcase 20 boxes) @ $55 = $3,300\n\nChinese boxes (60) at 20+ boxes pricing: $3,300');
  assert.deepEqual(lines, [line('Test Gem', 'sealcase 20 boxes', 60)]);
  assert.deepEqual(priceLines(lines, data).problems, []);
});

test('staff can still type anything by hand, with a warning on the card', () => {
  const { lines, unmatched } = matchTyped('10 jp test dream', data);
  assert.equal(unmatched.length, 0);
  assert.equal(priceLines(lines, data).total, 1200);
  assert.equal(priceLines(lines, data).problems.length, 2);
});
