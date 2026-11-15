import crypto from 'node:crypto';
import { getDb } from '../db/database.js';
import { generateOrderReference } from '../utils/orderRef.js';
import { addDaysIso, addHoursIso, nowIso } from '../utils/permissions.js';
import { config } from '../config.js';
import { ensureBuyer } from './buyerService.js';
import {
  getProductById, getProductTiers, releaseStock, reserveStock, resolveTierPricing, setProductActive,
} from './productService.js';
import { directShippingCents, parcelOrders, parcelShippingCents, saleIdForClaim } from './supplierShipping.js';

export function getOrderById(id) {
  return getDb().prepare('SELECT * FROM orders WHERE id = ?').get(id);
}

export function getOrderByReference(referenceCode) {
  return getDb().prepare('SELECT * FROM orders WHERE reference_code = ?').get(referenceCode);
}

export function getOrderByThreadId(threadId) {
  return getDb().prepare('SELECT * FROM orders WHERE thread_id = ?').get(threadId);
}

export function getOrderByPageToken(token) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(token || ''))) return null;
  return getDb().prepare('SELECT * FROM orders WHERE page_token = ?').get(token) || null;
}

/** The buyer's own order page (ops/orderPage.js), its link made the first time it's asked for. */
export function orderPageUrl(order) {
  let token = order.page_token || getOrderById(order.id)?.page_token;
  if (!token) {
    token = crypto.randomBytes(16).toString('base64url');
    getDb().prepare('UPDATE orders SET page_token = COALESCE(page_token, ?) WHERE id = ?').run(token, order.id);
    token = getOrderById(order.id).page_token;
  }
  return `${config.quoteBaseUrl}/o/${token}`;
}

export function getPendingOrderForBuyerProduct(buyerId, productId) {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE buyer_id = ? AND product_id = ? AND status = 'pending'
    LIMIT 1
  `).get(buyerId, productId);
}

/** @deprecated use getPendingOrderForBuyerProduct â€” kept for callers expecting open pending/paid */
export function hasOpenOrderForBuyerProduct(buyerId, productId) {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE buyer_id = ? AND product_id = ? AND status IN ('pending', 'paid')
    LIMIT 1
  `).get(buyerId, productId);
}

/** Units already claimed by this buyer for the product (excludes cancelled). */
export function getBuyerClaimedQuantity(buyerId, productId) {
  const row = getDb().prepare(`
    SELECT COALESCE(SUM(quantity), 0) AS total
    FROM orders
    WHERE buyer_id = ? AND product_id = ? AND status NOT IN ('cancelled')
  `).get(buyerId, productId);
  return row?.total ?? 0;
}

function assertWithinLimit(buyerId, product, quantity) {
  const maxPerBuyer = product.max_per_buyer;
  if (maxPerBuyer == null || maxPerBuyer <= 0) return { ok: true };

  const already = getBuyerClaimedQuantity(buyerId, product.id);
  if (already + quantity > maxPerBuyer) {
    return {
      ok: false,
      reason: 'limit',
      maxPerBuyer,
      already,
      remaining: Math.max(0, maxPerBuyer - already),
    };
  }
  return { ok: true };
}

/**
 * Create a new claim, or top up an existing pending claim for the same product.
 */
/**
 * A late claim is the same claim at a markup. Applied after tier pricing
 * so it lands on whatever the buyer would otherwise have paid, including
 * any volume tier, rather than only on the headline price.
 */
function applyLateMarkup(priceCents, lateMarkupPercent) {
  if (!lateMarkupPercent) return priceCents;
  return Math.round(priceCents * (1 + lateMarkupPercent / 100));
}

/**
 * Shipping on an order: the flat Standard or Express fee, or for a product
 * the supplier posts himself, his price for that many boxes (supplierShipping).
 */
function shippingCentsFor(product, quantity, method) {
  if (product?.direct) return directShippingCents(product, quantity);
  return method === 'express' ? config.expressShippingCents : config.standardShippingCents;
}

