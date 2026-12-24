import './env-loader.js';
import {
  getOrderByCode,
  serializePublicOrder,
  updateOrderDispatch
} from './db.js';
import { sendCustomerStatusNotification } from './telegram.js';
import {
  PROVIDER_RECEIPT_REGEX,
  escapeHtml,
  extractDispatchTarget,
  extractProviderReceipt,
  getTermuxClipboard,
  openProviderTarget,
  removeDispatchNotification,
  sendAdminTelegramNotice,
  setTermuxClipboard,
  showTermuxToast
} from './termux-automation-utils.js';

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
    const opened = await openProviderTarget();
    if (!opened) {
      await showTermuxToast('Configura PROVIDER_URL o PROVIDER_APP_PACKAGE en .env');
    } else if (target.primaryValue) {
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
  if (order.status === 'REJECTED') {
    await removeDispatchNotification(code);
    await showTermuxToast(`${code} está rechazada y no puede completarse`);
    return;
  }

  const clip = await getTermuxClipboard();
  const isOriginalInput = target.primaryValue && clip === target.primaryValue;
  const looksLikeReceipt = clip && !isOriginalInput && !/teraven\s*·/i.test(clip) && PROVIDER_RECEIPT_REGEX.test(clip);
  const receiptNote = looksLikeReceipt
    ? extractProviderReceipt(clip, order)
    : `Pedido completado (${target.primaryValue || order.product}).`;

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
