import { EmbedBuilder } from 'discord.js';
import { config } from '../config.js';
import { formatAud } from '../utils/permissions.js';
import { orderPageUrl } from './orderService.js';
import { paypalLink, paypalTotalCents, supplierPayment } from './supplierSettings.js';
import { parcelOrders } from './supplierShipping.js';

export function formatShipTo({ name, phone, shippingAddress, city, state, zip }) {
  return [
    name,
    phone,
    shippingAddress,
    [city, state, zip].filter(Boolean).join(', '),
  ].filter(Boolean).join('\n');
}

/**
 * PayPal charges the seller a fee (default 2.9% + $0.30). Since the buyer
 * covers it here, this adds that surcharge on top of the base total so the
 * seller still nets the full order amount after PayPal takes its cut.
 */
export function addPaypalSurcharge(totalCents) {
  const feeCents = Math.round(totalCents * (config.paypalFeePercent / 100)) + config.paypalFeeFlatCents;
  return totalCents + feeCents;
}

/**
 * A supplier-direct order (supplierService): pay the supplier, by bank
 * transfer to his Wise account or by PayPal with its fee on top; shipping at
 * his price for that many boxes, posted from China with tracking. Same
 * screenshot rule and deadline as every other order.
 */
function buildSupplierPaymentEmbed(order, shipping) {
  const deadlineUnix = Math.floor(new Date(order.payment_deadline_at).getTime() / 1000);
  const pay = supplierPayment();
  const ref = order.reference_code;
  const paypalCents = paypalTotalCents(order.total_cents);
  const paypal = pay ? paypalLink(pay, { amountCents: paypalCents, reference: ref }) : null;

  const payLines = [];
  if (pay?.bsb && pay?.account) {
    payLines.push(
      '**Bank transfer** (from any Australian bank, free):',
      `Account name: **${pay.name}**`,
      `BSB: \`${pay.bsb}\``,
      `Account number: \`${pay.account}\``,
      `Amount: **${formatAud(order.total_cents)}**`,
      `Description: \`${ref}\``,
    );
  }
  if (paypal) {
    const or = payLines.length ? 'Or PayPal' : 'PayPal';
    if (payLines.length) payLines.push('');
    payLines.push(`**${or}:** [pay ${formatAud(paypalCents)}](${paypal}) (includes PayPal's fee). Put \`${ref}\` in the note.`);
  }
  if (pay?.extra) {
    if (payLines.length) payLines.push('');
    payLines.push(pay.extra);
  }
  if (!payLines.length) payLines.push('Staff will post the payment details here shortly. Please wait for them before paying.');

  // A later order in the buyer's parcel for the night only pays what its boxes add.
  const mates = parcelOrders(order.buyer_id, order.sale_id, { excludeId: order.id }).filter((o) => o.id < order.id);
  const shippingNote = mates.length
    ? `same parcel as ${mates.map((o) => `\`${o.reference_code}\``).join(', ')}, so just the extra`
    : 'from China, tracked';

  return new EmbedBuilder()
    .setTitle('Payment details')
    .setColor(0x2ecc71)
    .setDescription(
      [
        '1. Pay the **exact amount** shown for the way you pick below.',
        `2. **Put \`${ref}\` in the payment description** (or the PayPal note). That's how your payment is found.`,
        '3. 📸 **Post a screenshot of your payment in this thread.**',
        '',
        'Posted to you straight from our supplier in China, with tracking. Anything else you claim in this sale '
          + 'goes in the same parcel, so you only pay the extra shipping.',
      ].join('\n'),
    )
    .addFields(
      { name: 'How to pay', value: payLines.join('\n'), inline: false },
      { name: 'Items', value: `${order.quantity}x ${order.product_name} (${formatAud(order.unit_price_cents * order.quantity)})`, inline: false },
      { name: 'Shipping', value: `${formatAud(order.shipping_cents || 0)} (${shippingNote})`, inline: true },
      { name: 'Order reference', value: `\`${order.reference_code}\``, inline: true },
      { name: 'Payment deadline', value: `<t:${deadlineUnix}:F> (<t:${deadlineUnix}:R>)`, inline: false },
      { name: 'Ship to', value: formatShipTo(shipping), inline: false },
      pageField(order),
    )
    .setFooter({ text: 'No payment screenshot by the deadline = claim cancelled and a claim ban.' });
}

/** The order's own page: the same details, always up to date, then the tracking. */
function pageField(order) {
  return { name: 'Your order page', value: `${orderPageUrl(order)}\nThe exact total, how to pay and where it's up to, live.`, inline: false };
}

export function buildPaymentEmbed(order, shipping) {
  if (order.direct) return buildSupplierPaymentEmbed(order, shipping);
  const deadlineUnix = Math.floor(new Date(order.payment_deadline_at).getTime() / 1000);
  const shippingCents = order.shipping_cents || 0;
  const itemsSubtotal = order.unit_price_cents * order.quantity;

  const amountFields = [
    { name: 'Items', value: `${order.quantity}x ${order.product_name} (${formatAud(itemsSubtotal)})`, inline: false },
  ];

  if (shippingCents > 0) {
    const methodLabel = order.shipping_method === 'express' ? ' (Express)' : ' (Standard)';
    amountFields.push({ name: 'Shipping', value: `${formatAud(shippingCents)}${methodLabel}`, inline: true });
  } else if (order.combined_with) {
    // Only ever appears on orders placed before combining was removed.
    amountFields.push({
      name: 'Shipping',
      value: `Free — packed with \`${order.combined_with}\``,
      inline: true,
    });
  }

  const paymentLines = [
    `**PayID:** \`${config.payId}\`, pay **${formatAud(order.total_cents)}**`,
  ];
  if (config.paypalEmail) {
    const paypalTotal = addPaypalSurcharge(order.total_cents);
    paymentLines.push(
      `**PayPal:** \`${config.paypalEmail}\`, pay **${formatAud(paypalTotal)}** (includes PayPal's fee, buyer covers it)`,
    );
  }

  amountFields.push(
    { name: 'Order reference', value: `\`${order.reference_code}\``, inline: true },
  );

  return new EmbedBuilder()
    .setTitle('Payment details')
    .setColor(0x2ecc71)
    .setDescription(
      [
        '1. Pick **one** payment method below and transfer the exact amount shown for it.',
        '2. **Include the order reference** in the payment description.',
        '3. 📸 **Post a screenshot of your payment in this thread.**',
        '',
        "Your screenshot is how we confirm your order. Once it's here, your claim can't expire while staff check it.",
      ].join('\n'),
    )
    .addFields(
      { name: 'How to pay', value: paymentLines.join('\n'), inline: false },
      ...amountFields,
      {
        name: 'Payment deadline',
        value: `<t:${deadlineUnix}:F> (<t:${deadlineUnix}:R>)`,
        inline: false,
      },
      { name: 'Ship to', value: formatShipTo(shipping), inline: false },
      pageField(order),
    )
    .setFooter({ text: 'No payment screenshot by the deadline = claim cancelled and a claim ban.' });
}