export function createClaimOrder({ buyerId, product, quantity, claimMessageId, lateMarkupPercent = 0 }) {
  ensureBuyer(buyerId);

  const pending = getPendingOrderForBuyerProduct(buyerId, product.id);
  if (pending) {
    return topUpPendingOrder({ order: pending, product, quantity, claimMessageId, lateMarkupPercent });
  }

  const limit = assertWithinLimit(buyerId, product, quantity);
  if (!limit.ok) return limit;

  const reserved = reserveStock(product.id, quantity);
  if (!reserved) {
    return { ok: false, reason: 'sold_out' };
  }

  const claimedAt = new Date();
  const referenceCode = generateOrderReference();
  const tier = resolveTierPricing(product, quantity);
  const pricing = { ...tier, priceCents: applyLateMarkup(tier.priceCents, lateMarkupPercent) };
  // Shipping isn't finalized yet — the buyer picks Standard/Express after the
  // intake form. Provisionally use Standard so the order has a sane total
  // if anything reads it before that choice is made. A supplier-direct
  // order has no choice to make: it joins the buyer's parcel for the night
  // and pays only the shipping its boxes add.
  const saleId = product.direct ? saleIdForClaim(product.id, claimedAt.toISOString()) : null;
  const provisionalShippingCents = product.direct
    ? parcelShippingCents(product, quantity, parcelOrders(buyerId, saleId))
    : shippingCentsFor(product, quantity, null);
  const totalCents = pricing.priceCents * quantity + provisionalShippingCents;

  const result = getDb().prepare(`
    INSERT INTO orders (
      reference_code, buyer_id, product_id, product_name, quantity,
      unit_price_cents, shipping_cents, total_cents, status, claim_message_id,
      claimed_at, payment_deadline_at, source, direct, sale_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
  `).run(
    referenceCode,
    buyerId,
    product.id,
    product.name,
    quantity,
    pricing.priceCents,
    provisionalShippingCents,
    totalCents,
    claimMessageId,
    claimedAt.toISOString(),
    addHoursIso(config.paymentDeadlineHours, claimedAt),
    lateMarkupPercent ? 'late' : 'claim',
    product.direct ? 1 : 0,
    saleId,
  );

  return { ok: true, order: getOrderById(result.lastInsertRowid), toppedUp: false, late: Boolean(lateMarkupPercent) };
}

export function topUpPendingOrder({ order, product, quantity, claimMessageId = null, lateMarkupPercent = 0 }) {
  if (!order || order.status !== 'pending') {
    return { ok: false, reason: 'invalid_status', order };
  }

  const limit = assertWithinLimit(order.buyer_id, product, quantity);
  if (!limit.ok) return limit;

  const reserved = reserveStock(product.id, quantity);
  if (!reserved) {
    return { ok: false, reason: 'sold_out' };
  }

  const newQuantity = order.quantity + quantity;
  const tier = resolveTierPricing(product, newQuantity);
  // Otherwise claiming one during the sale and topping up during the late
  // window would buy the whole lot at the old price.
  const pricing = { ...tier, priceCents: applyLateMarkup(tier.priceCents, lateMarkupPercent) };
  // Keep whatever shipping method they already chose, if any — only fall
  // back to Standard if they haven't picked one yet. A supplier-direct order
  // is re-priced for its parcel's new number of boxes.
  const shippingCents = order.direct
    ? parcelShippingCents(product, newQuantity, parcelOrders(order.buyer_id, order.sale_id, { excludeId: order.id }))
    : shippingCentsFor(null, newQuantity, order.shipping_method);
  const totalCents = pricing.priceCents * newQuantity + shippingCents;

  getDb().prepare(`
    UPDATE orders
    SET quantity = ?,
        unit_price_cents = ?,
        shipping_cents = ?,
        total_cents = ?,
        product_name = ?,
        claim_message_id = COALESCE(?, claim_message_id),
        label_reference = NULL
    WHERE id = ? AND status = 'pending'
  `).run(
    newQuantity,
    pricing.priceCents,
    shippingCents,
    totalCents,
    product.name,
    claimMessageId,
    order.id,
  );

  return {
    ok: true,
    order: getOrderById(order.id),
    toppedUp: true,
    added: quantity,
  };
}

