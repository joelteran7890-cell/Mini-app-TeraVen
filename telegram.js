import crypto from 'node:crypto';

const MAX_INIT_DATA_AGE_SECONDS = 24 * 60 * 60;

function getProviderMeta() {
  const name = String(process.env.PROVIDER_NAME || 'Proveedor').trim() || 'Proveedor';
  const rawUrl = String(process.env.PROVIDER_URL || '').trim();
  const url = /^https:\/\/[a-z0-9.-]+/i.test(rawUrl) ? rawUrl : '';
  return { name, url };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function methodLabel(method, cryptoNetwork) {
  if (method === 'PAGO_MOVIL') return 'Pago Móvil (BDV 0102)';
  if (method === 'TRANSFERENCIA') return 'Transferencia (BDV VES)';
  return cryptoNetwork ? `Cripto · ${cryptoNetwork}` : 'Cripto / USDT';
}

function statusLabelEs(status) {
  if (status === 'VERIFYING') return 'En verificación';
  if (status === 'COMPLETED') return 'Completada';
  if (status === 'REJECTED') return 'Rechazada';
  return 'Pendiente de pago';
}

function buildAdminDispatchKeyboard(code) {
  const rows = [];
  const { name, url } = getProviderMeta();
  const pollingEnabled = String(process.env.ENABLE_BOT_POLLING || '').trim().toLowerCase() === 'true';
  const webhookEnabled = Boolean((process.env.BOT_WEBHOOK_SECRET || '').trim());
  if ((pollingEnabled || webhookEnabled) && /^RV-[A-Z0-9]{4,12}$/i.test(code)) {
    rows.push([
      { text: 'En proceso', callback_data: `dsp:PROCESSING:${code}` },
      { text: 'Completar', callback_data: `dsp:DONE:${code}` },
      { text: 'Rechazar', callback_data: `dsp:REJECT:${code}` }
    ]);
  }
  if (url) {
    rows.push([{ text: `Abrir ${name}`, url }]);
  }
  return rows.length ? { inline_keyboard: rows } : undefined;
}

export function verifyTelegramInitData(initData, botToken) {
  if (!initData || typeof initData !== 'string' || !botToken) {
    return { valid: false, reason: 'missing_credentials' };
  }
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    return { valid: false, reason: 'invalid_hash_format' };
  }

  params.delete('hash');
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  const expectedHex = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'signature_mismatch' };
  }

  const authDate = Number(params.get('auth_date') || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || Math.abs(nowSec - authDate) > MAX_INIT_DATA_AGE_SECONDS) {
    return { valid: false, reason: 'expired_init_data' };
  }

  let user = null;
  const userRaw = params.get('user');
  if (userRaw) {
    try {
      const parsed = JSON.parse(userRaw);
      if (parsed && parsed.id) {
        user = {
          id: String(parsed.id),
          username: parsed.username ? String(parsed.username) : '',
          first_name: parsed.first_name ? String(parsed.first_name) : ''
        };
      }
    } catch {
      return { valid: false, reason: 'invalid_user_payload' };
    }
  }

  return { valid: true, user };
}

function buildAdminOrderText(order, { isReferenceUpdate = false } = {}) {
  const header = isReferenceUpdate
    ? `🧾 <b>TeraVen · Orden actualizada (ref recibida) — </b><code>${escapeHtml(order.code)}</code>`
    : `🛒 <b>TeraVen · Nueva orden — </b><code>${escapeHtml(order.code)}</code>`;

  const lines = [
    header,
    '',
    `<b>Servicio:</b> ${escapeHtml(order.product)}`,
    `<b>Opción:</b> ${escapeHtml(order.variant)}`,
    `<b>Total:</b> ${escapeHtml(order.totalDisplay)} (<code>${escapeHtml(order.copyAmount || '')}</code>)`,
    `<b>Método:</b> ${escapeHtml(methodLabel(order.payment_method, order.crypto_network))}`,
    `<b>Estado:</b> ${escapeHtml(statusLabelEs(order.status))}`
  ];

  if (order.reference) {
    lines.push(`<b>Referencia:</b> <code>${escapeHtml(order.reference)}</code>`);
  }

  if (order.tg_username) {
    lines.push(`<b>Cliente TG:</b> @${escapeHtml(order.tg_username)} (<code>${escapeHtml(order.tg_user_id || '')}</code>)`);
  } else if (order.tg_user_id) {
    lines.push(`<b>Cliente TG ID:</b> <code>${escapeHtml(order.tg_user_id)}</code>`);
  }

  const fieldEntries = Object.entries(order.fields || {});
  if (fieldEntries.length) {
    lines.push('', '<b>Datos para despachar (toca para copiar):</b>');
    for (const [k, v] of fieldEntries) {
      const valText = typeof v === 'boolean' ? (v ? 'Sí' : 'No') : String(v);
      lines.push(`• ${escapeHtml(k)}: <code>${escapeHtml(valText)}</code>`);
    }
  }
  return lines.join('\n');
}

export async function sendOrderTelegramNotification(order, { isReferenceUpdate = false, replyToMsgId = null } = {}) {
  const token = (process.env.BOT_TOKEN || '').trim();
  const chatId = (process.env.ADMIN_CHAT_ID || '').trim();
  if (!token || !chatId) {
    return { sent: false, reason: 'bot_not_configured' };
  }

  const body = {
    chat_id: chatId,
    text: buildAdminOrderText(order, { isReferenceUpdate }),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  const markup = buildAdminDispatchKeyboard(order.code);
  if (markup) body.reply_markup = markup;
  if (Number.isInteger(Number(replyToMsgId)) && Number(replyToMsgId) > 0) {
    body.reply_to_message_id = Number(replyToMsgId);
  }

  const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return { sent: false, reason: `telegram_http_${res.status}` };
    }
    const data = await res.json().catch(() => null);
    return { sent: true, messageId: data?.result?.message_id || null };
  } catch {
    return { sent: false, reason: 'telegram_network_error' };
  }
}

