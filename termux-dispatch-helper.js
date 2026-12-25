import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getOrderByCode,
  serializePublicOrder,
  updateOrderDispatch
} from './db.js';
import { sendCustomerStatusNotification } from './telegram.js';
import {
  escapeHtml,
  extractDispatchTarget,
  extractRecarvenReceipt,
  getTermuxClipboard,
  openRecarvenTarget,
  removeDispatchNotification,
  sendAdminTelegramNotice,
  setTermuxClipboard,
  showTermuxToast
} from './termux-automation-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

async function run() {
  const action = String(process.argv[2] || '').trim().toLowerCase();
  const code = String(process.argv[3] || '').trim().toUpperCase();

  if (!['copy', 'open', 'complete'].includes(action) || !/^RV-[A-Z0-9]{4,12}$/i.test(code)) {
    console.error('Uso: node termux-dispatch-helper.js <copy|open|complete> RV-XXXXXX');
    process.exit(1);
  }

  const order = getOrderByCode(code);
  if (!order) {
    await showTermuxToast(`TeraVen: Orden ${code} no encontrada`);
    process.exit(1);
  }

  const target = extractDispatchTarget(order);

  if (action === 'copy') {
    const ok = await setTermuxClipboard(target.primaryValue || target.summaryText);
    await showTermuxToast(ok
      ? `Copiado (${code}): ${target.primaryValue || target.summaryText}`
      : `Sin Termux:API para copiar (${code})`);
    return;
  }

  if (action === 'open') {
    if (target.primaryValue) {
      await setTermuxClipboard(target.primaryValue);
    }
    await openRecarvenTarget();
    if (target.primaryValue) {
      await showTermuxToast(`Dato copiado: ${target.primaryValue}`);
    }
    return;
  }

  // action === 'complete'
  if (order.dispatch_status === 'DONE' && order.status === 'COMPLETED') {
    await removeDispatchNotification(code);
    await showTermuxToast(`${code} ya estaba completada`);
    return;
  }

  const clip = await getTermuxClipboard();
  const isOriginalInput = target.primaryValue && clip === target.primaryValue;
  const receiptNote = (!clip || isOriginalInput)
    ? `Pedido completado en Recarven (${target.primaryValue || order.product}).`
    : extractRecarvenReceipt(clip, order);

  const updated = updateOrderDispatch(code, 'DONE', receiptNote);
  const customerNotice = await sendCustomerStatusNotification(
    { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
    receiptNote
  );

  await sendAdminTelegramNotice(
    [
      `🚀 <b>Entregada — </b><code>${escapeHtml(code)}</code>`,
      `<b>Comprobante:</b> ${escapeHtml(receiptNote)}`,
      customerNotice.sent
        ? 'Cliente notificado por Telegram y Mini App actualizada.'
        : 'Mini App actualizada a Completada.'
    ].join('\n'),
    order.admin_msg_id || null
  );

  await removeDispatchNotification(code);
  await showTermuxToast(`${code} completada y cliente avisado`);
}

run().catch(() => process.exit(1));
