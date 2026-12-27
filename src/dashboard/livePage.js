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
.hype { text-align: center; }
.hype svg { display: block; width: 100%; max-width: 320px; margin: 0 auto; }
.hype .arc { fill: none; stroke-width: 22; }
.hype .needle { stroke: var(--ink); stroke-width: 6; stroke-linecap: round; transition: transform .6s; transform-origin: 150px 150px; }
.hype .hub { fill: var(--ink); }
.hype .zone { font-size: 40px; font-weight: 800; line-height: 1.1; }
.hype .do { font-size: 21px; font-weight: 700; margin-top: 6px; }
.hype .speed { font-size: 17px; margin-top: 2px; }
.hype .facts { color: var(--soft); font-size: 14px; margin-top: 10px; }
.hype.off svg, .hype.old svg { opacity: .3; }
.hype .cold { color: #2f7de1; }
.hype .warm { color: #c98500; }
.hype .hot { color: #d93a2b; }
.room .ask { font-weight: 650; margin: 12px 0 6px; }
.room .ask:first-of-type { margin-top: 0; }
.room .row { display: flex; flex-wrap: wrap; gap: 8px; }
.room button { padding: 12px 14px; white-space: normal; }
.room button.on { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.room input { width: 110px; font-size: 16px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--card); color: var(--ink); }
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

// Broad on purpose: the hosts read the room and pick the pack.
const ZONES = {
  hot: ['HOT', 'Rip fast, cheap packs pay now', 'Packs are selling above normal'],
  warm: ['WARM', 'Lean on the better packs', 'Packs are selling about normal'],
  cold: ['COLD', 'Switch to a better pack', 'Cheap ones often lose money now'],
};
let lost = false;

function drawHype(h) {
  $('hype').hidden = !h;
  if (!h) return;
  const z = ZONES[h.zone];
  const dim = lost || !data.sync.ok || h.old || h.thin;
  $('hype').className = 'card hype' + (z ? '' : ' off') + (dim ? ' old' : '');
  $('needle').style.transform = 'rotate(' + ((z ? h.needle : 50) - 50) * 1.8 + 'deg)';
  $('zone').textContent = z ? z[0] : 'Warming up';
  $('zone').className = 'zone ' + (z && !dim ? h.zone : 'unk');
  $('do').textContent = z ? (!dim ? z[1] : h.thin && !h.old && !lost ? 'Not sure, go by the room' : 'Old reading, go by the room') : 'Needs ' + count(h.need, 'more sale') + ' it can price';
  show('speed', z && !dim ? z[2] : '');
  const facts = [];
  if (h.last) facts.push(el('', 'Last ' + count(h.last, 'sale') + ': ' + money(h.sales) + (h.profit === null ? '' : ', ' + money(h.profit) + ' profit')));
  if (h.people) facts.push(el('', count(h.people, 'buyer') + ' in the last ' + count(h.peopleOf, 'sale') + (h.fresh ? ', ' + h.fresh + ' new tonight' : '')));
  if (h.roll) facts.push(el('', 'On a roll: ' + h.roll.name + ', ' + h.roll.count + ' of the last ' + h.roll.of + '. The heat may be just them.'));
  if (h.noUsual) facts.push(el('', h.noUsual + ' of the last ' + h.last + ' had no usual price, so they are left out'));
  facts.push(el('', 'The needle goes by prices only. Chat, bidders and viewers don\\'t move it yet.'));
  $('facts').replaceChildren(...facts);
}

async function tap(kind, value) {
  show('roomNote', '');
  try {
    const res = await fetch('/dash/api/live/note', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dash': '1' }, body: JSON.stringify({ kind, value }), signal: AbortSignal.timeout(15000),
    });
    const r = await res.json();
    if (!r.ok) throw new Error(r.error);
    if (data?.room) data.room[kind] = value || null;
    drawRoom(data?.room);
    load();
    return true;
  } catch (err) {
    show('roomNote', 'Not saved. ' + (err.message || 'Try again.'));
    return false;
  }
}
function buttons(id, kind, choices, now) {
  $(id).replaceChildren(...choices.map(([value, text]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.className = value === now ? 'on' : '';
    b.setAttribute('aria-pressed', String(value === now));
    b.addEventListener('click', () => tap(kind, value === now && kind === 'pack' ? '' : value));
    return b;
  }));
}
function drawRoom(r) {
  $('room').hidden = !r;
  if (!r) return;
  $('askPack').hidden = !r.packs.length;
  buttons('tapPack', 'pack', r.packs.map((p) => [p.id, p.name]), r.pack);
  buttons('tapBidders', 'bidders', [['1', '1'], ['2', '2'], ['3+', '3 or more']], r.bidders);
  buttons('tapChat', 'chat', [['quiet', 'Quiet'], ['normal', 'Normal'], ['busy', 'Busy']], r.chat);
  $('viewers').placeholder = r.viewers || 'Number';
}

function draw() {
  show('warn', data.sync.ok ? '' : 'The bot is having trouble reading Whatnot. New sales may be missing.');
  $('board').hidden = !data.show;
  drawHype(data.show && data.sync.at ? data.hype : null);
  drawRoom(data.show ? data.room : null);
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
    lost = false;
    draw();
  } catch {
    show('warn', 'Can\\'t reach the bot. Trying again.');
    lost = true;
    if (data) drawHype(data.show && data.sync.at ? data.hype : null);
    times();
  } finally {
    busy = false;
  }
}

$('watching').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('viewers').value && await tap('viewers', $('viewers').value)) $('viewers').value = '';
});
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
<section class="card hype" id="hype" aria-live="polite" hidden>
<svg viewBox="0 0 300 165" role="img" aria-label="Hype meter">
<path class="arc" stroke="#2f7de1" d="M30 150 A120 120 0 0 1 95.5 43.1"/>
<path class="arc" stroke="#f0b429" d="M95.5 43.1 A120 120 0 0 1 204.5 43.1"/>
<path class="arc" stroke="#d93a2b" d="M204.5 43.1 A120 120 0 0 1 270 150"/>
<line class="needle" id="needle" x1="150" y1="150" x2="150" y2="52"/><circle class="hub" cx="150" cy="150" r="10"/>
</svg>
<div class="zone" id="zone"></div>
<div class="do" id="do"></div>
<div class="speed" id="speed" hidden></div>
<div class="facts" id="facts"></div>
</section>
<section class="card room" id="room" hidden>
<div class="ask" id="askPack">Pack on now</div><div class="row" id="tapPack"></div>
<div class="ask">People bidding</div><div class="row" id="tapBidders"></div>
<div class="ask">Chat</div><div class="row" id="tapChat"></div>
<div class="ask">People watching</div>
<form class="row" id="watching"><input id="viewers" type="number" inputmode="numeric" min="0" aria-label="People watching"><button>Save</button></form>
<p class="note" id="roomNote" role="status" hidden></p>
</section>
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