export async function editOrderTelegramNotification(order, messageId, { isReferenceUpdate = true } = {}) {
  const token = (process.env.BOT_TOKEN || '').trim();
  const chatId = (process.env.ADMIN_CHAT_ID || '').trim();
  const numericId = Number(messageId);
  if (!token || !chatId || !Number.isInteger(numericId) || numericId <= 0) {
    return { edited: false, reason: 'missing_message_id' };
  }

  const body = {
    chat_id: chatId,
    message_id: numericId,
    text: buildAdminOrderText(order, { isReferenceUpdate }),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  const markup = buildAdminDispatchKeyboard(order.code);
  if (markup) body.reply_markup = markup;

  const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/editMessageText`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return { edited: false, reason: `telegram_http_${res.status}` };
    }
    return { edited: true, messageId: numericId };
  } catch {
    return { edited: false, reason: 'telegram_network_error' };
  }
}

export async function sendProofTelegramNotification(order, buffer, mime) {
  const token = (process.env.BOT_TOKEN || '').trim();
  const chatId = (process.env.ADMIN_CHAT_ID || '').trim();
  if (!token || !chatId) {
    return { sent: false, reason: 'bot_not_configured' };
  }

  const ext = mime === 'image/png' ? 'png' : (mime === 'image/webp' ? 'webp' : 'jpg');
  const captionLines = [
    `📎 <b>TeraVen · Comprobante — </b><code>${escapeHtml(order.code)}</code>`,
    `${escapeHtml(order.product)} · ${escapeHtml(order.variant)}`,
    `Total: ${escapeHtml(order.totalDisplay)}`
  ];
  if (order.reference) {
    captionLines.push(`Ref: <code>${escapeHtml(order.reference)}</code>`);
  }

  const form = new FormData();
  form.append('chat_id', chatId);
  form.append('caption', captionLines.join('\n').slice(0, 1024));
  form.append('parse_mode', 'HTML');
  const markup = buildAdminDispatchKeyboard(order.code);
  if (markup) form.append('reply_markup', JSON.stringify(markup));
  form.append('photo', new Blob([buffer], { type: mime }), `${order.code}.${ext}`);

  const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendPhoto`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      return { sent: false, reason: `telegram_http_${res.status}` };
    }
    return { sent: true };
  } catch {
    return { sent: false, reason: 'telegram_network_error' };
  }
}

export async function sendCustomerStatusNotification(order, adminNote = '') {
  const token = (process.env.BOT_TOKEN || '').trim();
  const userChatId = String(order?.tg_user_id || '').trim();
  if (!token || !userChatId || !/^\d{4,20}$/.test(userChatId)) {
    return { sent: false, reason: 'no_customer_chat' };
  }

  let emoji = '🔄';
  let title = 'Actualización de tu orden';
  if (order.status === 'COMPLETED') {
    emoji = '✅';
    title = '¡Tu orden fue completada!';
  } else if (order.status === 'REJECTED') {
    emoji = '❌';
    title = 'Tu orden requiere revisión';
  } else if (order.status === 'VERIFYING') {
    emoji = '⏳';
    title = 'Tu pago está en verificación';
  }

  const lines = [
    `${emoji} <b>TeraVen · ${escapeHtml(title)}</b>`,
    '',
    `<b>Ticket:</b> <code>${escapeHtml(order.code)}</code>`,
    `<b>Servicio:</b> ${escapeHtml(order.product)}`,
    `<b>Opción:</b> ${escapeHtml(order.variant)}`,
    `<b>Total:</b> ${escapeHtml(order.totalDisplay)}`,
    `<b>Estado:</b> ${escapeHtml(statusLabelEs(order.status))}`
  ];

  const note = String(adminNote || '').trim();
  if (note) {
    lines.push('', `<b>Comprobante / Nota:</b> <code>${escapeHtml(note)}</code>`);
  }

  const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: userChatId,
        text: lines.join('\n'),
        parse_mode: 'HTML',
        disable_web_page_preview: true
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return { sent: false, reason: `telegram_http_${res.status}` };
    }
    return { sent: true };
  } catch {
    return { sent: false, reason: 'telegram_network_error' };
  }
}

export async function answerTelegramCallbackQuery(callbackQueryId, text) {
  const token = (process.env.BOT_TOKEN || '').trim();
  if (!token || !callbackQueryId) return false;
  const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/answerCallbackQuery`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: String(text || '').slice(0, 180),
        show_alert: false
      }),
      signal: AbortSignal.timeout(5000)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function registerTelegramWebhook(publicHttpsUrl, secretToken) {
  const token = (process.env.BOT_TOKEN || '').trim();
  if (!token) return { ok: false, error: 'BOT_TOKEN no configurado.' };
  const endpoint = `https://api.telegram.org/bot${encodeURIComponent(token)}/setWebhook`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: publicHttpsUrl,
        secret_token: secretToken,
        allowed_updates: ['callback_query']
      }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.description || `HTTP_${res.status}` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Error de red con Telegram API.' };
  }
}

export function isBotNotificationConfigured() {
  return Boolean((process.env.BOT_TOKEN || '').trim() && (process.env.ADMIN_CHAT_ID || '').trim());
}
