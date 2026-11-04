import { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { formatAud, isStaff } from '../utils/permissions.js';
import { findProductByName, setProductDirect } from '../services/productService.js';
import { logToStaff } from '../services/staffLog.js';
import { supplierStatus } from '../services/supplierService.js';
import {
  paypalLabel, saveSupplierPayment, supplierLink, supplierPayment, supplierPaypalFee,
} from '../services/supplierSettings.js';
import { DEFAULT_RULE, describeRule, saveShippingRule, shippingLadder, shippingRule } from '../services/supplierShipping.js';

/**
 * /supplier: sales the supplier posts himself (supplierService).
 *
 *   payment   his Wise account and PayPal, typed in a pop-up only staff see
 *   shipping  his table: price by box count, currency, rate, parcel size
 *   product   switch a product to "supplier posts it", or back
 *   link      the private page to send him; newlink replaces it
 */

export const SUPPLIER_PREFIX = 'supplier:';

function input(id, label, { value = '', style = TextInputStyle.Short, required = false, placeholder = '', max = 200 } = {}) {
  const field = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max);
  if (placeholder) field.setPlaceholder(placeholder);
  if (value) field.setValue(String(value).slice(0, max));
  return new ActionRowBuilder().addComponents(field);
}

function paymentModal() {
  const pay = supplierPayment() || {};
  return new ModalBuilder()
    .setCustomId(`${SUPPLIER_PREFIX}pay`)
    .setTitle("Supplier's payment details")
    .addComponents(
      input('name', 'Account name', { value: pay.name, required: true, placeholder: 'Exactly as Wise shows it' }),
      input('bsb', 'BSB', { value: pay.bsb, placeholder: '6 numbers' }),
      input('account', 'Account number', { value: pay.account }),
      input('paypal', 'PayPal.me link or PayPal email (optional)', { value: paypalLabel(pay), placeholder: 'paypal.me/name' }),
      input('extra', 'Anything else buyers need (optional)', {
        value: pay.extra, style: TextInputStyle.Paragraph, max: 300, placeholder: 'e.g. PayID: ... or a note',
      }),
    );
}

function shippingModal() {
  const rule = shippingRule();
  return new ModalBuilder()
    .setCustomId(`${SUPPLIER_PREFIX}ship`)
    .setTitle("Supplier's shipping table")
    .addComponents(
      input('points', 'Price by number of boxes', {
        value: rule.points.map(([n, p]) => `${n}=${p}`).join(', '), required: true, placeholder: '1=250, 5=300, 10=420, 20=530',
      }),
      input('currency', 'Currency: CNY or AUD', { value: rule.currency, required: true, max: 3 }),
      input('rate', 'Yuan per dollar (blank = the usual rate)', { value: rule.perAud ?? '', max: 10 }),
      input('max', 'Most boxes in one parcel', { value: rule.parcelMax ?? DEFAULT_RULE.parcelMax, required: true, max: 4 }),
    );
}

function setupLines() {
  const s = supplierStatus();
  return [
    s.bankSet ? '✅ His bank details are set.' : '❌ No bank details yet: `/supplier payment`.',
    s.paypalSet
      ? `✅ PayPal is set (buyers add ${s.paypalFee.percent}% + ${formatAud(s.paypalFee.fixedCents)}).`
      : '➖ No PayPal yet (optional): `/supplier payment`.',
    `🚚 Products he posts: ${s.products.length ? s.products.map((p) => p.name).join(', ') : 'none yet (`/supplier product`)'}.`,
    `💸 ${s.toCheck} payment${s.toCheck === 1 ? '' : 's'} for him to check, 📦 ${s.toPost} to post.`,
  ];
}

