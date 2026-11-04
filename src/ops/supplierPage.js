import { formatAud } from '../utils/permissions.js';

/**
 * The supplier's page for supplier-direct orders, at /s/<token>
 * (supplierService). The link is the only key, so it shows what he needs
 * to post the parcels and nothing more: no Discord names, no other sales.
 *
 * English with Chinese under it, since he reads it through a translator
 * anyway. Times are China time, his own.
 *
 *   1. Check payments: claims waiting to be paid. He ticks the ones whose
 *      money reached his Wise; each is marked paid and the buyer is told.
 *      A screenshot whose money never came gets a "not in my account".
 *   2. To post: paid orders with the address, a box for the tracking
 *      number, a paste box for a whole list, and a CSV for his courier.
 *   3. Posted: the last 30 days, with their tracking.
 *   4. Commission: per sale night, what buyers paid him and what's ours.
 */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const when = (iso) => (iso
  ? new Date(iso).toLocaleString('en-AU', { timeZone: 'Asia/Shanghai', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
  : '');

const STYLE = `
:root { --ink:#1d1c19; --soft:#6a675f; --line:#e3dfd5; --bg:#f6f4ee; --card:#fff; --accent:#1f6b52; --accentbg:#e4f1ea; --warn:#8a5a12; --warnbg:#fbefd9; --test:#8c2f2f; --testbg:#f6e3e1; }
@media (prefers-color-scheme: dark) { :root { --ink:#f0ece2; --soft:#b3ad9f; --line:#3a352c; --bg:#16130f; --card:#211d17; --accent:#80cba9; --accentbg:#1d3329; --warn:#efc06e; --warnbg:#3a2d18; --test:#ef9a91; --testbg:#3d2321; } }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }
main { max-width:760px; margin:0 auto; padding:24px max(16px, env(safe-area-inset-right)) 56px max(16px, env(safe-area-inset-left)); }
.brand { color:var(--soft); font-size:14px; margin:0; }
h1 { font-size:24px; margin:2px 0 4px; text-wrap:balance; }
h2 { font-size:19px; margin:30px 0 4px; display:flex; gap:10px; align-items:baseline; flex-wrap:wrap; }
h2 .n { font-size:14px; color:var(--soft); font-weight:500; }
.zh { display:block; color:var(--soft); font-size:14px; font-weight:400; }
.intro { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:12px 16px; margin:14px 0 0; }
.intro ol { margin:6px 0 2px; padding-left:20px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:12px 16px; margin:10px 0; }
.card.test { border-color:var(--test); }
.top { display:flex; justify-content:space-between; gap:12px; align-items:baseline; flex-wrap:wrap; }
.ref { font-family:ui-monospace, Menlo, Consolas, monospace; font-weight:700; font-size:17px; letter-spacing:.02em; }
.amt { font-weight:700; font-variant-numeric:tabular-nums; }
.meta { color:var(--soft); font-size:14px; }
.badge { display:inline-block; font-size:13px; border-radius:999px; padding:1px 9px; margin-left:6px; }
.badge.ok { background:var(--accentbg); color:var(--accent); }
.badge.test { background:var(--testbg); color:var(--test); }
.addr { white-space:pre-line; margin:8px 0; padding:8px 10px; border-left:3px solid var(--line); }
.items { margin:6px 0 0; }
.wait { margin:8px 0; padding:8px 12px; border-radius:10px; background:var(--warnbg); color:var(--warn); font-size:14px; }
label.tick { display:flex; gap:10px; align-items:center; cursor:pointer; margin-top:6px; }
label.tick input { width:22px; height:22px; }
input.code, textarea { width:100%; font:inherit; color:var(--ink); background:var(--bg); border:1px solid var(--line); border-radius:10px; padding:9px 11px; }
input.code { font-family:ui-monospace, Menlo, Consolas, monospace; text-transform:uppercase; }
textarea { min-height:110px; font-family:ui-monospace, Menlo, Consolas, monospace; font-size:14px; }
.row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:8px; }
button, a.btn { font:inherit; border-radius:10px; padding:9px 16px; border:1px solid var(--accent); background:var(--accent); color:var(--bg); cursor:pointer; text-decoration:none; display:inline-block; }
button.ghost, a.btn.ghost { background:transparent; color:var(--accent); }
button:disabled { opacity:.5; cursor:default; }
.totals { display:flex; gap:8px; flex-wrap:wrap; margin:8px 0 0; }
.totals span { background:var(--card); border:1px solid var(--line); border-radius:999px; padding:3px 12px; font-size:14px; }
.result { margin:10px 0; padding:10px 14px; border-radius:12px; white-space:pre-line; display:none; }
.result.ok { display:block; background:var(--accentbg); color:var(--accent); }
.result.bad { display:block; background:var(--warnbg); color:var(--warn); }
.empty { color:var(--soft); margin:8px 0; }
table { width:100%; border-collapse:collapse; font-size:14px; }
.scroll { overflow-x:auto; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:4px 12px; margin-top:10px; }
td, th { text-align:left; padding:7px 8px 7px 0; border-top:1px solid var(--line); white-space:nowrap; }
th { border-top:0; color:var(--soft); font-weight:500; }
`;

function addressText(o) {
  return [o.name, o.phone, o.street, [o.city, o.state, o.postcode].filter(Boolean).join(' '), 'Australia'].filter(Boolean).join('\n');
}

function checkCard(o) {
  return `
<div class="card${o.test ? ' test' : ''}">
  <div class="top">
    <span class="ref">${esc(o.ref)}</span>
    <span class="amt">${esc(formatAud(o.totalCents))}</span>
  </div>
  ${o.paypalCents ? `<div class="meta">By PayPal 贝宝: <b>${esc(formatAud(o.paypalCents))}</b> (fee included 含手续费)</div>` : ''}
  <div class="meta">${esc(o.qty)} x ${esc(o.product)} · ${esc(when(o.claimedAt))}
    ${o.proof ? '<span class="badge ok">Screenshot sent 已上传付款截图</span>' : ''}
    ${o.test ? '<span class="badge test">TEST 测试</span>' : ''}</div>
  <label class="tick"><input type="checkbox" name="received" value="${esc(o.ref)}"> Money received (Wise or PayPal) 已收到这笔款项</label>
  ${o.proof ? `<div class="row"><button type="button" class="ghost missing" data-ref="${esc(o.ref)}">Not in my account 没有收到这笔钱</button></div>` : ''}
</div>`;
}

const nightDay = (iso) => new Date(iso).toLocaleDateString('en-AU', { timeZone: 'Asia/Shanghai', day: 'numeric', month: 'short' });

function commissionTable(nights) {
  if (!nights.length) return '<p class="empty">No paid sale nights in the last 30 days. 近30天暂无。</p>';
  return `<div class="scroll"><table>
    <tr><th>Sale night 销售日</th><th>Boxes 盒数</th><th>Buyers paid you 买家付款</th><th>Shipping 运费</th><th>You keep 您的部分</th><th>Commission 佣金</th></tr>
    ${nights.map((n) => `<tr><td>${esc(nightDay(n.night))}</td><td>${esc(n.boxes)}</td><td class="amt">${esc(formatAud(n.paidCents))}</td>`
      + `<td>${esc(formatAud(n.shippingCents))}</td><td>${esc(formatAud(n.keepCents))}</td>`
      + `<td class="amt">${esc(formatAud(n.commissionCents))}${n.uncosted ? ` <span class="meta">(+${esc(n.uncosted)} boxes not priced yet 未定价)</span>` : ''}</td></tr>`).join('')}
  </table></div>`;
}

/** One parcel: a buyer's paid orders from one night, one address, one tracking number. */
function postCard(p) {
  return `
<div class="card${p.test ? ' test' : ''}">
  <div class="top">
    <span class="ref">${p.refs.map(esc).join(' + ')}</span>
    ${p.orders.length > 1 ? '<span class="badge ok">One parcel 合并为一个包裹</span>' : ''}
  </div>
  <div class="items">${p.orders.map((o) => `${esc(o.qty)} x ${esc(o.product)}`).join('<br>')}</div>
  ${p.test ? '<div class="meta"><span class="badge test">TEST, do not post 测试订单，请勿发货</span></div>' : ''}
  ${p.waiting.length ? `<div class="wait">Wait: ${p.waiting.map(esc).join(', ')} from this buyer isn't paid yet. Send it all in one parcel once it is.<span class="zh">该买家还有订单未付款，付款后请合并为一个包裹发货。</span></div>` : ''}
  <div class="addr">${esc(addressText(p))}</div>
  <div class="row">
    <button type="button" class="ghost copy" data-copy="${esc(addressText(p))}">Copy address 复制地址</button>
    <span class="meta">Paid 付款时间 ${esc(when(p.paidAt))}</span>
  </div>
  <div class="row"><input class="code" data-ref="${esc(p.refs[0])}" placeholder="Tracking number 运单号" autocomplete="off" spellcheck="false"></div>
</div>`;
}

export function renderSupplierPage(board, base) {
  const { toCheck, toPost, posted, totals, nights = [] } = board;
  const totalLine = totals.length
    ? `<div class="totals">${totals.map((t) => `<span>${esc(t.product)}: <b>${esc(t.qty)}</b> (${esc(t.parcels)} parcel${t.parcels === 1 ? '' : 's'} 个包裹)</span>`).join('')}</div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Orders to post · TCG Pack Bot</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <p class="brand">TCG Pack Bot</p>
  <h1>Orders to post <span class="zh">待发货订单</span></h1>
  <div class="intro">
    <ol>
      <li>Tick each payment once the money is in your Wise or PayPal, then press the button. The buyer is told straight away. Sent a screenshot but no money came? Press "Not in my account".<span class="zh">每笔款项到账（Wise 或 PayPal）后，请勾选并点击按钮，买家会马上收到通知。买家发了截图但钱没到账？请点“没有收到这笔钱”。</span></li>
      <li>Post each parcel. A buyer's orders from one night go in one parcel: write its order numbers (TCG-...) on it.<span class="zh">请按包裹发货：同一买家同一晚的订单合并为一个包裹，并在包裹上注明订单号（TCG-...）。</span></li>
      <li>Type each tracking number and press Save. Each buyer gets their tracking automatically.<span class="zh">填写每个订单的运单号并点击保存，买家会自动收到物流信息。</span></li>
    </ol>
  </div>

  <h2>1. Check payments <span class="n">${toCheck.length}</span><span class="zh">确认收款：金额和订单号都要对上</span></h2>
  ${toCheck.length ? toCheck.map(checkCard).join('') : '<p class="empty">Nothing waiting. 暂无待确认的付款。</p>'}
  ${toCheck.length ? '<div class="row"><button type="button" id="received">Mark received 确认已收款</button></div>' : ''}
  <div class="result" id="received-result"></div>

  <h2>2. To post <span class="n">${toPost.length}</span><span class="zh">待发货</span></h2>
  ${totalLine}
  ${toPost.length ? `<div class="row"><a class="btn ghost" href="${esc(base)}/csv">Download list (CSV) 下载表格</a></div>` : ''}
  ${toPost.length ? toPost.map(postCard).join('') : '<p class="empty">Nothing to post right now. 目前没有待发货的订单。</p>'}
  <div class="card">
    <b>Or paste a list</b><span class="zh">或者粘贴整张清单：每行一个订单号和运单号</span>
    <div class="row"><textarea id="paste" placeholder="TCG-AB12CD YT1234567890123&#10;TCG-EF34GH LX123456789CN"></textarea></div>
  </div>
  <div class="row"><button type="button" id="save">Save tracking 保存运单号</button></div>
  <div class="result" id="save-result"></div>

  <h2>3. Posted, last 30 days <span class="n">${posted.length}</span><span class="zh">已发货（近30天）</span></h2>
  ${posted.length ? `<div class="scroll"><table>
    <tr><th>Order 订单号</th><th>Name 收件人</th><th>Items 商品</th><th>Tracking 运单号</th><th>Posted 发货</th></tr>
    ${posted.map((o) => `<tr><td class="ref">${esc(o.ref)}</td><td>${esc(o.name)}</td><td>${esc(o.qty)} x ${esc(o.product)}</td><td>${esc(o.tracking || '')}</td><td>${esc(when(o.shippedAt))}</td></tr>`).join('')}
  </table></div>` : '<p class="empty">Nothing posted yet. 暂无。</p>'}

  <h2>4. Commission, last 30 days <span class="zh">佣金（近30天）：买家为每盒多付的部分归 TCG Pack Bot</span></h2>
  <p class="meta">For each paid box, buyers pay your box price plus our commission, and the shipping on top. You keep your box price and all the shipping; the commission is ours.<span class="zh">每售出一盒，买家支付您的单盒价格加上我们的佣金，另加运费。单盒价格和全部运费归您，佣金归 TCG Pack Bot。</span></p>
  ${commissionTable(nights)}
</main>
<script>
(function () {
  var base = ${JSON.stringify(base)};
  function show(id, ok, text) {
    var el = document.getElementById(id);
    el.className = 'result ' + (ok ? 'ok' : 'bad');
    el.textContent = text;
  }
  function post(path, body) {
    return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); });
  }
  var received = document.getElementById('received');
  if (received) received.addEventListener('click', function () {
    var refs = Array.prototype.map.call(document.querySelectorAll('input[name=received]:checked'), function (i) { return i.value; });
    if (!refs.length) return show('received-result', false, 'Tick at least one payment first. 请先勾选。');
    received.disabled = true;
    post('/received', { refs: refs }).then(function (r) {
      var lines = [(r.done || []).length + ' marked received. 已确认收款。'].concat(r.skipped || []);
      show('received-result', r.ok !== false && !(r.skipped || []).length, lines.join('\\n'));
      setTimeout(function () { location.reload(); }, 1800);
    }).catch(function () { received.disabled = false; show('received-result', false, 'Could not save, please try again. 保存失败，请重试。'); });
  });
  // Two taps, so a slip of the finger never sends a buyer a "we can't find your payment".
  document.querySelectorAll('button.missing').forEach(function (b) {
    b.addEventListener('click', function () {
      if (!b.dataset.armed) {
        b.dataset.armed = '1';
        b.textContent = 'Sure? Tap again 确定吗？请再点一次';
        return;
      }
      b.disabled = true;
      post('/missing', { refs: [b.dataset.ref] }).then(function (r) {
        var lines = [(r.done || []).length ? 'The buyer was asked to check their payment. 已通知买家核对付款。' : 'Nothing changed. 没有变化。'].concat(r.skipped || []);
        show('received-result', (r.done || []).length > 0, lines.join('\\n'));
        setTimeout(function () { location.reload(); }, 2200);
      }).catch(function () { b.disabled = false; show('received-result', false, 'Could not save, please try again. 保存失败，请重试。'); });
    });
  });
  document.getElementById('save').addEventListener('click', function () {
    var codes = {};
    document.querySelectorAll('input.code').forEach(function (i) { if (i.value.trim()) codes[i.dataset.ref] = i.value.trim(); });
    var paste = document.getElementById('paste').value;
    if (!Object.keys(codes).length && !paste.trim()) return show('save-result', false, 'Type a tracking number first. 请先填写运单号。');
    var button = this;
    button.disabled = true;
    post('/tracking', { codes: codes, paste: paste }).then(function (r) {
      var done = r.done || [];
      var failed = r.failed || [];
      var lines = [done.length + ' saved, buyers told. 已保存，买家已收到通知。'].concat(done, failed.length ? ['', 'Not saved 未保存:'].concat(failed) : []);
      show('save-result', !failed.length, lines.join('\\n'));
      button.disabled = false;
      if (done.length && !failed.length) setTimeout(function () { location.reload(); }, 2500);
    }).catch(function () { button.disabled = false; show('save-result', false, 'Could not save, please try again. 保存失败，请重试。'); });
  });
  document.querySelectorAll('button.copy').forEach(function (b) {
    b.addEventListener('click', function () {
      var text = b.dataset.copy;
      var done = function () { var t = b.textContent; b.textContent = 'Copied 已复制'; setTimeout(function () { b.textContent = t; }, 1500); };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () { window.prompt('Copy 复制:', text); });
      else window.prompt('Copy 复制:', text);
    });
  });
})();
</script>
</body>
</html>`;
}

export function renderSupplierMissing() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Link expired · TCG Pack Bot</title>
<style>body{margin:0;font:16px/1.5 -apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:#f6f4ee;color:#1d1c19}main{max-width:560px;margin:0 auto;padding:40px 16px}
@media (prefers-color-scheme: dark){body{background:#16130f;color:#f0ece2}}</style></head>
<body><main><h1>This link no longer works.</h1><p>Please ask Lachy for the new one.<br>此链接已失效，请向 Lachy 索取新链接。</p></main></body></html>`;
}
