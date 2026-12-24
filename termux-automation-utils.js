import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function getProviderName() {
  return String(process.env.PROVIDER_NAME || 'Proveedor').trim() || 'Proveedor';
}

export function getProviderUrl() {
  const raw = String(process.env.PROVIDER_URL || '').trim();
  return /^https:\/\/[a-z0-9.-]+/i.test(raw) ? raw : '';
}

export const PROVIDER_RECEIPT_REGEX = /(juegodigital|juego\s*digital|recarga\s*exitosa|comprobante\s+de\s+operaci[oó]n|transacci[oó]n\s*(?:exitosa|aprobada|completada)|nro\.?\s*op(?:eraci[oó]n)?|c[oó]digo\s*pin|voucher)/i;

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const DISPATCH_FIELD_PRIORITY = [
  'numero_telefono',
  'numero_contrato',
  'uid',
  'id_jugador',
  'player_id',
  'usuario',
  'binance_id',
  'correo_entrega',
  'correo',
  'email',
  'cuenta',
  'wallet'
];

export function extractDispatchTarget(order) {
  let fields = {};
  try {
    fields = typeof order?.fields_json === 'string'
      ? JSON.parse(order.fields_json || '{}')
      : (order?.fields || {});
  } catch {
    fields = {};
  }

  const entries = Object.entries(fields).filter(([, v]) => typeof v !== 'boolean' && String(v ?? '').trim() !== '');
  let primaryKey = '';
  let primaryValue = '';

  for (const key of DISPATCH_FIELD_PRIORITY) {
    const found = entries.find(([k]) => k === key);
    if (found) {
      primaryKey = found[0];
      primaryValue = String(found[1]).trim();
      break;
    }
  }

  if (!primaryValue && entries.length) {
    primaryKey = entries[0][0];
    primaryValue = String(entries[0][1]).trim();
  }

  const summaryParts = entries.map(([k, v]) => `${k}: ${String(v).trim()}`);
  return {
    fields,
    primaryKey,
    primaryValue,
    summaryText: summaryParts.join(' · ')
  };
}

export async function setTermuxClipboard(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  try {
    await execFileAsync('termux-clipboard-set', [value], { timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

export async function getTermuxClipboard() {
  try {
    const { stdout } = await execFileAsync('termux-clipboard-get', [], { timeout: 4000 });
    return String(stdout || '').trim();
  } catch {
    return '';
  }
}

export async function showTermuxToast(message) {
  try {
    await execFileAsync('termux-toast', ['-g', 'bottom', String(message || '').slice(0, 140)], { timeout: 3500 });
    return true;
  } catch {
    return false;
  }
}

export async function openProviderTarget(appPackage = '') {
  const pkg = String(appPackage || process.env.PROVIDER_APP_PACKAGE || '').trim();
  if (pkg && /^[a-zA-Z0-9._]+$/.test(pkg)) {
    try {
      await execFileAsync('monkey', ['-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], { timeout: 5000 });
      return true;
    } catch {}
  }
  const url = getProviderUrl();
  if (!url) return false;
  try {
    await execFileAsync('termux-open-url', [url], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function showDispatchNotification(order, dispatchTarget) {
  if (!order?.code || !/^RV-[A-Z0-9]{4,12}$/i.test(order.code)) return false;
  const helperPath = path.join(__dirname, 'termux-dispatch-helper.js');
  const nodeBin = process.execPath || 'node';
  const copyVal = dispatchTarget?.primaryValue || '';
  const providerName = getProviderName();
  const title = `Pago OK · ${order.code} (${order.product})`;
  const body = copyVal
    ? `Copiado: ${copyVal} · ${order.variant}\nPega en ${providerName} y luego toca "Completar".`
    : `${order.variant} · Abre ${providerName} para despachar.`;

  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const notifId = `teraven_dsp_${order.code}`;
  const args = [
    '--id', notifId,
    '--title', title,
    '--content', body,
    '--priority', 'high',
    '--button1', 'Copiar dato',
    '--button1-action', `${q(nodeBin)} ${q(helperPath)} copy ${order.code}`,
    '--button2', 'Abrir proveedor',
    '--button2-action', `${q(nodeBin)} ${q(helperPath)} open ${order.code}`,
    '--button3', 'Completar',
    '--button3-action', `${q(nodeBin)} ${q(helperPath)} complete ${order.code}`
  ];

  try {
    await execFileAsync('termux-notification', args, { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function removeDispatchNotification(code) {
  if (!code || !/^RV-[A-Z0-9]{4,12}$/i.test(code)) return;
  try {
    await execFileAsync('termux-notification-remove', [`teraven_dsp_${code}`], { timeout: 3000 });
  } catch {}
}

/**
 * Extracts only the customer-safe confirmation details (Tx/Ref, PIN/Serial, summary)
 * from a provider notification or copied receipt without exposing admin wallet balances.
 */
export function extractProviderReceipt(rawText, order = null) {
  const providerName = getProviderName();
  const cleaned = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .trim();
  if (!cleaned) return `Pedido despachado en ${providerName}.`;

  const txMatch = cleaned.match(/(?:transacci[oó]n|referencia|ref\.?|nro\.?\s*op(?:eraci[oó]n)?|comprobante|autorizaci[oó]n|ticket|pedido|id)[:\s#-]*([A-Za-z0-9-]{4,28})/i);
  const pinMatch = cleaned.match(/(?:pin|c[oó]digo|serial|clave|voucher|tarjeta|token)[:\s#-]*([A-Za-z0-9-]{4,40})/i);

  const parts = [];
  if (txMatch?.[1]) parts.push(`${providerName} Ref/Tx: ${txMatch[1].trim()}`);
  if (pinMatch?.[1] && pinMatch[1].trim() !== txMatch?.[1]?.trim()) {
    parts.push(`PIN/Código: ${pinMatch[1].trim()}`);
  }

  const target = order ? extractDispatchTarget(order) : { primaryValue: '' };
  if (target.primaryValue && cleaned.toLowerCase().includes(target.primaryValue.toLowerCase())) {
    parts.push(`Destino: ${target.primaryValue}`);
  }

  if (parts.length) {
    return parts.join(' · ').slice(0, 290);
  }

  const safeLines = cleaned
    .split(/\n+/)
    .map(l => l.trim())
    .filter(l => l && !/(saldo\s*(?:actual|disponible|restante)|mi\s*balance|ganancia)/i.test(l));
  const compact = safeLines.join(' · ').replace(/\s+/g, ' ').trim();
  return (compact || `Servicio procesado en ${providerName}.`).slice(0, 290);
}

export async function sendAdminTelegramNotice(text, replyToMsgId = null) {
  const token = (process.env.BOT_TOKEN || '').trim();
  const chatId = (process.env.ADMIN_CHAT_ID || '').trim();
  if (!token || !chatId) return false;
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (Number.isInteger(Number(replyToMsgId)) && Number(replyToMsgId) > 0) {
    payload.reply_to_message_id = Number(replyToMsgId);
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
    return res.ok;
  } catch {
    return false;
  }
}
