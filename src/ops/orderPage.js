import { config } from '../config.js';
import { getProductById } from '../services/productService.js';
import { addPaypalSurcharge } from '../services/paymentEmbed.js';
import { paypalLink, paypalTotalCents, supplierPayment } from '../services/supplierSettings.js';
import { parcelOrders } from '../services/supplierShipping.js';
import { formatAud } from '../utils/permissions.js';

/**
 * A buyer's own page for one claim, at tcgpackbot.com/o/<token> (Netlify
 * passes it through to the bot). The payment details in the ticket link to
 * it, and staff can send it by Instagram or text too. It's always live: the
 * exact total as it is now (a parcel's shipping can change), how to pay
 * while it's unpaid, then where it's up to, with the tracking.
 *
 * The link is the only key, so it shows nothing the ticket doesn't: no
 * address, no Discord name. A supplier-direct order also lists the other
 * orders in the buyer's parcel for that night, since they post together.
 */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const melbourne = (iso) => new Date(iso).toLocaleString('en-AU', {
  timeZone: 'Australia/Melbourne', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
});

const STYLE = `
:root { --ink:#1c1c1a; --soft:#66645d; --line:#e4e0d6; --bg:#f7f5ef; --card:#fff; --accent:#2f6f4f; --due:#7a4b0c; --duebg:#fbefd9; --wait:#5b5326; --waitbg:#f4f0da; --okbg:#e6f2ea; --stop:#8c2f2f; --stopbg:#f6e3e1; }
@media (prefers-color-scheme: dark) { :root { --ink:#f1ede3; --soft:#b6b0a2; --line:#3a352b; --bg:#17140f; --card:#221e17; --accent:#7fc79f; --due:#efc06e; --duebg:#3a2d18; --wait:#e2d7a0; --waitbg:#33301f; --okbg:#1f3328; --stop:#ef9a91; --stopbg:#3d2321; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width:600px; margin:0 auto; padding:28px max(16px, env(safe-area-inset-right)) 48px max(16px, env(safe-area-inset-left)); }
.brand { color:var(--soft); font-size:14px; margin:0; letter-spacing:.02em; }
h1 { font-size:26px; margin:4px 0 14px; }
.status { border-radius:12px; padding:14px 16px; margin-bottom:18px; }
.status > b:first-child { display:block; font-size:17px; }
.status.due { background:var(--duebg); color:var(--due); }
.status.wait { background:var(--waitbg); color:var(--wait); }
.status.ok { background:var(--okbg); color:var(--accent); }
.status.stop { background:var(--stopbg); color:var(--stop); }
.status a { color:inherit; font-weight:600; }
.card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:6px 16px; margin-bottom:18px; }
.line { display:flex; gap:12px; justify-content:space-between; padding:9px 0; border-top:1px solid var(--line); }
.line:first-child { border-top:0; }
.line .what { min-width:0; }
.line small { display:block; color:var(--soft); }
.line .amt { white-space:nowrap; font-variant-numeric:tabular-nums; }
.grand { font-weight:700; font-size:18px; border-top:1.5px solid var(--line); }
.pay { background:var(--card); border:1.5px solid var(--accent); border-radius:14px; padding:16px; margin-bottom:18px; }
.pay h2 { font-size:18px; margin:0 0 4px; }
.pay h3 { font-size:15px; margin:14px 0 2px; color:var(--soft); font-weight:600; }
.pay .row { display:flex; justify-content:space-between; gap:10px; align-items:center; padding:7px 0; border-top:1px solid var(--line); }
.pay .row span { color:var(--soft); }
.pay .row b { word-break:break-all; text-align:right; }
.pay ol { margin:6px 0 0; padding-left:20px; }
a.button { display:inline-block; margin-top:10px; background:var(--accent); color:var(--bg); text-decoration:none; font-weight:600; border-radius:10px; padding:10px 16px; }
button.copy { margin-left:8px; border:1px solid var(--line); background:transparent; color:var(--ink); border-radius:999px; padding:3px 10px; font:inherit; font-size:13px; cursor:pointer; }
.parcel h2 { font-size:16px; margin:10px 0 0; }
.tag { font-size:13px; border-radius:999px; padding:1px 9px; margin-left:6px; white-space:nowrap; }
.tag.paid { background:var(--okbg); color:var(--accent); }
.tag.due { background:var(--duebg); color:var(--due); }
.help { color:var(--soft); font-size:14px; }
.help a { color:var(--accent); }
`;