/**
 * Staff fixing how many an order is for (a claim of 20 that meant 10).
 *
 * Stock moves by the difference without switching the product on or off,
 * and without the limits a buyer's claim has: staff know what they're doing.
 * The price per unit stays what they claimed at, unless the product has
 * bulk tiers, which are read again for the new number. A custom label goes
 * back to the default so it prints the new number. Shipped orders can't
 * change.
 */
export function changeOrderQuantity(orderId, newQuantity) {
  const order = getOrderById(orderId);
  if (!order) return { ok: false, reason: 'not_found' };
  if (!['pending', 'paid'].includes(order.status)) return { ok: false, reason: 'invalid_status', order };
  if (!Number.isInteger(newQuantity) || newQuantity < 1) return { ok: false, reason: 'bad_quantity', order };
  const diff = newQuantity - order.quantity;
  if (!diff) return { ok: true, order, before: order, diff: 0 };

  const product = getProductById(order.product_id);
  let unit = order.unit_price_cents;
  if (product && getProductTiers(product)) {
    const markup = order.source === 'late' ? (product.late_markup_percent || config.lateMarkupPercent) : 0;
    unit = applyLateMarkup(resolveTierPricing(product, newQuantity).priceCents, markup);
  }

  // The supplier charges by the box, so his shipping follows the new number
  // (the rest of the buyer's parcel for the night stays as it is).
  const shipping = order.direct && product
    ? parcelShippingCents(product, newQuantity, parcelOrders(order.buyer_id, order.sale_id, { excludeId: order.id }))
    : order.shipping_cents;

  const db = getDb();
  db.transaction(() => {
    db.prepare('UPDATE products SET quantity_available = MAX(0, quantity_available - ?), updated_at = ? WHERE id = ?')
      .run(diff, nowIso(), order.product_id);
    db.prepare(`UPDATE orders SET quantity = ?, unit_price_cents = ?, shipping_cents = ?, total_cents = ?,
      label_reference = NULL WHERE id = ?`)
      .run(newQuantity, unit, shipping, unit * newQuantity + shipping, orderId);
  })();
  return { ok: true, order: getOrderById(orderId), before: order, diff };
}

