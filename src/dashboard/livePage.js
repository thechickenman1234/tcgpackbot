import { STYLE } from './page.js';

/**
 * The live scoreboard's HTML (/dash/live), for a phone next to the stream. It
 * holds no numbers itself: the script reads /dash/api/live every 20 seconds
 * and again whenever the phone comes back to it. Names go in with
 * textContent, never as HTML.
 *
 * As in page.js, the strings below may hold neither a backtick nor a
 * dollar-brace.
 */

const LIVE_STYLE = `
main { max-width: 560px; gap: 14px; padding-top: 12px; }
h2 { margin: 0 0 6px; }
.badge { font-size: 12px; font-weight: 700; padding: 3px 9px; border-radius: 99px; background: var(--chip); color: var(--soft); }
.badge.on { background: #b3261e; color: #fff; }
.losing { background: #b3261e; color: #fff; border-radius: 12px; padding: 10px 14px; font-weight: 650; }
.small { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.small .tile { padding: 10px 12px; }
.small .tile .v { font-size: 20px; }
.line { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; align-items: baseline; padding: 9px 0; border-top: 1px solid var(--line); }
.line:first-child { border-top: 0; }
.line .big { font-size: 19px; font-weight: 700; font-variant-numeric: tabular-nums; }
.line .meta { grid-column: 1 / -1; }
.pos { color: var(--good); }
.unk { color: var(--soft); }
.line .big.unk { font-size: 14px; font-weight: 400; }
[hidden] { display: none !important; }
`;

const LIVE_SCRIPT = `
const $ = (id) => document.getElementById(id);
let data = null;
let busy = false;

function el(cls, text, ...kids) {
  const e = document.createElement('div');
  if (cls) e.className = cls;
  if (text !== null) e.textContent = text;
  e.append(...kids);
  return e;
}
const money = (c) => (c === null ? 'unknown' : (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toFixed(2));
const tone = (c) => (c === null ? 'unk' : c < 0 ? 'neg' : 'pos');
const count = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
const nameOf = (x) => x.name || 'Unknown pack';

function ago(iso) {
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return min + ' min ago';
  const h = Math.floor(min / 60);
  return h < 48 ? count(h, 'hour') + ' ago' : count(Math.floor(h / 24), 'day') + ' ago';
}

function line(left, right, cls, under) {
  const row = el('line', null, el('name', left), el('big ' + cls, right));
  if (under) row.append(el('meta', under));
  return row;
}
function fill(id, rows, none) {
  $(id).replaceChildren(...(rows.length ? rows : [el('empty', none)]));
}
function show(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}

function times() {
  if (!data) return;
  const bits = [];
  if (data.show) bits.push(data.lastSaleAt ? 'Last sale ' + ago(data.lastSaleAt) : 'No sales yet');
  if (data.sync.at) bits.push('checked Whatnot ' + ago(data.sync.at));
  $('when').textContent = bits.join(' · ');
}

function draw() {
  show('warn', data.sync.ok ? '' : 'The bot is having trouble reading Whatnot. New sales may be missing.');
  $('board').hidden = !data.show;
  times();
  if (!data.show) {
    $('title').textContent = 'No Whatnot sales yet';
    $('badge').hidden = true;
    show('losing', '');
    return;
  }
  const t = data.totals;
  $('badge').hidden = false;
  $('badge').className = 'badge' + (data.show.live ? ' on' : '');
  $('badge').textContent = data.show.live ? 'LIVE' : 'ENDED';
  $('title').textContent = data.show.live ? 'Tonight' : data.show.startText;
  show('losing', data.losing.length ? 'Losing money: ' + data.losing.map((p) => nameOf(p) + ' (' + money(p.profit) + ')').join(', ') : '');

  fill('ranked', data.ranked.map((p) => line(
    nameOf(p), p.profit === null ? (p.name ? 'cost unknown' : 'unknown') : money(p.profit), tone(p.profit),
    p.sold + ' sold' + (p.each === null ? '' : ' · ' + money(p.each) + ' each') + (p.each !== null && p.unknown ? ' · ' + p.unknown + ' with no cost' : ''),
  )), 'No packs sold yet.');

  for (const [id, value] of [['profit', t.profit], ['perHour', t.perHour]]) {
    $(id).textContent = value === null ? (t.packs && id === 'profit' ? 'unknown' : '–') : money(value);
    $(id).className = 'v ' + tone(value);
  }
  $('sales').textContent = money(t.sales);
  $('packs').textContent = t.packs;

  const g = data.giveaways;
  show('gifts', g.count
    ? 'Giveaways: ' + g.count + '. ' + (g.cost === null ? 'Cost unknown.' : 'Cost ' + money(g.cost) + ', already taken off the profit.'
      + (g.unknown ? ' ' + g.unknown + ' more with no cost.' : ''))
    : 'Giveaways: none yet.');
  const u = data.unknown;
  show('unknown', u.packs ? 'Unknown: ' + count(u.packs, 'pack') + ' (' + money(u.sales) + ' of sales) with no name or no cost. Left out of the profit.' : '');
  show('fees', t.profit === null || data.feesFinal ? '' : 'Whatnot fees are an estimate. Extra postage you pay comes off about a day later.');

  fill('mostSold', data.mostSold.map((p) => line(nameOf(p), p.sold, '')), 'Nothing yet.');
  fill('buyers', data.buyers.map((b) => line(b.name, money(b.spend), '', count(b.packs, 'pack'))), 'Nobody yet.');
  fill('recent', data.recent.map((s) => line(s.buyer || 'Unknown buyer', money(s.profit), tone(s.profit), nameOf(s))), 'Nothing yet.');
}

async function load() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    const res = await fetch('/dash/api/live', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (res.status === 401) {
      show('warn', 'Signed out. Run /dashboard in Discord, tap the link, then open this page again.');
      return;
    }
    if (!res.ok) throw new Error('bad answer');
    data = await res.json();
    draw();
  } catch {
    show('warn', 'Can\\'t reach the bot. Trying again.');
    times();
  } finally {
    busy = false;
  }
}

document.addEventListener('visibilitychange', load);
setInterval(load, 20000);
load();
`;

const card = (id, title) => `<section class="card"><h2>${title}</h2><div id="${id}"></div></section>`;
const tile = (id, label) => `<div class="tile"><div class="k">${label}</div><div class="v" id="${id}">–</div></div>`;

export function renderLivePage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Live scoreboard · TCG Pack Bot</title>
<style>${STYLE}${LIVE_STYLE}</style>
</head>
<body>
<main>
<div>
<div class="toprow"><h1 class="titles" id="title">Loading</h1><span class="badge" id="badge" hidden></span></div>
<p class="sub" id="when"></p>
</div>
<div class="alert" id="warn" role="status" hidden></div>
<div class="losing" id="losing" hidden></div>
<div class="stack" id="board" hidden>
${card('ranked', 'Best packs by profit')}
<section>
<div class="grid small">${tile('profit', 'Profit')}${tile('sales', 'Sales')}${tile('packs', 'Packs sold')}${tile('perHour', 'Profit an hour')}</div>
<p class="note" id="gifts" hidden></p>
<p class="note" id="unknown" hidden></p>
<p class="note" id="fees" hidden></p>
</section>
${card('mostSold', 'Most sold')}
${card('buyers', 'Top buyers')}
${card('recent', 'Last 8 sales')}
</div>
</main>
<script>${LIVE_SCRIPT}</script>
</body>
</html>`;
}