export async function handleSupplierCommand(interaction) {
  if (!isStaff(interaction.member)) {
    await interaction.reply({ content: 'Staff only.', ephemeral: true });
    return;
  }
  const sub = interaction.options.getSubcommand();

  if (sub === 'payment') {
    await interaction.showModal(paymentModal());
    return;
  }

  if (sub === 'shipping') {
    await interaction.showModal(shippingModal());
    return;
  }

  if (sub === 'product') {
    const product = findProductByName(interaction.options.getString('name', true));
    if (!product) {
      await interaction.reply({ content: 'No product by that name. `/product list` shows them.', ephemeral: true });
      return;
    }
    const on = interaction.options.getBoolean('supplier_ships', true);
    const updated = setProductDirect(product.id, on, interaction.options.getNumber('boxes'));
    const lines = on
      ? [
        `🚚 **${updated.name}** is now posted by the supplier. Buyers pay his Wise, and shipping is:`,
        shippingLadder(updated),
        Number(updated.ship_units) !== 1 ? `(One counts as ${updated.ship_units} booster boxes of shipping.)` : null,
        'Claims already made stay as they were.',
        supplierPayment() ? null : '⚠️ His payment details aren\'t set yet. Run `/supplier payment` before the sale opens.',
      ]
      : [`📦 **${updated.name}** is back to you posting it, with the flat shipping. Claims already made stay as they were.`];
    await interaction.reply({ content: lines.filter(Boolean).join('\n'), ephemeral: true });
    return;
  }

  if (sub === 'link' || sub === 'newlink') {
    const link = supplierLink({ fresh: sub === 'newlink' });
    if (sub === 'newlink') {
      logToStaff(interaction.client, {
        title: 'Supplier page: new link',
        description: `Made by <@${interaction.user.id}>. The old link no longer works.`,
        color: 0xf1c40f,
      });
    }
    await interaction.reply({
      content: [
        sub === 'newlink' ? '🔑 New link made. The old one has stopped working.' : '🔗 His private order page:',
        link,
        'Only send it to him: anyone with the link sees buyers\' names and addresses.',
        '',
        ...setupLines(),
      ].join('\n'),
      ephemeral: true,
    });
  }
}

/** The two pop-ups' Submit. */
export async function handleSupplierModal(interaction) {
  if (!isStaff(interaction.member)) {
    await interaction.reply({ content: 'Staff only.', ephemeral: true });
    return;
  }
  const value = (id) => interaction.fields.getTextInputValue(id) || '';

  if (interaction.customId === `${SUPPLIER_PREFIX}pay`) {
    let pay;
    try {
      pay = saveSupplierPayment({
        name: value('name'), bsb: value('bsb'), account: value('account'), paypal: value('paypal'), extra: value('extra'),
      });
    } catch (err) {
      await interaction.reply({ content: `Not saved: ${err.message}`, ephemeral: true });
      return;
    }
    // Where buyers' money goes changing is worth everyone seeing.
    logToStaff(interaction.client, {
      title: "Supplier's payment details changed",
      description: `By <@${interaction.user.id}>. Account name: ${pay.name}`
        + `${pay.account ? `, account ending ${pay.account.slice(-3)}` : ''}`
        + `${paypalLabel(pay) ? `, PayPal ${paypalLabel(pay)}` : ''}.`,
      color: 0xf1c40f,
    });
    await interaction.reply({
      content: [
        '✅ Saved. Buyers of supplier-posted products now see:',
        `**Account name:** ${pay.name}`,
        pay.bsb ? `**BSB:** \`${pay.bsb}\`` : null,
        pay.account ? `**Account number:** \`${pay.account}\`` : null,
        paypalLabel(pay)
          ? `**PayPal:** ${paypalLabel(pay)} (buyers add PayPal's ${supplierPaypalFee().percent}% + ${formatAud(supplierPaypalFee().fixedCents)})`
          : null,
        pay.extra || null,
      ].filter(Boolean).join('\n'),
      ephemeral: true,
    });
    return;
  }

  if (interaction.customId === `${SUPPLIER_PREFIX}ship`) {
    let rule;
    try {
      rule = saveShippingRule({ points: value('points'), currency: value('currency'), perAud: value('rate'), parcelMax: value('max') });
    } catch (err) {
      await interaction.reply({ content: `Not saved: ${err.message}`, ephemeral: true });
      return;
    }
    await interaction.reply({
      content: [
        `✅ Saved: ${describeRule(rule)}.`,
        `Buyers pay: ${shippingLadder(null, [1, 2, 3, 5, 10, 20], rule)}`,
        'New claims and top-ups use it straight away.',
      ].join('\n'),
      ephemeral: true,
    });
  }
}
