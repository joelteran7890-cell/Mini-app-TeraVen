import './env-loader.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import {
  getOrderByCode,
  listAdminOrders,
  listOpenOrdersForMatching,
  updateOrderDispatch,
  updateOrderStatus,
  serializePublicOrder
} from './db.js';
import {
  answerTelegramCallbackQuery,
  sendCustomerStatusNotification
} from './telegram.js';
import { getRateSnapshot, refreshAutoRate } from './fx.js';

const execFileAsync = promisify(execFile);

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_CHAT_ID = (process.env.ADMIN_CHAT_ID || '').trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const HAS_HTTPS_APP_URL = /^https:\/\/[a-z0-9.-]+/i.test(PUBLIC_BASE_URL);
const PROVIDER_NAME = String(process.env.PROVIDER_NAME || 'Proveedor').trim() || 'Proveedor';
const RAW_PROVIDER_URL = String(process.env.PROVIDER_URL || '').trim();
const PROVIDER_URL = /^https:\/\/[a-z0-9.-]+/i.test(RAW_PROVIDER_URL) ? RAW_PROVIDER_URL : '';

if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
  console.error('Faltan BOT_TOKEN o ADMIN_CHAT_ID en .env. Configúralos antes de iniciar el bot.');
  process.exit(1);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function loadCatalogSafe() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'catalogo_teraven-v4.json'), 'utf8'));
  } catch {
    return {};
  }
}

function fmtBs(n) {
  return Number(n || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function tgCall(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(BOT_TOKEN)}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(35000)
  });
  return res.json().catch(() => ({ ok: false }));
}