const copyRow = (label, value, shown = esc(value)) => `<div class="row"><span>${label}</span><b>${shown}<button class="copy" type="button" data-copy="${esc(value)}">Copy</button></b></div>`;

function trackingLink(order) {
  return order.direct
    ? `https://t.17track.net/en#nums=${encodeURIComponent(order.tracking_code)}`
    : `https://auspost.com.au/mypost/track/search?id=${encodeURIComponent(order.tracking_code)}`;
}

function ticketLink(order) {
  return order.thread_id ? `https://discord.com/channels/${config.guildId}/${order.thread_id}` : null;
}

function statusOf(order) {
  const ticket = ticketLink(order);
  const inTicket = ticket ? `<a href="${esc(ticket)}">your Discord ticket</a>` : 'your Discord ticket';
  if (order.status === 'cancelled') {
    return ['stop', 'This claim was cancelled.', 'If that\'s a mistake, message us and we\'ll sort it out.'];
  }
  if (order.status === 'shipped' || order.status === 'archived') {
    const code = order.tracking_code
      ? ` Tracking: <a href="${esc(trackingLink(order))}">${esc(order.tracking_code)}</a>`
      : '';
    return ['ok', 'On its way.', `${order.direct ? 'Posted from China.' : 'Posted.'}${code}`];
  }
  if (order.status === 'paid') {
    return ['ok', 'Paid. Thank you!', order.direct
      ? 'It\'s being packed and posted to you from China. The tracking shows here and in your ticket once it\'s sent.'
      : 'We\'ll post it with tracking. The tracking shows here and in your ticket once it\'s sent.'];
  }
  if (order.proof_at) {
    return ['wait', 'Payment screenshot received.', order.direct
      ? `Our supplier is checking his account. You'll see it here and in ${inTicket} once he confirms.`
      : `We're checking it now. You'll see it here and in ${inTicket} once it's confirmed.`];
  }
  return ['due', 'Waiting for your payment.',
    `Pay the exact amount below by <b>${esc(melbourne(order.payment_deadline_at))}</b> (Melbourne time), `
      + `then post a screenshot of the payment in ${inTicket}.`];
}

/** How to pay: the supplier's account for his orders, ours for the rest. */
function payBlock(order) {
  const ref = order.reference_code;
  const parts = [];
  if (order.direct) {
    const pay = supplierPayment();
    if (pay?.bsb && pay?.account) {
      parts.push('<h3>Bank transfer, from any Australian bank (free)</h3>',
        copyRow('Account name', pay.name),
        copyRow('BSB', pay.bsb),
        copyRow('Account number', pay.account),
        copyRow('Amount', (order.total_cents / 100).toFixed(2), esc(formatAud(order.total_cents))),
        copyRow('Description', ref));
      parts.push('<p class="help">The account is in our supplier\'s name, since he posts your order. Your bank may show that name: that\'s right.</p>');
    }
    const paypalCents = paypalTotalCents(order.total_cents);
    const paypal = pay ? paypalLink(pay, { amountCents: paypalCents, reference: ref }) : null;
    if (paypal) {
      parts.push(`<h3>${parts.length ? 'Or PayPal' : 'PayPal'}</h3>`,
        `<a class="button" href="${esc(paypal)}" rel="noopener">Pay ${esc(formatAud(paypalCents))} with PayPal</a>`,
        `<p class="help">Includes PayPal's fee. Put ${esc(ref)} in the note.</p>`);
    }
    if (pay?.extra) parts.push(`<p class="help">${esc(pay.extra)}</p>`);
    if (!parts.length) parts.push('<p>The payment details are on their way to your ticket. Please wait for them before paying.</p>');
  } else {
    parts.push(copyRow('PayID', config.payId),
      copyRow('Amount', (order.total_cents / 100).toFixed(2), esc(formatAud(order.total_cents))),
      copyRow('Description', ref));
    if (config.paypalEmail) {
      parts.push('<h3>Or PayPal</h3>',
        copyRow('PayPal', config.paypalEmail),
        `<div class="row"><span>Amount</span><b>${esc(formatAud(addPaypalSurcharge(order.total_cents)))}</b></div>`,
        '<p class="help">Includes PayPal\'s fee.</p>');
    }
  }
  return `
<section class="pay">
  <h2>How to pay</h2>
  <ol>
    <li>Pay the <b>exact amount</b> for the way you pick.</li>
    <li>Put <b>${esc(ref)}</b> in the payment description. That's how your payment is found.</li>
    <li>Post a screenshot of the payment in your Discord ticket.</li>
  </ol>
  ${parts.join('\n  ')}
</section>`;
}

