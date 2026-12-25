import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  hasSeenBankAlert,
  markBankAlertSeen,
  listOpenOrdersForMatching,
  updateOrderDispatch,
  serializePublicOrder
} from './db.js';
import { sendCustomerStatusNotification } from './telegram.js';
import {
  escapeHtml,
  extractDispatchTarget,
  extractRecarvenReceipt,
  getTermuxClipboard,
  openRecarvenTarget,
  RECARVEN_URL,
  removeDispatchNotification,
  sendAdminTelegramNotice,
  setTermuxClipboard,
  showDispatchNotification,
  showTermuxToast
} from './termux-automation-utils.js';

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
const WATCH_INTERVAL_SEC = Math.max(8, Number(process.env.WATCH_INTERVAL_SEC || 12));
const WATCHER_ALERT_MODE = String(process.env.WATCHER_ALERT_MODE || 'reply').trim().toLowerCase(); // reply | full | off
const AUTO_OPEN_RECARVEN = String(process.env.AUTO_OPEN_RECARVEN || 'true').trim().toLowerCase() !== 'false';
const AUTO_CLIPBOARD_RECEIPT = String(process.env.AUTO_CLIPBOARD_RECEIPT || 'true').trim().toLowerCase() !== 'false';
const RECARVEN_APP_PACKAGE = String(process.env.RECARVEN_APP_PACKAGE || '').trim().toLowerCase();

// Only inspect notifications from banking / wallet apps (never read personal chats)
const ALLOWED_BANK_PACKAGES = [
  'bdv',
  'banvenez',
  'venezuela',
  'banesco',
  'mercantil',
  'provincial',
  'pagomovil',
  'binance',
  'bybit',
  'okx',
  'trust',
  'metamask',
  'zinli',
  'eldorado',
  'paypal'
];
const BANK_KEYWORD_REGEX = /(pago\s*m[oó]vil|transferencia|recibiste|abono|cr[eé]dito|dep[oó]sito|you\s+received|deposit\s+successful|usdt|binance|txid|order\s*id|ref(?:erencia)?)/i;
const RECARVEN_RECEIPT_REGEX = /(recarven|recarga\s*exitosa|comprobante\s+de\s+operaci[oó]n|transacci[oó]n\s*(?:exitosa|aprobada|completada)|nro\.?\s*op(?:eraci[oó]n)?|c[oó]digo\s*pin|voucher)/i;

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
  const amtRegex = /(?:bs\.?|ves|\$|usdt|usd)?\s*(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})|\d+[.,]\d{2})/gi;
  for (const m of safeText.matchAll(amtRegex)) {
    const val = parseLocaleAmount(m[1]);
    if (val !== null) amounts.push(val);
  }

  const refs = [];
  const refRegex = /(?:ref(?:erencia)?|operaci[oó]n|nro\.?|comprobante|txid|tx|order\s*id|id)[:\s#-]*([A-Za-z0-9]{4,32})/gi;
  for (const m of safeText.matchAll(refRegex)) {
    refs.push(m[1].toUpperCase());
  }

  const isUsdt = /\b(usdt|usd|binance|bybit|okx|trc20|bep20|txid)\b/i.test(safeText);
  return { amounts, refs, isUsdt };
}

function isRecarvenNotification(notif) {
  const pkg = String(notif?.packageName || '').toLowerCase();
  const body = `${notif?.title || ''} ${notif?.content || ''}`;
  if (RECARVEN_APP_PACKAGE && pkg.includes(RECARVEN_APP_PACKAGE)) return true;
  if (pkg.includes('recarven')) return true;
  if (/recarven/i.test(body) && /(recarga|exitos|completad|aprobada|transacci[oó]n|referencia|comprobante|pin|ticket)/i.test(body)) {
    return true;
  }
  return false;
}

function isBankNotification(notif) {
  if (isRecarvenNotification(notif)) return false;
  const pkg = String(notif?.packageName || '').toLowerCase();
  const body = `${notif?.title || ''} ${notif?.content || ''}`;
  const pkgMatch = ALLOWED_BANK_PACKAGES.some(p => pkg.includes(p));
  return pkgMatch || BANK_KEYWORD_REGEX.test(body);
}

