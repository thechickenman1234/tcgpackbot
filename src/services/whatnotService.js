import { config } from '../config.js';

/**
 * The bot's link to Whatnot: the Seller API v2 (REST) with Lachy's read-only
 * personal access token, WHATNOT_TOKEN on Railway. The token goes in the
 * Authorization header and nowhere else: it is never logged, stored or sent
 * back in an answer.
 *
 * Whatnot allows 10 requests a second, so calls go one at a time with a short
 * gap, and a 429 or a 5xx is tried again after Whatnot's Retry-After.
 */

export const API = 'https://api.whatnot.com/seller-api/rest/v2';
const GAP_MS = 120;
const TRIES = 5;

export class WhatnotError extends Error {
  constructor(message, status = null, problem = null) {
    super(message);
    this.status = status;
    this.problem = problem;
  }
}

export const whatnotConnected = () => Boolean(config.whatnotToken);

// Tests swap these for a fake Whatnot and no waiting.
const hooks = { fetch: (...a) => globalThis.fetch(...a), gapMs: GAP_MS, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
export function setWhatnotTestHooks(next = {}) {
  Object.assign(hooks, next);
}

let queue = Promise.resolve();
let lastAt = 0;

/** One request at a time, at most about 8 a second. */
function throttled(fn) {
  const run = queue.then(async () => {
    const wait = lastAt + hooks.gapMs - Date.now();
    if (wait > 0) await hooks.sleep(wait);
    lastAt = Date.now();
    return fn();
  });
  queue = run.catch(() => {});
  return run;
}

/**
 * Calls the Seller API: wn('GET', '/orders', { query: { limit: 50 } }).
 * Returns the parsed JSON (null for a 204). Throws WhatnotError with
 * Whatnot's own problem type, e.g. "missing-scope", so the cause is clear.
 */
export async function wn(method, path, { query, body } = {}) {
  if (!config.whatnotToken) throw new WhatnotError('WHATNOT_TOKEN is not set.');
  const qs = query
    ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))}`
    : '';
  for (let attempt = 1; ; attempt++) {
    const res = await throttled(() => hooks.fetch(`${API}${path}${qs}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.whatnotToken}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }));
    if ((res.status === 429 || res.status >= 500) && attempt < TRIES) {
      const after = Number(res.headers?.get?.('retry-after')) || 1;
      await hooks.sleep(after * 1000 * 2 ** (attempt - 1) + Math.random() * 250);
      continue;
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const kind = json?.type ? ` (${json.type})` : '';
      const detail = typeof json?.detail === 'string' ? `: ${json.detail}` : '';
      const scopes = json?.required_scopes ? ` Needs ${[].concat(json.required_scopes).join(', ')}.` : '';
      throw new WhatnotError(`Whatnot ${method} ${path} said ${res.status}${kind}${detail}${scopes}`, res.status, json);
    }
    return json;
  }
}

/** A presigned file link (the report CSV): no token, since the link carries its own permission. */
export async function fetchFile(url) {
  const res = await hooks.fetch(url, { method: 'GET' });
  if (!res.ok) throw new WhatnotError(`Whatnot's report file said ${res.status}`, res.status);
  return res.text();
}

/** Who the token belongs to: username, currency and country. Confirms the token works. */
export const whatnotMe = () => wn('GET', '/users/me');
