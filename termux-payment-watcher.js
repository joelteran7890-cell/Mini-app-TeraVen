import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  hasSeenBankAlert,
  markBankAlertSeen,
  listOpenOrdersForMatching
} from './db.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Lightweight .env loader (zero external dependencies)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!(k in process.env)) process.env[k] = v;
    }
  } catch {}
}

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_CHAT_ID = (process.env.ADMIN_CHAT_ID || '').trim();
const WATCH_INTERVAL_SEC = Math.max(10, Number(process.env.WATCH_INTERVAL_SEC || 15));
const WATCHER_ALERT_MODE = String(process.env.WATCHER_ALERT_MODE || 'reply').trim().toLowerCase(); // reply | full | off
const RECARVEN_URL = 'https://www.recarvenca.com/';

// Only inspect notifications from banking / payment apps (never read personal chats!)
const ALLOWED_BANK_PACKAGES = [
  'bdv',
  'banvenez',
  'venezuela',
  'pagomovil',
  'binance'
];
const BANK_KEYWORD_REGEX = /(pago\s*m[oó]vil|transferencia|recibiste|abono|cr[eé]dito|dep[oó]sito|usdt|binance|ref(?:erencia)?)/i;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseLocaleAmount(raw) {
  if (!raw) return null;
  let cleaned = String(raw).replace(/\s+/g, '').replace(/[^\d.,]/g, '');
  if (!cleaned) return null;
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  if (lastComma > lastDot) {
    cleaned = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (lastDot > lastComma && cleaned.length - lastDot === 3) {
    cleaned = cleaned.replace(/,/g, '');
  } else {
    cleaned = cleaned.replace(/,/g, '');
  }
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 && num < 10_000_000 ? num : null;
}

function extractPaymentSignals(text) {
  const safeText = String(text || '');
  const amounts = [];
  const amtRegex = /(?:bs\.?|ves|\$|usdt)?\s*(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})|\d+[.,]\d{2})/gi;
  for (const m of safeText.matchAll(amtRegex)) {
    const val = parseLocaleAmount(m[1]);
    if (val !== null) amounts.push(val);
  }

  const refs = [];
  const refRegex = /(?:ref(?:erencia)?|operaci[oó]n|nro\.?|comprobante)[:\s#]*([A-Za-z0-9]{4,20})/gi;
  for (const m of safeText.matchAll(refRegex)) {
    refs.push(m[1].toUpperCase());
  }

  const isUsdt = /\b(usdt|usd|binance)\b/i.test(safeText);
  return { amounts, refs, isUsdt };
}

function isBankNotification(notif) {
  const pkg = String(notif?.packageName || '').toLowerCase();
  const body = `${notif?.title || ''} ${notif?.content || ''}`;
  const pkgMatch = ALLOWED_BANK_PACKAGES.some(p => pkg.includes(p));
  return pkgMatch || BANK_KEYWORD_REGEX.test(body);
}