async function sendMatchAlert(order, matchInfo, automationInfo) {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID || WATCHER_ALERT_MODE === 'off') return;

  const isCompactReply = WATCHER_ALERT_MODE !== 'full' && Boolean(order.admin_msg_id);
  const autoLines = [];
  if (automationInfo.copiedValue) {
    autoLines.push(`📋 <b>Dato copiado:</b> <code>${escapeHtml(automationInfo.copiedValue)}</code>`);
  }
  if (automationInfo.openedRecarven) {
    autoLines.push('🚀 <b>Recarven abierto</b> en tu teléfono (pega el dato y confirma).');
  }

  const lines = isCompactReply
    ? [
        `✅ <b>Pago confirmado (Termux:API)</b>`,
        `Orden: <code>${escapeHtml(order.code)}</code> · ${escapeHtml(matchInfo.reasons.join(' + '))}`,
        [
          matchInfo.detectedRef ? `Ref: <code>${escapeHtml(matchInfo.detectedRef)}</code>` : '',
          matchInfo.detectedAmount ? `Monto: <b>${escapeHtml(matchInfo.detectedAmount)}</b>` : ''
        ].filter(Boolean).join(' · '),
        ...autoLines
      ].filter(Boolean)
    : [
        `🔔 <b>TeraVen · Pago detectado (Termux:API)</b>`,
        '',
        `<b>Orden:</b> <code>${escapeHtml(order.code)}</code>`,
        `<b>Servicio:</b> ${escapeHtml(order.product)} · ${escapeHtml(order.variant)}`,
        `<b>Esperado:</b> ${escapeHtml(order.total_display)}`,
        `<b>Coincidencia:</b> ${escapeHtml(matchInfo.reasons.join(' + '))}`,
        matchInfo.detectedRef ? `<b>Ref detectada:</b> <code>${escapeHtml(matchInfo.detectedRef)}</code>` : '',
        matchInfo.detectedAmount ? `<b>Monto detectado:</b> ${escapeHtml(matchInfo.detectedAmount)}` : '',
        ...autoLines,
        '',
        'Al comprar en Recarven, copia el comprobante o deja que la notificación lo detecte:'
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

  try {
    await execFileAsync('termux-vibrate', ['-d', '220'], { timeout: 3000 });
  } catch {}
}

