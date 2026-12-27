import { setMeta } from '../services/metaService.js';
import { noteFail, noteOk } from '../services/healthService.js';
import { pickShow } from '../services/liveBoard.js';
import { whatnotConnected } from '../services/whatnotService.js';
import { refreshLots, syncOrders, syncReport, syncShows } from '../services/whatnotSync.js';

/**
 * Keeps the bot's copy of Whatnot up to date while WHATNOT_TOKEN is set:
 *
 *   every 5 minutes   new orders and their lots, shows and show stats, one
 *                     step of the fee report, then profit on every lot
 *   every minute      new orders and their profit only, while a show is live
 *   every 6 hours     orders from the last 3 weeks read again, not just 2 days
 *   on a webhook      a quick run a few seconds later: orders and profit only,
 *                     so a lot sold on stream shows up straight away
 *
 * Each part fails on its own, and failures go to the health check.
 */

const MINUTE = 60000;
const DAY = 86400000;
const DEEP_EVERY = 6 * 60 * MINUTE;
let lastDeep = 0;
let running = null;
let again = false;
let kickTimer = null;

export async function runWhatnotSync({ full = false, quick = false, now = new Date() } = {}) {
  if (!whatnotConnected()) return { skipped: true };
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    const deep = full || now.getTime() - lastDeep >= DEEP_EVERY;
    const report = { errors: [] };
    const step = async (name, fn) => {
      try {
        report[name] = await fn();
      } catch (err) {
        report.errors.push(`${name}: ${err.message}`);
      }
    };
    await step('orders', () => syncOrders({ now, recheckMs: quick ? 2 * 60 * MINUTE : deep ? 21 * DAY : 2 * DAY }));
    if (!quick) {
      if (deep) lastDeep = now.getTime();
      await step('shows', () => syncShows({ now }));
      await step('report', () => syncReport({ now }));
    }
    await step('profit', () => refreshLots(now));
    if (!quick) {
      setMeta('whatnot_sync', JSON.stringify({ at: now.toISOString(), deep, errors: report.errors }));
      if (report.errors.length) noteFail('whatnot', report.errors.join('; '), now);
      else noteOk('whatnot', now);
    }
    return report;
  })();
  try {
    return await running;
  } finally {
    running = null;
    if (again) {
      again = false;
      kickWhatnot();
    }
  }
}

/** A webhook came in: a quick sync in a few seconds, once, however many arrive meanwhile. */
export function kickWhatnot(delayMs = 3000) {
  if (!whatnotConnected()) return;
  clearTimeout(kickTimer);
  kickTimer = setTimeout(() => {
    runWhatnotSync({ quick: true, now: new Date() }).catch((err) => console.error('Whatnot quick sync failed:', err.message));
  }, delayMs);
}

export function startWhatnotJob(intervalMs = 5 * MINUTE) {
  if (!whatnotConnected()) return null;
  const tick = () => {
    runWhatnotSync({ now: new Date() }).catch((err) => console.error('Whatnot sync failed:', err.message));
  };
  setTimeout(tick, 2 * MINUTE);
  setInterval(() => {
    if (!running && pickShow()?.live) kickWhatnot(0);
  }, MINUTE).unref();
  return setInterval(tick, intervalMs);
}