/** Orders this buyer has that have not gone out yet — pending or paid. */
export function getUnshippedOrdersForBuyer(buyerId, excludeOrderId = null) {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE buyer_id = ?
      AND status IN ('pending', 'paid')
      AND id != COALESCE(?, -1)
    ORDER BY claimed_at ASC
  `).all(buyerId, excludeOrderId);
}

// setCombinedShipping used to live here. Buyers could fold a new claim
// into a parcel they already had waiting and pay no shipping on it, which
// made every order a special case when packing and left a zeroed shipping
// figure that could not be reconciled afterwards. Orders are shipped and
// charged individually now. The combined_with column stays so historical
// orders still read correctly.

export function attachThread(orderId, threadId) {
  getDb().prepare('UPDATE orders SET thread_id = ? WHERE id = ?').run(threadId, orderId);
}

/**
 * Locks in the buyer's chosen shipping method (standard/express) and
 * recalculates the order total using the flat fee for that method —
 * replacing whatever provisional/product-based shipping was on there before.
 */
export function setShippingMethod(orderId, method) {
  if (!['standard', 'express'].includes(method)) {
    return { ok: false, reason: 'invalid_method' };
  }

  const order = getOrderById(orderId);
  if (!order || order.status !== 'pending') {
    return { ok: false, reason: 'invalid_status', order };
  }
  // The supplier posts these himself, at his price: no Standard or Express.
  if (order.direct) return { ok: false, reason: 'direct', order };

  const shippingCents = shippingCentsFor(null, order.quantity, method);
  const totalCents = order.unit_price_cents * order.quantity + shippingCents;

  getDb().prepare(`
    UPDATE orders SET shipping_method = ?, shipping_cents = ?, total_cents = ? WHERE id = ?
  `).run(method, shippingCents, totalCents, orderId);

  return { ok: true, order: getOrderById(orderId) };
}

export function markPaid(orderId) {
  const order = getOrderById(orderId);
  if (!order || order.status !== 'pending') {
    return { ok: false, reason: 'invalid_status', order };
  }

  getDb().prepare(`
    UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ?
  `).run(nowIso(), orderId);

  return { ok: true, order: getOrderById(orderId) };
}

export function markShipped(orderId, trackingCode = null) {
  const order = getOrderById(orderId);
  if (!order || order.status !== 'paid') {
    return { ok: false, reason: 'invalid_status', order };
  }

  const shippedAt = new Date();
  getDb().prepare(`
    UPDATE orders
    SET status = 'shipped',
        shipped_at = ?,
        archive_at = ?,
        tracking_code = COALESCE(?, tracking_code)
    WHERE id = ?
  `).run(
    shippedAt.toISOString(),
    addDaysIso(config.archiveDaysAfterShipped, shippedAt),
    trackingCode,
    orderId,
  );

  return { ok: true, order: getOrderById(orderId) };
}

/**
 * Attach a tracking code without changing status. Used by the bulk import so
 * a code can be recorded even when an order is not in a shippable state yet.
 */
export function setTrackingCode(orderId, trackingCode) {
  getDb().prepare('UPDATE orders SET tracking_code = ? WHERE id = ?')
    .run(trackingCode, orderId);
  return getOrderById(orderId);
}

export function markArchived(orderId) {
  getDb().prepare(`
    UPDATE orders SET status = 'archived', archived_at = ? WHERE id = ?
  `).run(nowIso(), orderId);
  return getOrderById(orderId);
}

/**
 * Moves a claim onto another product at the same price, for a buyer who
 * paid for one box and wants its sister instead (Day UPC for Night, 15 Nov).
 * The money stays exactly as it is, so both products must cost buyers the
 * same. Stock follows the box: the old product gets it back (switched on
 * again just as a cancel would), the new one gives it up.
 *
 * `takeFromId` is the same buyer's pending claim on the new product, which
 * is cancelled here and its box moved across instead of coming out of
 * stock. Doing both in one go means a sold-out product's last box never
 * reopens in between for somebody else to claim.
 */
export function swapOrderProduct(orderId, newProductId, { takeFromId = null } = {}) {
  const order = getOrderById(orderId);
  if (!order) return { ok: false, reason: 'not_found' };
  if (!['pending', 'paid'].includes(order.status)) return { ok: false, reason: 'invalid_status', order };
  const from = getProductById(order.product_id);
  const to = getProductById(newProductId);
  if (!to) return { ok: false, reason: 'no_product', order };
  if (to.id === order.product_id) return { ok: false, reason: 'same_product', order };
  if (order.direct || to.direct) return { ok: false, reason: 'direct', order };
  if (!from || from.price_cents !== to.price_cents) return { ok: false, reason: 'price_differs', order };

  let take = null;
  if (takeFromId) {
    take = getOrderById(takeFromId);
    const fits = take && take.id !== order.id && take.status === 'pending' && take.product_id === to.id
      && take.buyer_id === order.buyer_id && take.quantity === order.quantity;
    if (!fits) return { ok: false, reason: 'bad_take_from', order };
  } else if ((to.quantity_available ?? 0) < order.quantity) {
    return { ok: false, reason: 'no_stock', order };
  }

  const db = getDb();
  db.transaction(() => {
    const now = nowIso();
    if (take) {
      db.prepare(`
        UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancel_reason = ? WHERE id = ?
      `).run(now, `Moved onto ${order.reference_code}`, take.id);
    } else {
      db.prepare('UPDATE products SET quantity_available = quantity_available - ?, updated_at = ? WHERE id = ?')
        .run(order.quantity, now, to.id);
      if (to.quantity_available - order.quantity <= 0) setProductActive(to.id, false);
    }
    // The cost snapshot follows the product too, so profit reads the new
    // box's cost (or fills in when that product's cost is first set).
    const costKnown = to.cost_cents !== null && to.cost_cents !== undefined;
    db.prepare(`
      UPDATE orders SET product_id = ?, product_name = ?, unit_cost_cents = ?, unit_cost_actual = ?,
        label_reference = NULL
      WHERE id = ?
    `).run(to.id, to.name, costKnown ? to.cost_cents : null, costKnown ? (to.cost_actual ? 1 : 0) : null, order.id);
    releaseStock(from.id, order.quantity);
  })();

  return {
    ok: true,
    order: getOrderById(order.id),
    before: order,
    from: getProductById(from.id),
    to: getProductById(to.id),
    took: take ? getOrderById(take.id) : null,
  };
}

export function cancelOrder(orderId, reason, { reactivateStock = true } = {}) {
  const order = getOrderById(orderId);
  if (!order || order.status !== 'pending') {
    return { ok: false, reason: 'invalid_status', order };
  }

  getDb().prepare(`
    UPDATE orders
    SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?
    WHERE id = ?
  `).run(nowIso(), reason, orderId);

  releaseStock(order.product_id, order.quantity, { reactivate: reactivateStock });
  return { ok: true, order: getOrderById(orderId) };
}

/** Pending orders past their deadline. One with a payment screenshot waiting on staff is never expired. */
export function getExpiredUnpaidOrders() {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE status = 'pending' AND payment_deadline_at <= ? AND proof_at IS NULL
  `).all(nowIso());
}