async function completeOrderWithReceipt(order, rawReceiptText, sourceLabel) {
  const completionKey = `completed_receipt:${order.code}`;
  if (hasSeenBankAlert(completionKey)) return false;
  markBankAlertSeen(completionKey);

  const receiptSummary = extractRecarvenReceipt(rawReceiptText, order);
  const updated = updateOrderDispatch(order.code, 'DONE', receiptSummary);
  const customerNotice = await sendCustomerStatusNotification(
    { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
    receiptSummary
  );

  await removeDispatchNotification(order.code);
  await showTermuxToast(`TeraVen: ${order.code} completada y cliente notificado`);

  await sendAdminTelegramNotice(
    [
      `🚀 <b>Entregada automáticamente (${escapeHtml(sourceLabel)}) — </b><code>${escapeHtml(order.code)}</code>`,
      `<b>Servicio:</b> ${escapeHtml(order.product)} · ${escapeHtml(order.variant)}`,
      `<b>Comprobante enviado:</b> ${escapeHtml(receiptSummary)}`,
      customerNotice.sent
        ? '✅ Cliente notificado por Telegram y estado actualizado en la Mini App.'
        : '✅ Estado actualizado a Completada en la Mini App.'
    ].join('\n'),
    order.admin_msg_id || null
  );
  return true;
}

function findMatchingOrderForReceipt(rawText, openOrders, requireStrictTarget = false) {
  const processing = openOrders.filter(o => o.dispatch_status === 'PROCESSING');
  const pool = processing.length ? processing : openOrders;
  if (!pool.length) return null;

  const lower = String(rawText || '').toLowerCase();
  for (const order of pool) {
    const target = extractDispatchTarget(order);
    if (target.primaryValue && lower.includes(target.primaryValue.toLowerCase())) {
      return order;
    }
    if (lower.includes(order.code.toLowerCase())) {
      return order;
    }
  }

  // If no explicit phone/ID matched inside text, allow single recent PROCESSING order when source is clearly Recarven
  if (!requireStrictTarget && processing.length === 1) {
    const only = processing[0];
    const ageMs = Date.now() - new Date(only.created_at).getTime();
    if (!Number.isFinite(ageMs) || ageMs <= 60 * 60 * 1000) {
      return only;
    }
  }
  return null;
}

async function scanRecarvenReceipts(notifications, openOrders) {
  for (const notif of notifications) {
    if (!isRecarvenNotification(notif)) continue;
    const text = `${notif?.title || ''}\n${notif?.content || ''}`.trim();
    if (!text) continue;

    const hash = crypto
      .createHash('sha256')
      .update(`recarven|${notif.packageName || ''}|${notif.when || ''}|${text}`)
      .digest('hex');

    if (hasSeenBankAlert(hash)) continue;
    markBankAlertSeen(hash);

    const matchedOrder = findMatchingOrderForReceipt(text, openOrders, false);
    if (matchedOrder) {
      await completeOrderWithReceipt(matchedOrder, text, 'Notificación Recarven');
    }
  }
}

async function scanClipboardReceipt(openOrders) {
  if (!AUTO_CLIPBOARD_RECEIPT) return;
  const processing = openOrders.filter(o => o.dispatch_status === 'PROCESSING');
  if (!processing.length) return;

  const clip = await getTermuxClipboard();
  if (!clip || clip.length < 12) return;

  // Never mistake our own copied dispatch value (phone/UID/email) for a completed receipt
  for (const o of processing) {
    const target = extractDispatchTarget(o);
    if (target.primaryValue && clip.trim() === target.primaryValue.trim()) {
      return;
    }
  }

  if (!RECARVEN_RECEIPT_REGEX.test(clip)) return;

  const clipHash = crypto.createHash('sha256').update(`clip_rcpt|${clip}`).digest('hex');
  if (hasSeenBankAlert(clipHash)) return;

  const hasRecarvenWord = /recarven/i.test(clip);
  const matchedOrder = findMatchingOrderForReceipt(clip, processing, !hasRecarvenWord);
  if (!matchedOrder) return;

  markBankAlertSeen(clipHash);
  await completeOrderWithReceipt(matchedOrder, clip, 'Portapapeles Recarven');
}

async function scanOnce() {
  let stdout = '';
  try {
    const res = await execFileAsync('termux-notification-list', [], { timeout: 7000 });
    stdout = res.stdout;
  } catch {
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

  let openOrders = listOpenOrdersForMatching();
  if (!openOrders.length) return;

  // Phase 1: Match incoming Bank / Binance / Wallet notifications to open orders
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

    // Check how many open orders share a given amount to avoid false positives when ref is missing
    const candidates = [];
    for (const order of openOrders) {
      const reasons = [];
      let detectedRef = '';
      let detectedAmount = '';
      let refMatched = false;
      let amtMatched = false;

      const orderRef = String(order.reference || '').trim().toUpperCase();
      if (orderRef && refs.length) {
        const hitRef = refs.find(r => r === orderRef || orderRef.endsWith(r) || r.endsWith(orderRef));
        if (hitRef) {
          reasons.push('Referencia coincidente');
          detectedRef = hitRef;
          refMatched = true;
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
          amtMatched = true;
        }
      }

      if (reasons.length) {
        candidates.push({ order, reasons, detectedRef, detectedAmount, refMatched, amtMatched });
      }
    }

    for (const cand of candidates) {
      const { order, reasons, detectedRef, detectedAmount, refMatched, amtMatched } = cand;
      const orderAlertKey = `matched_order:${order.code}`;
      if (hasSeenBankAlert(orderAlertKey)) continue;
      markBankAlertSeen(orderAlertKey);

      const sameAmountCount = candidates.filter(c => c.amtMatched).length;
      const confirmedMatch =
        (refMatched && amtMatched) ||
        (refMatched && String(order.reference || '').trim().length >= 6) ||
        (amtMatched && sameAmountCount === 1);

      const automationInfo = { copiedValue: '', openedRecarven: false };

      if (confirmedMatch) {
        const updated = updateOrderDispatch(order.code, 'PROCESSING', null);
        const target = extractDispatchTarget(updated || order);
        if (target.primaryValue) {
          const copied = await setTermuxClipboard(target.primaryValue);
          if (copied) automationInfo.copiedValue = target.primaryValue;
        }
        await showDispatchNotification(updated || order, target);
        if (AUTO_OPEN_RECARVEN) {
          automationInfo.openedRecarven = await openRecarvenTarget(RECARVEN_APP_PACKAGE);
        }
      }

      await sendMatchAlert(order, { reasons, detectedRef, detectedAmount }, automationInfo);
    }
  }

  // Refresh open orders (Phase 1 may have moved an order into PROCESSING)
  openOrders = listOpenOrdersForMatching();
  if (!openOrders.length) return;

  // Phase 2: Auto-detect Recarven confirmation notification OR copied Recarven receipt
  await scanRecarvenReceipts(notifications, openOrders);
  openOrders = listOpenOrdersForMatching();
  if (openOrders.length) {
    await scanClipboardReceipt(openOrders);
  }
}

async function main() {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
    console.error('Faltan BOT_TOKEN o ADMIN_CHAT_ID en .env.');
    process.exit(1);
  }
  console.log(`TeraVen Termux:API payment & dispatch watcher activo (cada ${WATCH_INTERVAL_SEC}s).`);
  await scanOnce();
  setInterval(() => {
    scanOnce().catch(() => {});
  }, WATCH_INTERVAL_SEC * 1000);
}

main();
