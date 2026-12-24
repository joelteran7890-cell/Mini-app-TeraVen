import './env-loader.js';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  hasSeenBankAlert,
  markBankAlertSeen,
  listOpenOrdersForMatching,
  updateOrderDispatch,
  serializePublicOrder
} from './db.js';
import { sendCustomerStatusNotification } from './telegram.js';
import {
  PROVIDER_RECEIPT_REGEX,
  escapeHtml,
  extractDispatchTarget,
  extractProviderReceipt,
  getProviderName,
  getProviderUrl,
  getTermuxClipboard,
  openProviderTarget,
  removeDispatchNotification,
  sendAdminTelegramNotice,
  setTermuxClipboard,
  showDispatchNotification,
  showTermuxToast
} from './termux-automation-utils.js';

const execFileAsync = promisify(execFile);

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_CHAT_ID = (process.env.ADMIN_CHAT_ID || '').trim();
const WATCH_INTERVAL_SEC = Math.max(8, Number(process.env.WATCH_INTERVAL_SEC || 12));
const WATCHER_ALERT_MODE = String(process.env.WATCHER_ALERT_MODE || 'reply').trim().toLowerCase(); // reply | full | off
const AUTO_OPEN_PROVIDER = String(process.env.AUTO_OPEN_PROVIDER || 'false').trim().toLowerCase() === 'true';
const AUTO_CLIPBOARD_RECEIPT = String(process.env.AUTO_CLIPBOARD_RECEIPT || 'true').trim().toLowerCase() !== 'false';
const PROVIDER_APP_PACKAGE = String(process.env.PROVIDER_APP_PACKAGE || '').trim();
const EXTRA_BANK_PACKAGES = String(process.env.EXTRA_BANK_PACKAGES || '')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);

// Never inspect notifications from messaging/system apps or TeraVen's own Telegram alerts
const IGNORED_PACKAGES = [
  'telegram',
  'thunderdog',
  'challegram',
  'nekomimi',
  'nekogram',
  'whatsapp',
  'termux',
  'discord',
  'instagram',
  'facebook',
  'snapchat',
  'orca'
];

// Only inspect notifications from banking / wallet apps (plus optional EXTRA_BANK_PACKAGES)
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
  'paypal',
  ...EXTRA_BANK_PACKAGES
];
const BANK_KEYWORD_REGEX = /(pago\s*m[oó]vil|transferencia|recibiste|abono|cr[eé]dito|dep[oó]sito|you\s+received|deposit\s+successful|usdt|binance|txid|order\s*id|ref(?:erencia)?)/i;