/**
 * Unpaid claims with no payment screenshot, soonest deadline first: the
 * orders the deadline job will cancel, and their buyers it will ban, next.
 */
export function listOrdersAtRiskOfBan() {
  return getDb().prepare(`
    SELECT o.*, b.name AS buyer_name FROM orders o LEFT JOIN buyers b ON b.discord_id = o.buyer_id
    WHERE o.status = 'pending' AND o.proof_at IS NULL
    ORDER BY o.payment_deadline_at ASC
  `).all();
}

/** Unpaid claims held by a payment screenshot: safe from a ban until staff check them. */
export function countHeldOrders() {
  return getDb().prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending' AND proof_at IS NOT NULL").get().n;
}

/**
 * The buyer posted a payment screenshot: hold the order until staff check it.
 * Returns false when it is not pending or an earlier screenshot is already held.
 */
export function markProofPosted(orderId, messageId) {
  const res = getDb().prepare(`
    UPDATE orders SET proof_at = ?, proof_message_id = ?
    WHERE id = ? AND status = 'pending' AND proof_at IS NULL
  `).run(nowIso(), messageId, orderId);
  return res.changes > 0;
}

/**
 * Staff said the screenshot doesn't show a payment: drop the hold and give
 * the buyer until at least `minDeadlineIso` to send the right one, with a
 * fresh reminder before then.
 */
export function clearProof(orderId, minDeadlineIso) {
  getDb().prepare(`
    UPDATE orders
    SET proof_at = NULL,
        proof_message_id = NULL,
        proof_overdue_pinged_at = NULL,
        reminder_sent_at = NULL,
        payment_deadline_at = MAX(payment_deadline_at, ?)
    WHERE id = ? AND status = 'pending'
  `).run(minDeadlineIso, orderId);
  return getOrderById(orderId);
}

/** Staff's own label text for an order (/label); null goes back to the default. */
export function setLabelReference(orderId, text) {
  getDb().prepare('UPDATE orders SET label_reference = ? WHERE id = ?').run(text || null, orderId);
  return getOrderById(orderId);
}

/** Orders still to be packed (pending or paid), newest first. */
export function listOpenOrders(limit = 300) {
  return getDb().prepare(`
    SELECT * FROM orders WHERE status IN ('pending', 'paid')
    ORDER BY claimed_at DESC LIMIT ?
  `).all(limit);
}

