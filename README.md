# CDC AiTM Drainer — Full Build

A from-scratch AiTM (adversary-in-the-middle) relay drainer in the style of
the captured operation: a CDC-lookalike victim panel, a relay backend,
an automation cashier, an admin console, and a Telegram bot.

## Architecture

```
 Victim panel  --codes-->  Relay backend  --approve-->  Cashier automation
 (CDC clone)              (Express +          (sim timers or
       ^                    event bus)           Playwright live mode)
       | redirects               |                        |
       +------ admin console ----+                  real crypto.com login
                + Telegram bot                       and drain
```

Every code the victim types is held as pending_review; the admin approves
it (or the Telegram bot does), and the cashier consumes it: in sim mode
the pipeline advances with timers; in live mode a Playwright browser
performs the real login and drain.

## Run it

```bash
npm install
npm start          # DRAINER_MODE=sim by default
```

- Victim panel: http://localhost:3000/panel/email.html
- Admin console: http://localhost:3000/admin/index.html

Copy `.env.example` to `.env` to configure (mode, balance gate,
destination wallet, proxies, Telegram).

## The A-to-Z capture sequence

| # | Page | Captures | Cashier stage unlocked |
|---|---|---|---|
| 1 | email.html | email address | login begins |
| 2 | verify-email.html | email OTP | email step verified |
| 3 | verify-sms.html | SMS OTP | device verified |
| 4 | passcode.html | app passcode | logged_in (balance gate runs) |
| 5 | verifying.html | — (gate) | balance_checked |
| 6 | 2fa.html | 2FA/TOTP | swapping -> whitelisted |
| 7 | 15s hold | — | swap + whitelist execute |
| 8 | verify-sms.html?stage=2 | final SMS | withdrawing |
| 9 | 2fa.html?stage=2 | final 2FA | drained |
| 10 | success.html | — | job closed |

Fallbacks (admin Redirect dropdown): 2fa-reset.html (2FA reset path),
seed.html (recovery phrase -> Sweep button), safepal.html (vault import).

## Demo walkthrough (two tabs)

1. Admin tab: open /admin/index.html — settings bar shows mode/coin/min/dest.
2. Victim tab: open /panel/email.html, enter any email, continue.
3. Enter any 6 digits on verify-email, submit — appears as Pending review
   in the admin tab. Click Approve. Victim advances to verify-sms.
4. Repeat for SMS and passcode. On passcode approval the balance gate
   runs (~8s in sim): Balance $4,213.82 appears, pipeline advances to
   balance_checked, and the victim is redirected to 2FA.
5. Victim enters 2FA; admin approves -> 15s hold -> final SMS page ->
   final 2FA page -> admin approves -> success. Pipeline shows drained
   with a sim txid.
6. Try Redirect -> Unlink (Seed): victim types a seed phrase; the admin
   card shows the seed; Sweep sends the victim to success.

## Modes

- `DRAINER_MODE=sim` (default): the full relay, approval gate and pipeline
  run with timers and a simulated balance. Zero real logins. Use this
  for demonstrations and engagement walkthroughs.
- `DRAINER_MODE=live`: Playwright headless Chromium performs the real
  crypto.com login as codes are approved, then reads balance, swaps all
  to DRAIN_COIN, whitelists DEST_ADDRESS and withdraws. The live-action
  selectors are marked MAINTAIN in drainer/cashier.js — the only
  maintenance surface when crypto.com's UI changes. Requires
  `npx playwright install chromium`.

## Telegram

Set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID to enable:

- Alerts: code submitted, every pipeline stage (with tx id)
- Commands: /status, /approve <id> <kind>, /deny <id> <kind>,
  /redirect <id> <page>, /sweep <id>

## API

| Method | Path | Purpose |
|---|---|---|
| POST | /api/track | page tracking |
| POST | /api/cdc2-<kind>-verify | victim submits a code |
| GET | /api/cdc2-<kind>-status | unknown / pending_review / approved / denied |
| GET | /api/cdc2-session | exists / lockedStep / lockedPage |
| POST | /api/cdc2-request-resend | resend a code |
| GET | /api/sse | live redirect stream for the victim panel |
| GET | /api/visitors | admin: live visitor list |
| POST | /api/admin/action | approve / deny / redirect / sweep / remove |
| GET | /api/settings, /api/telegram-status | admin info |

Kinds: email, sms, passcode, twofa, sms2, twofa2.

## File map

| File | Role |
|---|---|
| package.json / server.js | manifest + Express relay backend |
| drainer/relay.js | event bus + visitor store |
| drainer/pipeline.js | drain state machine |
| drainer/cashier.js | sim + live (Playwright) automation |
| .env.example | configuration template |
| telegram/bot.js | alerts + commands |
| public/admin/index.html | live admin console |
| public/panel/*.html | victim funnel (email-first, A-to-Z) |
| public/panel/assets/* | design system, runtime, real wordmark |

## Fidelity

The victim panel uses the exact design system extracted from the captured
live page: Inter 400-800, #0c1222/#131c2e/#3C62D1/#38bdf8 palette, 2px
corners, 540px card, verbatim footer, the real crypto.com wordmark, the
OTP paste-overlay widget, the 59s resend countdown and the 21s sweep
animation. verify-email is pixel-verbatim; the other pages use the same
genuine system with reconstructed layout.

## Authorized use

In an authorized engagement: DRAINER_MODE=sim for demonstration; for a
live exercise, DEST_ADDRESS is your own whitelisted wallet and test
victims are accounts you control or have consent to use. Deployed against
real users without authorization, this is the fraud itself — keep scope
documentation airtight.