function isIgnoredNotification(notif) {
  const pkg = String(notif?.packageName || '').toLowerCase();
  if (IGNORED_PACKAGES.some(p => pkg.includes(p))) return true;
  const body = `${notif?.title || ''} ${notif?.content || ''}`;
  if (/teraven\s*·/i.test(body)) return true;
  return false;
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

function isProviderNotification(notif) {
  if (isIgnoredNotification(notif)) return false;
  const pkg = String(notif?.packageName || '').toLowerCase();
  if (PROVIDER_APP_PACKAGE && pkg.includes(PROVIDER_APP_PACKAGE.toLowerCase())) return true;
  if (pkg.includes('juegodigital')) return true;
  return false;
}

function isBankNotification(notif) {
  if (isIgnoredNotification(notif)) return false;
  if (isProviderNotification(notif)) return false;
  const pkg = String(notif?.packageName || '').toLowerCase();
  const body = `${notif?.title || ''} ${notif?.content || ''}`;
  const pkgMatch = ALLOWED_BANK_PACKAGES.some(p => pkg.includes(p));
  return pkgMatch && BANK_KEYWORD_REGEX.test(body);
}

async function sendMatchAlert(order, matchInfo, automationInfo) {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID || WATCHER_ALERT_MODE === 'off') return;

  const providerName = getProviderName();
  const providerUrl = getProviderUrl();
  const isCompactReply = WATCHER_ALERT_MODE !== 'full' && Boolean(order.admin_msg_id);
  const autoLines = [];
  if (automationInfo.copiedValue) {
    autoLines.push(`📋 <b>Dato copiado:</b> <code>${escapeHtml(automationInfo.copiedValue)}</code>`);
  }
  if (automationInfo.openedProvider) {
    autoLines.push(`🚀 <b>${escapeHtml(providerName)} abierto</b> en tu teléfono (pega el dato y confirma).`);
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
        `Al comprar en ${escapeHtml(providerName)}, copia el comprobante o deja que la notificación lo detecte:`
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
    const keyboard = [
      [
        { text: 'En proceso', callback_data: `dsp:PROCESSING:${order.code}` },
        { text: 'Completar', callback_data: `dsp:DONE:${order.code}` },
        { text: 'Rechazar', callback_data: `dsp:REJECT:${order.code}` }
      ]
    ];
    if (providerUrl) {
      keyboard.push([{ text: `Abrir ${providerName}`, url: providerUrl }]);
    }
    payload.reply_markup = { inline_keyboard: keyboard };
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

  const receiptSummary = extractProviderReceipt(rawReceiptText, order);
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

function findMatchingOrderForReceipt(rawText, processingOrders, requireStrictTarget = false) {
  // ONLY orders already verified by bank/wallet notification (dispatch_status === 'PROCESSING')
  if (!processingOrders.length) return null;

  const lower = String(rawText || '').toLowerCase();
  for (const order of processingOrders) {
    const target = extractDispatchTarget(order);
    if (target.primaryValue && lower.includes(target.primaryValue.toLowerCase())) {
      return order;
    }
    if (lower.includes(order.code.toLowerCase())) {
      return order;
    }
  }

  if (!requireStrictTarget && processingOrders.length === 1) {
    const only = processingOrders[0];
    const ageMs = Date.now() - new Date(only.created_at).getTime();
    if (!Number.isFinite(ageMs) || ageMs <= 60 * 60 * 1000) {
      return only;
    }
  }
  return null;
}

async function scanProviderReceipts(notifications, processingOrders) {
  if (!processingOrders.length) return;
  const providerName = getProviderName();

  for (const notif of notifications) {
    if (!isProviderNotification(notif)) continue;
    const text = `${notif?.title || ''}\n${notif?.content || ''}`.trim();
    if (!text) continue;

    const hash = crypto
      .createHash('sha256')
      .update(`provider|${notif.packageName || ''}|${notif.when || ''}|${text}`)
      .digest('hex');

    if (hasSeenBankAlert(hash)) continue;
    markBankAlertSeen(hash);

    const matchedOrder = findMatchingOrderForReceipt(text, processingOrders, false);
    if (matchedOrder) {
      await completeOrderWithReceipt(matchedOrder, text, `Notificación ${providerName}`);
    }
  }
}

async function scanClipboardReceipt(processingOrders) {
  if (!AUTO_CLIPBOARD_RECEIPT || !processingOrders.length) return;
  const providerName = getProviderName();

  const clip = await getTermuxClipboard();
  if (!clip || clip.length < 12) return;
  if (/teraven\s*·/i.test(clip)) return;

  // Never mistake our own copied dispatch value (phone/UID/email) for a completed receipt
  for (const o of processingOrders) {
    const target = extractDispatchTarget(o);
    if (target.primaryValue && clip.trim() === target.primaryValue.trim()) {
      return;
    }
  }

  if (!PROVIDER_RECEIPT_REGEX.test(clip)) return;

  const clipHash = crypto.createHash('sha256').update(`clip_rcpt|${clip}`).digest('hex');
  if (hasSeenBankAlert(clipHash)) return;

  const hasExplicitProvider = /juegodigital|juego\s*digital/i.test(clip);
  const matchedOrder = findMatchingOrderForReceipt(clip, processingOrders, !hasExplicitProvider);
  if (!matchedOrder) return;

  markBankAlertSeen(clipHash);
  await completeOrderWithReceipt(matchedOrder, clip, `Portapapeles ${providerName}`);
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

  // Phase 1: Match ONLY incoming Bank / Wallet notifications to open orders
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

      const confirmedMatch =
        (refMatched && amtMatched) ||
        (refMatched && String(order.reference || '').trim().length >= 6);

      const automationInfo = { copiedValue: '', openedProvider: false };

      if (confirmedMatch) {
        markBankAlertSeen(orderAlertKey);
        const updated = updateOrderDispatch(order.code, 'PROCESSING', null);
        const target = extractDispatchTarget(updated || order);
        if (target.primaryValue) {
          const copied = await setTermuxClipboard(target.primaryValue);
          if (copied) automationInfo.copiedValue = target.primaryValue;
        }
        await showDispatchNotification(updated || order, target);
        if (AUTO_OPEN_PROVIDER) {
          automationInfo.openedProvider = await openProviderTarget(PROVIDER_APP_PACKAGE);
        }
      }

      await sendMatchAlert(order, { reasons, detectedRef, detectedAmount }, automationInfo);
    }
  }

  // Phase 2: Auto-detect provider receipt ONLY for orders already confirmed by bank (PROCESSING)
  openOrders = listOpenOrdersForMatching();
  const processingOrders = openOrders.filter(o => o.dispatch_status === 'PROCESSING');
  if (!processingOrders.length) return;

  await scanProviderReceipts(notifications, processingOrders);
  const stillProcessing = listOpenOrdersForMatching().filter(o => o.dispatch_status === 'PROCESSING');
  if (stillProcessing.length) {
    await scanClipboardReceipt(stillProcessing);
  }
}

let isScanning = false;
async function safeScanOnce() {
  if (isScanning) return;
  isScanning = true;
  try {
    await scanOnce();
  } catch (err) {
    console.error('[watcher] Error en scanOnce:', err?.message || err);
  } finally {
    isScanning = false;
  }
}

async function main() {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
    console.error('Faltan BOT_TOKEN o ADMIN_CHAT_ID en .env.');
    process.exit(1);
  }
  console.log(`TeraVen Termux:API payment & dispatch watcher activo (cada ${WATCH_INTERVAL_SEC}s).`);
  await safeScanOnce();
  setInterval(() => {
    safeScanOnce();
  }, WATCH_INTERVAL_SEC * 1000);
}

main();