/** Held orders (screenshot posted) now past their deadline that staff haven't been pinged about. */
export function getOverdueHeldOrders() {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE status = 'pending' AND proof_at IS NOT NULL
      AND payment_deadline_at <= ? AND proof_overdue_pinged_at IS NULL
  `).all(nowIso());
}

export function markOverduePinged(orderId) {
  getDb().prepare('UPDATE orders SET proof_overdue_pinged_at = ? WHERE id = ?').run(nowIso(), orderId);
}

/** Pending orders whose deadline is within the reminder window and not yet reminded. */
export function getOrdersNeedingPaymentReminder() {
  const hours = config.paymentReminderHoursBefore;
  if (!hours || hours <= 0) return [];

  const now = new Date();
  const reminderWindowEnd = now.toISOString();
  const reminderWindowStart = new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString();

  return getDb().prepare(`
    SELECT * FROM orders
    WHERE status = 'pending'
      AND reminder_sent_at IS NULL
      AND proof_at IS NULL
      AND payment_deadline_at > ?
      AND payment_deadline_at <= ?
  `).all(reminderWindowEnd, reminderWindowStart);
}

export function markReminderSent(orderId) {
  getDb().prepare(`
    UPDATE orders SET reminder_sent_at = ? WHERE id = ?
  `).run(nowIso(), orderId);
}

export function getOrdersReadyToArchive() {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE status = 'shipped' AND archive_at IS NOT NULL AND archive_at <= ?
  `).all(nowIso());
}

export function listOrdersByBuyer(buyerId) {
  return getDb()
    .prepare('SELECT * FROM orders WHERE buyer_id = ? ORDER BY claimed_at DESC')
    .all(buyerId);
}