async function sendMatchAlert(order, matchInfo) {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID || WATCHER_ALERT_MODE === 'off') return;

  const isCompactReply = WATCHER_ALERT_MODE !== 'full' && Boolean(order.admin_msg_id);
  const lines = isCompactReply
    ? [
        `✅ <b>Pago confirmado en banco (Termux:API)</b>`,
        `Orden: <code>${escapeHtml(order.code)}</code> · ${escapeHtml(matchInfo.reasons.join(' + '))}`,
        [
          matchInfo.detectedRef ? `Ref: <code>${escapeHtml(matchInfo.detectedRef)}</code>` : '',
          matchInfo.detectedAmount ? `Monto: <b>${escapeHtml(matchInfo.detectedAmount)}</b>` : ''
        ].filter(Boolean).join(' · ')
      ].filter(Boolean)
    : [
        `🔔 <b>TeraVen · Posible pago detectado (Termux:API)</b>`,
        '',
        `<b>Orden:</b> <code>${escapeHtml(order.code)}</code>`,
        `<b>Servicio:</b> ${escapeHtml(order.product)} · ${escapeHtml(order.variant)}`,
        `<b>Esperado:</b> ${escapeHtml(order.total_display)}`,
        `<b>Coincidencia:</b> ${escapeHtml(matchInfo.reasons.join(' + '))}`,
        matchInfo.detectedRef ? `<b>Ref detectada:</b> <code>${escapeHtml(matchInfo.detectedRef)}</code>` : '',
        matchInfo.detectedAmount ? `<b>Monto detectado:</b> ${escapeHtml(matchInfo.detectedAmount)}` : '',
        '',
        'Verifica en tu banco/Binance antes de completar en Recarven:'
      ].filter(Boolean);

  const payload = {
    chat_id: ADMIN_CHAT_ID,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (isCompactReply) {
    payload.reply_to_message_id = Number(order.admin_msg_id);
  } else {
    payload.reply_markup = {
      inline_keyboard: [
        [
          { text: 'En proceso', callback_data: `dsp:PROCESSING:${order.code}` },
          { text: 'Completar', callback_data: `dsp:DONE:${order.code}` },
          { text: 'Rechazar', callback_data: `dsp:REJECT:${order.code}` }
        ],
        [{ text: 'Abrir Recarven', url: RECARVEN_URL }]
      ]
    };
  }

  try {
    await fetch(`https://api.telegram.org/bot${encodeURIComponent(BOT_TOKEN)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
  } catch {}

  // Optional local vibration + Android alert (silent fallback if unavailable)
  try {
    await execFileAsync('termux-vibrate', ['-d', '220'], { timeout: 3000 });
  } catch {}
}

async function scanOnce() {
  let stdout = '';
  try {
    const res = await execFileAsync('termux-notification-list', [], { timeout: 7000 });
    stdout = res.stdout;
  } catch (err) {
    if (!scanOnce._warned) {
      scanOnce._warned = true;
      console.error('No se encontró termux-notification-list. Instala Termux:API (F-Droid), ejecuta "pkg install termux-api" y concede acceso a notificaciones.');
    }
    return;
  }

  let notifications = [];
  try {
    const parsed = JSON.parse(stdout);
    if (Array.isArray(parsed)) notifications = parsed;
  } catch {
    return;
  }

  const openOrders = listOpenOrdersForMatching();
  if (!openOrders.length) return;

  for (const notif of notifications) {
    if (!isBankNotification(notif)) continue;
    const text = `${notif?.title || ''} ${notif?.content || ''}`.trim();
    if (!text) continue;

    // Store ONLY a SHA-256 hash so private notification text is never saved to disk
    const hash = crypto
      .createHash('sha256')
      .update(`${notif.packageName || ''}|${notif.when || ''}|${text}`)
      .digest('hex');

    if (hasSeenBankAlert(hash)) continue;
    markBankAlertSeen(hash);

    const { amounts, refs, isUsdt } = extractPaymentSignals(text);
    if (!amounts.length && !refs.length) continue;

    for (const order of openOrders) {
      const reasons = [];
      let detectedRef = '';
      let detectedAmount = '';

      const orderRef = String(order.reference || '').trim().toUpperCase();
      if (orderRef && refs.length) {
        const hitRef = refs.find(r => r === orderRef || orderRef.endsWith(r) || r.endsWith(orderRef));
        if (hitRef) {
          reasons.push('Referencia coincidente');
          detectedRef = hitRef;
        }
      }

      const targetAmount = order.payment_method === 'USDT' ? Number(order.total_usd) : Number(order.total_bs);
      if (amounts.length && Number.isFinite(targetAmount) && targetAmount > 0) {
        const isCurrencyCompatible = order.payment_method === 'USDT' ? isUsdt : !isUsdt;
        const hitAmt = isCurrencyCompatible
          ? amounts.find(a => Math.abs(a - targetAmount) <= (order.payment_method === 'USDT' ? 0.05 : 1.0))
          : null;
        if (hitAmt !== null && hitAmt !== undefined) {
          reasons.push('Monto exacto');
          detectedAmount = order.payment_method === 'USDT' ? `$${hitAmt.toFixed(2)} USDT` : `Bs. ${hitAmt.toFixed(2)}`;
        }
      }

      if (reasons.length) {
        const orderAlertKey = `matched_order:${order.code}`;
        if (!hasSeenBankAlert(orderAlertKey)) {
          markBankAlertSeen(orderAlertKey);
          await sendMatchAlert(order, { reasons, detectedRef, detectedAmount });
        }
      }
    }
  }
}

async function main() {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
    console.error('Faltan BOT_TOKEN o ADMIN_CHAT_ID en .env.');
    process.exit(1);
  }
  console.log(`TeraVen Termux:API payment watcher activo (cada ${WATCH_INTERVAL_SEC}s, solo alertas bancarias locales).`);
  await scanOnce();
  setInterval(() => {
    scanOnce().catch(() => {});
  }, WATCH_INTERVAL_SEC * 1000);
}

main();
