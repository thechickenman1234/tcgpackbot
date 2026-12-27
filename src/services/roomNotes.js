import { getDb } from '../db/database.js';

/**
 * What the hosts tap in while on air: which pack is on, how many people are
 * bidding, how busy the chat is, how many are watching. The bot can't see any
 * of that, and nothing here reads it off Whatnot: a person says what they see.
 *
 * The pack counts for the hype meter when a listing has no name. The other
 * three are only shown and kept with their time, until enough shows have them
 * to test whether they say anything about the next sales.
 */

const PACK_MS = 60 * 60000;
const FRESH_MS = 10 * 60000;
const VIEWERS_MAX = 100000;
const CHOICES = { bidders: ['1', '2', '3+'], chat: ['quiet', 'normal', 'busy'] };

/** What gets saved for this tap, or null if it makes no sense. `packs` are the ones on offer: [{ id, name }]. */
export function readNote(kind, value, packs) {
  const v = String(value ?? '').trim();
  if (CHOICES[kind]) return CHOICES[kind].includes(v) ? v : null;
  if (kind === 'viewers') return /^\d{1,6}$/.test(v) && Number(v) <= VIEWERS_MAX ? String(Number(v)) : null;
  if (kind === 'pack') return v === '' || packs.some((p) => p.id === v) ? v : null;
  return null;
}

export function saveNote(showId, kind, value, now = Date.now()) {
  getDb().prepare('INSERT INTO stream_notes (show_id, kind, value, at) VALUES (?, ?, ?, ?)').run(showId, kind, value, new Date(now).toISOString());
}

/** The packs tapped in, by show: { showId: [{ value, at }] }, oldest first. */
export function packTaps() {
  const taps = {};
  for (const n of getDb().prepare("SELECT show_id, value, at FROM stream_notes WHERE kind = 'pack' ORDER BY at, id").all()) {
    (taps[n.show_id] ||= []).push(n);
  }
  return taps;
}

/**
 * Gives a sale with no name the pack that was tapped in when it sold. A tap
 * runs out after an hour, or once a sale named as another pack comes
 * after it, so a forgotten one can't name the rest of the night. `lots` is one
 * show, oldest first, each with { pack, unnamed, at }.
 */
export function namePacks(lots, taps = []) {
  let named = { pack: '', at: '' };
  return lots.map((l) => {
    if (l.pack) named = l;
    if (l.pack || !l.unnamed) return l;
    const tap = taps.findLast((t) => t.at <= l.at);
    if (!tap?.value || Date.parse(l.at) - Date.parse(tap.at) > PACK_MS) return l;
    if (named.at > tap.at && named.pack !== tap.value) return l;
    return { ...l, pack: tap.value };
  });
}

/** The newest bidders, chat and viewers tap, for the buttons. An old one shows as not tapped, so it asks to be tapped again. */
export function roomNow(showId, now = Date.now()) {
  const last = getDb().prepare('SELECT value, at FROM stream_notes WHERE show_id = ? AND kind = ? ORDER BY at DESC, id DESC LIMIT 1');
  const room = {};
  for (const kind of ['bidders', 'chat', 'viewers']) {
    const n = last.get(showId, kind);
    room[kind] = n && now - Date.parse(n.at) <= FRESH_MS ? n.value : null;
  }
  return room;
}

/** Everything tapped in one show, to line up with its sales afterwards. */
export function showNotes(showId) {
  return getDb().prepare('SELECT at, kind, value FROM stream_notes WHERE show_id = ? ORDER BY at, id').all(showId);
}