async function sendAdmin(text, replyMarkup = undefined) {
  const payload = {
    chat_id: ADMIN_CHAT_ID,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall('sendMessage', payload);
}

async function readTermuxBattery() {
  try {
    const { stdout } = await execFileAsync('termux-battery-status', [], { timeout: 5000 });
    const data = JSON.parse(stdout);
    const pct = Number(data?.percentage);
    const status = String(data?.status || 'desconocido');
    const plugged = String(data?.plugged || '');
    return Number.isFinite(pct)
      ? `Batería: <b>${pct}%</b> · Estado: ${escapeHtml(status)}${plugged ? ` (${escapeHtml(plugged)})` : ''}`
      : 'No se pudo leer el estado de batería.';
  } catch {
    return 'Termux:API no detectado en este equipo (instálalo desde F-Droid + pkg install termux-api).';
  }
}

async function handleCallbackQuery(cb) {
  const senderId = String(cb.from?.id || '');
  const data = String(cb.data || '');

  // Safe read-only public rate lookup (no internal FX config or admin data)
  if (data === 'pub:rate') {
    const snap = getRateSnapshot(loadCatalogSafe());
    const chatId = String(cb.message?.chat?.id || senderId);
    const lines = [
      '<b>TeraVen · Tasa vigente</b>',
      `Tasa efectiva: <b>Bs. ${fmtBs(snap.effectiveRate)} / USD</b>`,
      snap.bcvRate ? `Referencia BCV: Bs. ${fmtBs(snap.bcvRate)}` : '',
      '',
      'Los precios en bolívares mantienen tasa fija durante 15 minutos al crear tu orden.'
    ].filter(Boolean);
    await answerTelegramCallbackQuery(cb.id, `Tasa: Bs. ${fmtBs(snap.effectiveRate)} / USD`);
    await tgCall('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: HAS_HTTPS_APP_URL ? {
        inline_keyboard: [[{ text: 'Abrir tienda TeraVen', web_app: { url: PUBLIC_BASE_URL } }]]
      } : undefined
    });
    return;
  }

  if (!safeEqual(senderId, ADMIN_CHAT_ID)) {
    await answerTelegramCallbackQuery(cb.id, 'No autorizado.');
    return;
  }

  if (data === 'fx:refresh') {
    const res = await refreshAutoRate(loadCatalogSafe(), { forceRecord: true });
    await answerTelegramCallbackQuery(cb.id, res.ok ? `Tasa: Bs. ${fmtBs(res.snapshot.effectiveRate)}` : 'Error consultando tasa');
    await sendAdmin(
      res.ok
        ? `💱 <b>TeraVen · Tasa actualizada</b>\nEfectiva: <b>Bs. ${fmtBs(res.snapshot.effectiveRate)}</b>\nBCV: Bs. ${fmtBs(res.snapshot.bcvRate)}\nParalelo: Bs. ${fmtBs(res.snapshot.paraleloRate)}`
        : `No se pudo actualizar la tasa (${escapeHtml(res.error || 'red')}). Se conserva la última válida.`
    );
    return;
  }

  const parts = data.split(':');
  if (parts.length !== 3 || parts[0] !== 'dsp') {
    await answerTelegramCallbackQuery(cb.id, 'Acción no reconocida.');
    return;
  }

  const action = parts[1].toUpperCase();
  const code = parts[2].toUpperCase();
  const existing = getOrderByCode(code);
  if (!existing) {
    await answerTelegramCallbackQuery(cb.id, 'Orden no encontrada.');
    return;
  }

  if (action === 'PROCESSING') {
    if (existing.dispatch_status === 'DONE' || existing.status === 'COMPLETED') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya fue despachada.`);
      return;
    }
    if (existing.status === 'REJECTED') {
      await answerTelegramCallbackQuery(cb.id, `${code} fue rechazada.`);
      return;
    }
    const updated = updateOrderDispatch(code, 'PROCESSING', existing.dispatch_note);
    await sendCustomerStatusNotification(
      { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
      updated.admin_note || ''
    );
    await answerTelegramCallbackQuery(cb.id, `${code} en proceso.`);
  } else if (action === 'DONE') {
    if (existing.dispatch_status === 'DONE' || existing.status === 'COMPLETED') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya estaba completada.`);
      return;
    }
    if (existing.status === 'REJECTED') {
      await answerTelegramCallbackQuery(cb.id, `${code} está rechazada y no puede completarse.`);
      return;
    }
    const updated = updateOrderDispatch(code, 'DONE', existing.dispatch_note || existing.admin_note);
    const notice = await sendCustomerStatusNotification(
      { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
      updated.dispatch_note || updated.admin_note || ''
    );
    await answerTelegramCallbackQuery(cb.id, notice.sent ? `${code} completada y cliente avisado.` : `${code} completada.`);
  } else if (action === 'REJECT') {
    if (existing.dispatch_status === 'DONE' || existing.status === 'COMPLETED') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya fue completada y no puede rechazarse.`);
      return;
    }
    const updated = updateOrderStatus(code, 'REJECTED', existing.admin_note);
    const notice = await sendCustomerStatusNotification(
      { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
      updated.admin_note || ''
    );
    await answerTelegramCallbackQuery(cb.id, notice.sent ? `${code} rechazada y cliente avisado.` : `${code} rechazada.`);
  } else {
    await answerTelegramCallbackQuery(cb.id, 'Acción inválida.');
  }
}

async function sendCustomerWelcome(chatId) {
  const lines = [
    '<b>¡Bienvenido a TeraVen!</b>',
    'Recargas móviles, videojuegos, streaming, gift cards, software y cambio USDT en Venezuela.',
    '',
    '<b>Cómo comprar en 3 pasos:</b>',
    '1. Abre <b>TeraVen</b> y elige tu servicio y monto.',
    '2. Verifica bien tu número, contrato, ID o red cripto.',
    '3. Paga (tasa fija por 15 min), coloca tu referencia y sube tu comprobante.',
    '',
    '<b>Entrega y soporte:</b>',
    '• Al confirmar tu pago procesamos tu orden y te avisamos aquí mismo.',
    '• Tus comprobantes son privados. <b>Nunca</b> pedimos claves bancarias ni códigos de Telegram.',
    '• ¿Dudas o reclamos? Escribe aquí con tu código <code>RV-XXXXXX</code>.',
    '',
    HAS_HTTPS_APP_URL
      ? 'Toca el botón de abajo para entrar de forma segura:'
      : 'La tienda está en actualización temporal. Escríbenos aquí si necesitas atención.'
  ];
  const buttons = [];
  if (HAS_HTTPS_APP_URL) {
    buttons.push([{ text: 'Abrir tienda TeraVen', web_app: { url: PUBLIC_BASE_URL } }]);
  }
  buttons.push([{ text: 'Ver tasa actual', callback_data: 'pub:rate' }]);

  return tgCall('sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buttons }
  });
}

async function sendPublicRate(chatId) {
  const snap = getRateSnapshot(loadCatalogSafe());
  const lines = [
    '<b>TeraVen · Tasa vigente</b>',
    `Tasa efectiva: <b>Bs. ${fmtBs(snap.effectiveRate)} / USD</b>`,
    snap.bcvRate ? `Referencia BCV: Bs. ${fmtBs(snap.bcvRate)}` : '',
    '',
    'Los precios en bolívares mantienen tasa fija durante 15 minutos al crear tu orden.'
  ].filter(Boolean);
  return tgCall('sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: HAS_HTTPS_APP_URL ? {
      inline_keyboard: [[{ text: 'Abrir tienda TeraVen', web_app: { url: PUBLIC_BASE_URL } }]]
    } : undefined
  });
}

async function syncChatMenuButton() {
  if (!HAS_HTTPS_APP_URL) return;
  const res = await tgCall('setChatMenuButton', {
    menu_button: {
      type: 'web_app',
      text: 'TeraVen',
      web_app: { url: PUBLIC_BASE_URL }
    }
  });
  if (res?.ok) {
    console.log(`Botón de menú de Telegram vinculado a: ${PUBLIC_BASE_URL}`);
  } else {
    console.warn('No se pudo configurar el botón de menú de Telegram:', res?.description || 'error');
  }
}

async function syncBotCommands() {
  await tgCall('setMyCommands', {
    scope: { type: 'default' },
    commands: [
      { command: 'start', description: 'Bienvenida y guía rápida' },
      { command: 'tienda', description: 'Abrir tienda TeraVen' },
      { command: 'tasa', description: 'Ver tasa vigente en Bs.' },
      { command: 'ayuda', description: 'Cómo comprar y soporte' }
    ]
  });
  await tgCall('setMyCommands', {
    scope: { type: 'chat', chat_id: ADMIN_CHAT_ID },
    commands: [
      { command: 'pendientes', description: 'Órdenes por atender' },
      { command: 'resumen', description: 'Resumen de hoy' },
      { command: 'tasa', description: 'Tasa y botón de refresco' },
      { command: 'nota', description: 'Enviar PIN o nota a una orden' },
      { command: 'bateria', description: 'Estado de batería Termux' },
      { command: 'ayuda', description: 'Panel de comandos admin' }
    ]
  });
}

async function handleIncomingMessage(msg) {
  const senderId = String(msg.from?.id || '');
  const chatId = String(msg.chat?.id || '');
  const text = String(msg.text || '').trim();
  if (!text.startsWith('/')) return;

  const [rawCmd, ...rest] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split('@')[0];

  const isAdmin = safeEqual(senderId, ADMIN_CHAT_ID) && safeEqual(chatId, ADMIN_CHAT_ID);
  if (!isAdmin) {
    if (msg.chat?.type === 'private') {
      if (cmd === '/start' || cmd === '/tienda' || cmd === '/comprar' || cmd === '/ayuda' || cmd === '/help' || cmd === '/como') {
        await sendCustomerWelcome(chatId);
      } else if (cmd === '/tasa') {
        await sendPublicRate(chatId);
      }
    }
    return;
  }

  if (cmd === '/start' || cmd === '/ayuda' || cmd === '/help') {
    await sendAdmin([
      '<b>TeraVen · Control gratuito en Termux</b>',
      '',
      '• /pendientes — órdenes por atender con datos copiables',
      '• /resumen — ventas y órdenes de hoy',
      '• /tasa — tasa efectiva, BCV y Paralelo + botón de refresco',
      '• /nota RV-XXXXXX texto — guarda PIN/nota y avisa al cliente',
      '• /bateria — estado del teléfono servidor (Termux:API)',
      HAS_HTTPS_APP_URL ? `\nMini App activa: ${escapeHtml(PUBLIC_BASE_URL)}` : '\nConfigura PUBLIC_BASE_URL en .env para activar el botón de la tienda.'
    ].join('\n'), HAS_HTTPS_APP_URL ? {
      inline_keyboard: [[{ text: 'Abrir tienda TeraVen', web_app: { url: PUBLIC_BASE_URL } }]]
    } : undefined);
    return;
  }

  if (cmd === '/pendientes') {
    const open = listOpenOrdersForMatching().slice(0, 8);
    if (!open.length) {
      await sendAdmin('No hay órdenes pendientes en este momento.');
      return;
    }
    for (const row of open) {
      let fields = {};
      try { fields = JSON.parse(row.fields_json || '{}'); } catch {}
      const lines = [
        `<code>${escapeHtml(row.code)}</code> · <b>${escapeHtml(row.product)}</b>`,
        `${escapeHtml(row.variant)} · ${escapeHtml(row.total_display)} (<code>${escapeHtml(row.copy_amount || '')}</code>)`,
        `Estado: ${escapeHtml(row.status)}${row.reference ? ` · Ref: <code>${escapeHtml(row.reference)}</code>` : ''}`
      ];
      for (const [k, v] of Object.entries(fields)) {
        if (typeof v === 'boolean') continue;
        lines.push(`• ${escapeHtml(k)}: <code>${escapeHtml(v)}</code>`);
      }
      const keyboardRows = [
        [
          { text: 'En proceso', callback_data: `dsp:PROCESSING:${row.code}` },
          { text: 'Completar', callback_data: `dsp:DONE:${row.code}` },
          { text: 'Rechazar', callback_data: `dsp:REJECT:${row.code}` }
        ]
      ];
      if (PROVIDER_URL) {
        keyboardRows.push([{ text: `Abrir ${PROVIDER_NAME}`, url: PROVIDER_URL }]);
      }
      await sendAdmin(lines.join('\n'), { inline_keyboard: keyboardRows });
    }
    return;
  }

  if (cmd === '/resumen') {
    const all = listAdminOrders('');
    const today = new Date().toISOString().slice(0, 10);
    let todayCount = 0;
    let todayUsd = 0;
    let todayBs = 0;
    let openCount = 0;
    for (const r of all) {
      if (r.status === 'PENDING' || r.status === 'VERIFYING') openCount += 1;
      if (String(r.created_at || '').startsWith(today)) {
        todayCount += 1;
        if (r.status === 'COMPLETED') {
          todayUsd += Number(r.total_usd || 0);
          todayBs += Number(r.total_bs || 0);
        }
      }
    }
    await sendAdmin([
      '<b>TeraVen · Resumen de hoy</b>',
      `Órdenes hoy: <b>${todayCount}</b>`,
      `Por atender: <b>${openCount}</b>`,
      `Completadas hoy: <b>$${todayUsd.toFixed(2)} USD</b> · <b>Bs. ${fmtBs(todayBs)}</b>`
    ].join('\n'));
    return;
  }

  if (cmd === '/tasa') {
    const snap = getRateSnapshot(loadCatalogSafe());
    await sendAdmin(
      [
        '<b>TeraVen · Tasa actual</b>',
        `Efectiva: <b>Bs. ${fmtBs(snap.effectiveRate)}</b> (+${snap.bufferPct}%)`,
        `BCV Oficial: Bs. ${fmtBs(snap.bcvRate)}`,
        `Paralelo: Bs. ${fmtBs(snap.paraleloRate)}`,
        `Modo: ${escapeHtml(snap.mode)} (${escapeHtml(snap.source)})`
      ].join('\n'),
      { inline_keyboard: [[{ text: 'Actualizar ahora', callback_data: 'fx:refresh' }]] }
    );
    return;
  }

  if (cmd === '/nota') {
    const code = String(rest.shift() || '').trim().toUpperCase();
    const note = rest.join(' ').trim().slice(0, 300);
    if (!/^RV-[A-Z0-9]{4,12}$/.test(code) || !note) {
      await sendAdmin('Uso: <code>/nota RV-123456 PIN o mensaje</code>');
      return;
    }
    const existing = getOrderByCode(code);
    if (!existing) {
      await sendAdmin(`Orden <code>${escapeHtml(code)}</code> no encontrada.`);
      return;
    }
    if (existing.status === 'REJECTED') {
      await sendAdmin(`La orden <code>${escapeHtml(code)}</code> está rechazada; no se cambió su estado.`);
      return;
    }
    const updated = updateOrderDispatch(code, existing.dispatch_status === 'DONE' ? 'DONE' : 'PROCESSING', note);
    const notice = await sendCustomerStatusNotification(
      { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
      note
    );
    await sendAdmin(
      notice.sent
        ? `Nota guardada en <code>${escapeHtml(code)}</code> y enviada al cliente.`
        : `Nota guardada en <code>${escapeHtml(code)}</code>.`
    );
    return;
  }

  if (cmd === '/bateria') {
    const info = await readTermuxBattery();
    await sendAdmin(`📱 <b>Termux</b>\n${info}`);
  }
}

async function main() {
  console.log('TeraVen Telegram long-polling bot iniciado (sin webhook ni suscripciones).');
  await syncChatMenuButton().catch(err => console.warn('[bot] setChatMenuButton:', err?.message || err));
  await syncBotCommands().catch(err => console.warn('[bot] setMyCommands:', err?.message || err));
  let offset = 0;

  while (true) {
    try {
      const data = await tgCall('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      });
      if (!data.ok || !Array.isArray(data.result)) {
        const code = data?.error_code || 'UNKNOWN';
        const desc = data?.description || 'respuesta inválida';
        if (code === 409) {
          console.error('[bot] Conflicto 409: hay un webhook o segunda instancia activa. Reintentando en 10s...');
          await new Promise(r => setTimeout(r, 10000));
        } else {
          console.warn(`[bot] getUpdates falló (${code}): ${desc}`);
          const waitSec = Number(data?.parameters?.retry_after) || 3;
          await new Promise(r => setTimeout(r, Math.min(waitSec, 30) * 1000));
        }
        continue;
      }
      for (const upd of data.result) {
        try {
          if (upd.callback_query) {
            await handleCallbackQuery(upd.callback_query);
          } else if (upd.message) {
            await handleIncomingMessage(upd.message);
          }
        } catch (err) {
          console.error('[bot] Error procesando update:', err?.message || err);
        }
        offset = Math.max(offset, Number(upd.update_id) + 1);
      }
    } catch (err) {
      console.warn('[bot] Error en ciclo de polling:', err?.message || err);
      await new Promise(r => setTimeout(r, 4000));
    }
  }
}

main();