/** The buyer's other orders in the same parcel tonight, with this one. */
function parcelBlock(order) {
  if (!order.direct || order.sale_id == null || !['pending', 'paid'].includes(order.status)) return '';
  const parcel = parcelOrders(order.buyer_id, order.sale_id);
  if (parcel.length < 2) return '';
  const rows = parcel.map((o) => `<div class="line"><div class="what">${esc(o.reference_code)}${o.id === order.id ? ' (this page)' : ''}`
    + `<small>${esc(o.quantity)} × ${esc(o.product_name)}</small></div>`
    + `<div class="amt">${esc(formatAud(o.total_cents))}<span class="tag ${o.status === 'paid' ? 'paid' : 'due'}">${o.status === 'paid' ? 'paid' : 'to pay'}</span></div></div>`);
  return `
<section class="card parcel">
  <h2>Everything in your parcel</h2>
  ${rows.join('')}
  <p class="help">It all ships together once every order is paid. Each order is paid on its own, with its own reference.</p>
</section>`;
}

export function renderOrderPage(order) {
  const product = getProductById(order.product_id);
  const name = product?.display_name || order.product_name;
  const [state, headline, detail] = statusOf(order);
  const items = order.unit_price_cents * order.quantity;
  const mates = order.direct ? parcelOrders(order.buyer_id, order.sale_id, { excludeId: order.id }).filter((o) => o.id < order.id) : [];
  const shippingNote = order.direct
    ? (mates.length ? `Same parcel as ${mates.map((o) => esc(o.reference_code)).join(', ')}, so just the extra` : 'From China, tracked')
    : (order.shipping_method === 'express' ? 'Express' : 'Standard');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Order ${esc(order.reference_code)} · TCG Pack Bot</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="brand">TCG Pack Bot · Claim sale order</p>
<h1>Order ${esc(order.reference_code)}</h1>
<div class="status ${state}"><b>${headline}</b>${detail}</div>
<section class="card">
  <div class="line"><div class="what">${esc(order.quantity)} × ${esc(name)}<small>${esc(formatAud(order.unit_price_cents))} each</small></div><div class="amt">${esc(formatAud(items))}</div></div>
  <div class="line"><div class="what">Shipping<small>${shippingNote}</small></div><div class="amt">${esc(formatAud(order.shipping_cents || 0))}</div></div>
  <div class="line grand"><div class="what">Total</div><div class="amt">${esc(formatAud(order.total_cents))}</div></div>
</section>
${order.status === 'pending' && !order.proof_at ? payBlock(order) : ''}
${parcelBlock(order)}
<p class="help">Questions? Quote ${esc(order.reference_code)} in your ticket, or message us on Instagram <a href="https://instagram.com/tcgpackbot">@tcgpackbot</a> or WhatsApp <a href="https://wa.me/61423596688">+61 423 596 688</a>.</p>
</main>
<script>
document.querySelectorAll('button.copy').forEach(function (b) {
  b.addEventListener('click', function () {
    var done = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy'; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(b.dataset.copy).then(done, done); else done();
  });
});
</script>
</body>
</html>`;
}

export function renderOrderMissing() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Order not found · TCG Pack Bot</title><style>${STYLE}</style></head>
<body><main><p class="brand">TCG Pack Bot</p><h1>We couldn't find that order</h1><p class="help">Check the link in your ticket, or ask us on Instagram <a href="https://instagram.com/tcgpackbot">@tcgpackbot</a> and we'll send it again.</p></main></body></html>`;
}