export function listPendingOrdersByBuyer(buyerId) {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE buyer_id = ? AND status = 'pending'
    ORDER BY claimed_at DESC
  `).all(buyerId);
}

/** Paid orders that haven't been included in a label export yet. */
export function getPaidUnexportedOrders() {
  return getDb().prepare(`
    SELECT * FROM orders WHERE status = 'paid' AND exported_at IS NULL ORDER BY paid_at ASC
  `).all();
}

/**
 * A buyer's paid, not-yet-shipped orders. When several go in one parcel they
 * all take the same tracking code, which is the normal case.
 */
export function getPaidOrdersForBuyer(buyerId) {
  return getDb().prepare(`
    SELECT * FROM orders WHERE buyer_id = ? AND status = 'paid' ORDER BY paid_at ASC
  `).all(buyerId);
}

/**
 * Puts a shipped order back to paid. The escape hatch for marking something
 * shipped by mistake - especially in bulk, where one wrong pick can move
 * dozens of orders at once.
 *
 * shipped_at and archive_at are cleared so the seven day auto-archive timer
 * stops and the thread stays open. Any tracking code is kept: if it was
 * real it is still real, and /shipped will overwrite it if it wasn't.
 */
export function unshipOrder(orderId) {
  const order = getOrderById(orderId);
  if (!order || order.status !== 'shipped') {
    return { ok: false, reason: 'invalid_status', order };
  }

  getDb().prepare(`
    UPDATE orders SET status = 'paid', shipped_at = NULL, archive_at = NULL WHERE id = ?
  `).run(orderId);

  return { ok: true, order: getOrderById(orderId) };
}

/**
 * Everything claimed but not yet posted, whether it has been paid for or
 * not. This is the number to order from the supplier: a pending claim is
 * still someone expecting a box, and buying one spare is cheaper than
 * telling somebody the sale is off.
 */
export function getClaimedTotals(sinceIso = null) {
  return getDb().prepare(`
    SELECT
      product_name,
      SUM(CASE WHEN status = 'pending' THEN quantity ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'paid'    THEN quantity ELSE 0 END) AS paid,
      SUM(quantity) AS total,
      COUNT(DISTINCT buyer_id) AS buyers,
      MIN(claimed_at) AS oldest,
      MAX(claimed_at) AS newest
    FROM orders
    WHERE status IN ('pending', 'paid')
      AND (? IS NULL OR claimed_at >= ?)
    GROUP BY product_name
    ORDER BY total DESC
  `).all(sinceIso, sinceIso);
}

/** Per-buyer breakdown for one product, unpaid first so chasing is easy. */
export function getClaimsForProduct(productName, sinceIso = null) {
  return getDb().prepare(`
    SELECT buyer_id, product_name, status, SUM(quantity) AS quantity, MIN(claimed_at) AS claimed_at
    FROM orders
    WHERE status IN ('pending', 'paid') AND LOWER(product_name) = LOWER(?)
      AND (? IS NULL OR claimed_at >= ?)
    GROUP BY buyer_id, status
    ORDER BY status ASC, quantity DESC
  `).all(productName, sinceIso, sinceIso);
}

/**
 * Lifetime numbers for the website's trust counters: every order that was
 * actually paid, however far it has got since. Lachy's own test orders are
 * left out by buyer id, because they were never sales.
 */
export function getLifetimeTotals(excludeBuyerIds = []) {
  const db = getDb();
  const not = excludeBuyerIds.length ? `AND buyer_id NOT IN (${excludeBuyerIds.map(() => '?').join(', ')})` : '';
  const sold = `status IN ('paid', 'shipped', 'archived') ${not}`;

  const totals = db.prepare(`
    SELECT
      COUNT(*) AS orders,
      COALESCE(SUM(quantity), 0) AS boxes,
      COALESCE(SUM(total_cents), 0) AS revenue_cents,
      COUNT(DISTINCT buyer_id) AS buyers,
      MIN(claimed_at) AS first_order,
      MAX(claimed_at) AS last_order
    FROM orders WHERE ${sold}
  `).get(...excludeBuyerIds);

  const repeat = db.prepare(`
    SELECT COUNT(*) AS buyers FROM (
      SELECT buyer_id FROM orders WHERE ${sold} GROUP BY buyer_id HAVING COUNT(*) > 1
    )
  `).get(...excludeBuyerIds);

  const bySource = db.prepare(`
    SELECT source, COUNT(*) AS orders, SUM(quantity) AS boxes
    FROM orders WHERE ${sold} GROUP BY source ORDER BY boxes DESC
  `).all(...excludeBuyerIds);

  const byProduct = db.prepare(`
    SELECT product_name AS product, SUM(quantity) AS boxes
    FROM orders WHERE ${sold} GROUP BY product_name ORDER BY boxes DESC
  `).all(...excludeBuyerIds);

  return { ...totals, repeat_buyers: repeat.buyers, by_source: bySource, by_product: byProduct };
}

/**
 * Everyone who has ever paid for anything. Synthetic ids from /logsale are
 * filtered out by the caller, since they belong to people who are not on
 * Discord at all.
 */
export function getAllPayingBuyerIds() {
  return getDb().prepare(`
    SELECT DISTINCT buyer_id FROM orders
    WHERE status IN ('paid', 'shipped', 'archived')
  `).all().map((r) => r.buyer_id);
}

/** Shipped orders, most recent first — what /unship offers in its dropdown. */
export function getRecentlyShippedOrders(limit = 50) {
  return getDb().prepare(`
    SELECT * FROM orders WHERE status = 'shipped'
    ORDER BY shipped_at DESC LIMIT ?
  `).all(limit);
}

/**
 * Every order that belongs in the accounting sheet. Pending orders are left
 * out because nobody has paid for them yet, and cancelled ones never
 * happened. Archived orders stay in because the money was still real.
 */
export function getSyncableOrders() {
  return getDb().prepare(`
    SELECT * FROM orders
    WHERE status IN ('paid', 'shipped', 'archived')
    ORDER BY paid_at ASC
  `).all();
}

/** Every paid order, regardless of whether it's been exported before. */
/** Paid orders Lachy posts himself: all but the ones the supplier posts. */
export function getOwnPaidOrders() {
  return getAllPaidOrders().filter((o) => !o.direct);
}

export function getAllPaidOrders() {
  return getDb().prepare(`
    SELECT * FROM orders WHERE status = 'paid' ORDER BY paid_at ASC
  `).all();
}

export function markExported(orderIds) {
  if (!orderIds.length) return;
  const ts = nowIso();
  const stmt = getDb().prepare('UPDATE orders SET exported_at = ? WHERE id = ?');
  const runMany = getDb().transaction((ids) => {
    for (const id of ids) stmt.run(ts, id);
  });
  runMany(orderIds);
}
