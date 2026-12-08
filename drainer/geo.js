'use strict';

/*
 * Shared geo lookup with caching — used by the cloak gate and by the
 * relay's visitor enrichment. ipwho.is, 3.5s timeout, 12h cache.
 */

const CACHE_TTL = 12 * 60 * 60 * 1000;
const cache = new Map(); // ip -> { data, ts }

function normalizeIp(ip) {
  if (!ip) return '';
  const m = ip.match(/^::ffff:(.+)$/);
  return m ? m[1] : ip;
}

function isPublic(ip) {
  if (!ip) return false;
  return !(ip === '::1' || ip === '' ||
    ip.startsWith('127.') || ip.startsWith('10.') ||
    ip.startsWith('192.168.') || ip.startsWith('169.254.') ||
    ip.startsWith('172.16.') || ip.startsWith('172.17.') ||
    ip.startsWith('172.18.') || ip.startsWith('172.19.') ||
    ip.startsWith('172.2.') || ip.startsWith('172.30.') ||
    ip.startsWith('172.31.') || ip.startsWith('fc') || ip.startsWith('fd'));
}

async function lookup(ip) {
  ip = normalizeIp(ip);
  if (!ip || !isPublic(ip)) {
    return { country: 'Local', countryCode: 'LOCAL', city: '', region: '' };
  }
  const hit = cache.get(ip);
  if (hit && Date.now() - hit.ts < CACHE_TTL) return hit.data;

  const ctrl = new AbortController();
  const t = setTimeout(function () { ctrl.abort(); }, 3500);
  try {
    const r = await fetch('https://ipwho.is/' + encodeURIComponent(ip), {
      signal: ctrl.signal
    });
    const d = await r.json();
    clearTimeout(t);
    if (d && d.success !== false) {
      const data = {
        country: d.country || '',
        countryCode: (d.country_code || '').toUpperCase(),
        city: d.city || '',
        region: d.region || ''
      };
      cache.set(ip, { data: data, ts: Date.now() });
      return data;
    }
    return null;
  } catch (e) {
    clearTimeout(t);
    return null;
  }
}

module.exports = { lookup: lookup, normalizeIp: normalizeIp, isPublic: isPublic };
