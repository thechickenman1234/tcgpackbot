import crypto from 'node:crypto';
import { config } from '../config.js';
import { getMeta, setMeta } from './metaService.js';

/**
 * What a supplier-direct sale needs set up (supplierService): how buyers
 * pay the supplier (his Wise account for a bank transfer, and his PayPal),
 * PayPal's cut on his account, and the secret in his page's link. Kept apart
 * from supplierService so the payment message can read them without pulling
 * in everything the page does.
 */

const PAY_KEY = 'supplier_payment';
const FEE_KEY = 'supplier_paypal_fee';
const TOKEN_KEY = 'supplier_page_token';

// PayPal's cut on a payment from overseas into a China account (its C2 fee
// page, Nov 2026): 4.4% of what arrives, plus 30c in AUD.
const DEFAULT_FEE = { percent: 4.4, fixedCents: 30 };

/**
 * The supplier's details as buyers see them, or null:
 * { name, bsb, account, paypalMe, paypalEmail, extra }.
 */
export function supplierPayment() {
  try {
    const saved = JSON.parse(getMeta(PAY_KEY) || 'null');
    return saved?.name ? saved : null;
  } catch {
    return null;
  }
}

/** His PayPal as typed: a PayPal.me name or link, or the email on his PayPal. Throws when it's neither. */
function readPaypal(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { paypalEmail: text.toLowerCase() };
  const me = text.match(/^(?:https?:\/\/)?(?:www\.)?(?:paypal\.me\/|paypal\.com\/paypalme\/|@)?([A-Za-z0-9]{1,20})\/?$/i);
  if (me) return { paypalMe: me[1] };
  throw new Error('For PayPal, give his PayPal.me link (paypal.me/name) or his PayPal email.');
}

/** Checks and saves his details. Throws with a plain message when something's off. */
export function saveSupplierPayment({ name, bsb, account, paypal, extra }) {
  const clean = {
    name: String(name || '').trim(),
    bsb: String(bsb || '').replace(/[\s-]/g, ''),
    account: String(account || '').replace(/\s/g, ''),
    ...readPaypal(paypal),
    extra: String(extra || '').trim(),
  };
  if (!clean.name) throw new Error('The account name is needed: the bank checks it.');
  if (clean.bsb && !/^\d{6}$/.test(clean.bsb)) throw new Error('A BSB is 6 numbers, like 774-001.');
  if (clean.account && !/^\d{4,12}$/.test(clean.account)) throw new Error('The account number should be numbers only.');
  if (!(clean.bsb && clean.account) && !clean.paypalMe && !clean.paypalEmail && !clean.extra) {
    throw new Error('Give the BSB and account number, his PayPal, or another way to pay in the last box.');
  }
  if (clean.bsb) clean.bsb = `${clean.bsb.slice(0, 3)}-${clean.bsb.slice(3)}`;
  setMeta(PAY_KEY, JSON.stringify(clean));
  return clean;
}

// ---------------------------------------------------------------- PayPal

/** "paypal.me/name" or the email, as staff see it; empty without PayPal. */
export function paypalLabel(pay) {
  return pay?.paypalMe ? `paypal.me/${pay.paypalMe}` : pay?.paypalEmail || '';
}

/** PayPal's cut on his account: { percent, fixedCents }. */
export function supplierPaypalFee() {
  try {
    const saved = JSON.parse(getMeta(FEE_KEY) || 'null');
    if (saved && saved.percent >= 0 && saved.percent < 50 && saved.fixedCents >= 0) return saved;
  } catch {
    // A broken value falls back to the usual fee.
  }
  return { ...DEFAULT_FEE };
}

/** When his account's fee differs: percent, and the fixed fee in dollars. */
export function savePaypalFee({ percent, fixed }) {
  const fee = { percent: Number(percent), fixedCents: Math.round(Number(fixed) * 100) };
  if (!(fee.percent >= 0 && fee.percent < 50)) throw new Error('percent must be a number, like 4.4.');
  if (!(fee.fixedCents >= 0)) throw new Error('fixed must be dollars, like 0.30.');
  setMeta(FEE_KEY, JSON.stringify(fee));
  return fee;
}

/**
 * What a buyer sends by PayPal so the supplier still gets the full total.
 * PayPal takes its percent of everything that arrives, fee included, plus
 * the fixed fee, so $100 becomes $104.92 at 4.4% + 30c.
 */
export function paypalTotalCents(totalCents, fee = supplierPaypalFee()) {
  return Math.ceil((totalCents + fee.fixedCents) / (1 - fee.percent / 100));
}

/**
 * A link that opens PayPal with the amount filled in: his PayPal.me, or for
 * an email, PayPal's pay-now link, which carries the order reference too.
 */
export function paypalLink(pay, { amountCents, reference }) {
  const amount = (amountCents / 100).toFixed(2);
  if (pay?.paypalMe) return `https://paypal.me/${pay.paypalMe}/${amount}AUD`;
  if (pay?.paypalEmail) {
    const query = new URLSearchParams({
      cmd: '_xclick',
      business: pay.paypalEmail,
      item_name: `Order ${reference}`,
      amount,
      currency_code: 'AUD',
      no_shipping: '1',
    });
    return `https://www.paypal.com/cgi-bin/webscr?${query}`;
  }
  return null;
}

// ---------------------------------------------------------------- the page's key

/** The page's secret, made the first time it's asked for; fresh: a new one, and the old link stops working. */
export function supplierToken({ fresh = false } = {}) {
  let token = getMeta(TOKEN_KEY);
  if (!token || fresh) {
    token = crypto.randomBytes(18).toString('base64url');
    setMeta(TOKEN_KEY, token);
  }
  return token;
}

export function supplierLink({ fresh = false } = {}) {
  return `${config.publicUrl}/s/${supplierToken({ fresh })}`;
}

export function tokenMatches(given) {
  const token = getMeta(TOKEN_KEY);
  if (!token || !given) return false;
  const a = Buffer.from(String(token));
  const b = Buffer.from(String(given));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
