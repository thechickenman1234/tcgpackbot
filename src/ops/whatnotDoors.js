import { config } from '../config.js';
import { verifyWebhook } from '../services/whatnotCore.js';
import { applyWebhookEvent, firstSighting } from '../services/whatnotSync.js';
import { kickWhatnot } from '../jobs/whatnotSync.js';

/**
 * Whatnot's door into the bot, public (Whatnot calls it, signed):
 *
 *   POST /whatnot/webhook   orders.created / orders.updated, shows.started /
 *                           shows.ended / shows.cancelled and the rest
 *
 * The signature is checked against WHATNOT_WEBHOOK_SECRET (Standard
 * Webhooks), Whatnot gets its 200 straight away (it gives up after 5
 * seconds), each webhook-id runs once, and a quick sync follows.
 */

const MAX_BODY = 256 * 1024;

function readBytes(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too big'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function handleWhatnotHook(req, res, { now = () => new Date(), kick = kickWhatnot } = {}) {
  const reply = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
  };
  if (!config.whatnotWebhookSecret) return reply(503, { ok: false, error: 'Not set up.' });
  let raw;
  try {
    raw = await readBytes(req);
  } catch {
    return reply(413, { ok: false });
  }
  if (!verifyWebhook(raw, req.headers, config.whatnotWebhookSecret, { now: now().getTime() / 1000 })) {
    return reply(401, { ok: false, error: 'Bad signature.' });
  }
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    return reply(400, { ok: false, error: 'Not JSON.' });
  }
  reply(200, { ok: true });
  try {
    if (!firstSighting(req.headers['webhook-id'], event.type, now())) return undefined;
    if (applyWebhookEvent(event, now())) kick();
  } catch (err) {
    console.error('Whatnot webhook failed:', err.message);
  }
  return undefined;
}
