import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createOrderRecord,
  getOrderByCode,
  listOrdersByTelegramUser,
  updateOrderReference,
  updateOrderProof,
  markOrderBotNotified,
  updateOrderStatus,
  updateOrderDispatch,
  listAdminOrders,
  getSetting,
  getPausedProductsMap,
  getProductMarginsMap,
  setProductPaused,
  setProductMargin,
  clearAllProductMargins,
  getCategoryMargins,
  setCategoryMargins,
  serializePublicOrder,
  proofsDir
} from './db.js';
import {
  verifyTelegramInitData,
  sendOrderTelegramNotification,
  sendProofTelegramNotification,
  sendCustomerStatusNotification,
  answerTelegramCallbackQuery,
  registerTelegramWebhook,
  isBotNotificationConfigured
} from './telegram.js';
import {
  getRateSnapshot,
  refreshAutoRate,
  updateFxSettings,
  startFxScheduler,
  getRateHistory
} from './fx.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Lightweight .env loader (no external dotenv dependency needed on Termux)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {}
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.disable('x-powered-by');
app.set('trust proxy', 1);

const ALLOWED_METHODS = new Set(['PAGO_MOVIL', 'TRANSFERENCIA', 'USDT']);
const ALLOWED_STATUSES = new Set(['PENDING', 'VERIFYING', 'COMPLETED', 'REJECTED']);
const ALLOWED_CRYPTO_NETS = new Set([
  'BNB Smart Chain / ETH / Base / ARB / OP / POL',
  'TRON (TRC-20)',
  'Solana (SOL / SPL)',
  'The Open Network (TON)',
  'Bitcoin (Native Segwit)',
  'Bitcoin (Taproot)'
]);
const VE_PHONE_REGEX = /^(0412|0414|0424|0416|0426)\d{7}$/;
const MAX_PROOF_BYTES = 2 * 1024 * 1024; // 2 MB decoded image limit

// In-memory catalog cache with automatic mtime reload
const catalogPath = path.join(__dirname, 'catalogo_recarven-v4.json');
let catalogCache = null;
let catalogMtime = 0;

function loadCatalog() {
  const st = fs.statSync(catalogPath);
  if (!catalogCache || st.mtimeMs !== catalogMtime) {
    catalogCache = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    catalogMtime = st.mtimeMs;
  }
  return catalogCache;
}

function getEffectiveRate(cat) {
  return getRateSnapshot(cat).effectiveRate;
}

function getBaseMarkupForProduct(cat, product) {
  const map = cat?.markup_pct_by_category || {};
  if (typeof map[product?.category] === 'number') return Number(map[product.category]);
  return Number(product?.markup_pct || 0);
}

function computeVariantPricing(cat, product, variant, effRate, categoryMargins = {}, productMargins = {}) {
  const baseMarkup = getBaseMarkupForProduct(cat, product);
  const hasProdCustom = Object.prototype.hasOwnProperty.call(productMargins, product.product);
  const hasCatCustom = Object.prototype.hasOwnProperty.call(categoryMargins, product.category);
  const targetMarkup = hasProdCustom
    ? Number(productMargins[product.product])
    : (hasCatCustom ? Number(categoryMargins[product.category]) : baseMarkup);

  const origCostUsd = Number(variant.cost_usd || 0);
  const origBaseUsd = Number(variant.base_price_usd || 0);
  const origIvaUsd = Number(variant.iva_16_usd || 0);
  const origIgtfUsd = Number(variant.igtf_if_usd || 0);

  let baseUsd = origBaseUsd;
  let ivaUsd = origIvaUsd;
  let igtfUsd = origIgtfUsd;

  if (Math.abs(targetMarkup - baseMarkup) >= 0.001) {
    if (origCostUsd > 0) {
      baseUsd = Number((origCostUsd * (1 + targetMarkup / 100)).toFixed(2));
    } else if (baseMarkup > -99) {
      baseUsd = Number((origBaseUsd * ((1 + targetMarkup / 100) / (1 + baseMarkup / 100))).toFixed(2));
    }
    ivaUsd = origIvaUsd > 0 ? Number((baseUsd * 0.16).toFixed(2)) : 0;
    igtfUsd = origIgtfUsd > 0 ? Number(((baseUsd + ivaUsd) * 0.03).toFixed(2)) : 0;
  }

  const catalogRate = Number(cat?.effective_rate_bs_per_usd || cat?.exchange_rate_bs_per_usd || effRate);
  const totalBs = Math.abs(targetMarkup - baseMarkup) < 0.001 && Math.abs(effRate - catalogRate) < 0.01 && Number(variant.ref_total_with_iva_bs) > 0
    ? Number(Number(variant.ref_total_with_iva_bs).toFixed(2))
    : Number(((baseUsd + ivaUsd) * effRate).toFixed(2));

  return {
    baseUsd,
    ivaUsd,
    igtfUsd,
    totalBs,
    targetMarkup,
    isProductMarginOverridden: hasProdCustom
  };
}

function buildEffectiveCatalog(cat) {
  const pausedMap = getPausedProductsMap();
  const categoryMargins = getCategoryMargins();
  const productMargins = getProductMarginsMap();
  const fx = getRateSnapshot(cat);
  const effRate = fx.effectiveRate;

  const baseMarkups = { ...(cat?.markup_pct_by_category || {}) };
  const effectiveMarkups = { ...baseMarkups, ...categoryMargins };

  const categories = (cat?.categories || []).map(prod => {
    const paused = Boolean(pausedMap[prod.product]);
    const hasProdCustom = Object.prototype.hasOwnProperty.call(productMargins, prod.product);
    const hasCatCustom = Object.prototype.hasOwnProperty.call(categoryMargins, prod.category);
    const markupPct = hasProdCustom
      ? productMargins[prod.product]
      : (hasCatCustom ? categoryMargins[prod.category] : getBaseMarkupForProduct(cat, prod));
    const variants = (prod.variants || []).map(v => {
      const p = computeVariantPricing(cat, prod, v, effRate, categoryMargins, productMargins);
      return {
        label: v.label,
        base_price_usd: p.baseUsd,
        iva_16_usd: p.ivaUsd,
        igtf_if_usd: p.igtfUsd,
        ref_total_with_iva_bs: p.totalBs
      };
    });
    return {
      ...prod,
      markup_pct: markupPct,
      paused,
      variants
    };
  });

  return {
    currency: cat.currency,
    updated_at: fx.updatedAt || cat.updated_at,
    exchange_rate_bs_per_usd: fx.effectiveRate,
    effective_rate_bs_per_usd: fx.effectiveRate,
    markup_pct_by_category: effectiveMarkups,
    base_markup_pct_by_category: baseMarkups,
    rate: {
      effectiveRate: fx.effectiveRate,
      source: fx.source,
      bcvRate: fx.bcvRate,
      updatedAt: fx.updatedAt
    },
    categories
  };
}

function formatBs(num) {
  return Number(num || 0).toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

function requireAdmin(req, res, next) {
  const adminKey = (process.env.ADMIN_API_KEY || '').trim();
  if (!adminKey) {
    return res.status(503).json({ ok: false, error: 'ADMIN_API_KEY no configurada en el servidor.' });
  }
  const provided = req.get('X-Admin-Key') || (req.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!safeEqualString(provided, adminKey)) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }
  next();
}

function checkOrderOwnership(req, row) {
  const providedToken = req.get('X-Receipt-Token') || String(req.body?.receiptToken || '').trim();
  const rawInitData = req.get('X-Telegram-Init-Data') || '';
  const botToken = (process.env.BOT_TOKEN || '').trim();

  if (providedToken && safeEqualString(providedToken, row.receipt_token)) {
    return true;
  }
  if (row.tg_user_id && rawInitData && botToken) {
    const check = verifyTelegramInitData(rawInitData, botToken);
    if (check.valid && check.user && check.user.id === row.tg_user_id) {
      return true;
    }
  }
  return false;
}

function validateOrderFields(requiredFields, rawFields) {
  const clean = {};
  const src = rawFields && typeof rawFields === 'object' ? rawFields : {};
  for (const fieldName of requiredFields || []) {
    if (fieldName === 'es_renovacion') {
      clean[fieldName] = Boolean(src[fieldName]);
      continue;
    }
    const val = String(src[fieldName] ?? '').trim();
    if (!val || val.length > 160) {
      return { ok: false, error: `Campo requerido inválido: ${fieldName}` };
    }
    if (fieldName === 'numero_telefono' && !VE_PHONE_REGEX.test(val)) {
      return { ok: false, error: 'Número de teléfono venezolano inválido.' };
    }
    if (fieldName === 'numero_contrato' && !/^\d{5,14}$/.test(val)) {
      return { ok: false, error: 'Número de contrato inválido.' };
    }
    if (fieldName === 'email_o_binance_id') {
      const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val);
      const isId = /^[A-Za-z0-9._-]{5,}$/.test(val);
      if (!isEmail && !isId) {
        return { ok: false, error: 'Correo o Binance ID inválido.' };
      }
    }
    if (fieldName === 'id_usuario' && val.length < 4) {
      return { ok: false, error: 'ID / UID inválido.' };
    }
    if (fieldName === 'nombre_cliente' && val.length < 2) {
      return { ok: false, error: 'Nombre inválido.' };
    }
    clean[fieldName] = val;
  }
  return { ok: true, fields: clean };
}

function generateUniqueOrderCode() {
  for (let i = 0; i < 12; i++) {
    const code = 'RV-' + crypto.randomInt(100000, 999999);
    if (!getOrderByCode(code)) return code;
  }
  return 'RV-' + Date.now().toString(36).slice(-6).toUpperCase();
}

// Basic in-memory rate limiting per IP
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 120;
const ORDER_RATE_MAX = 20;
const ipBuckets = new Map();
const orderBuckets = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of ipBuckets.entries()) {
    if (now > entry.resetAt) ipBuckets.delete(ip);
  }
  for (const [ip, entry] of orderBuckets.entries()) {
    if (now > entry.resetAt) orderBuckets.delete(ip);
  }
}, RATE_WINDOW_MS).unref();

app.use((req, res, next) => {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = ipBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    ipBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_MAX_REQ) {
    return res.status(429).json({ ok: false, error: 'Demasiadas solicitudes. Intenta en un minuto.' });
  }
  next();
});

function orderRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = orderBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    orderBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > ORDER_RATE_MAX) {
    return res.status(429).json({ ok: false, error: 'Límite temporal de órdenes alcanzado.' });
  }
  next();
}

// Security headers (no X-Frame-Options so Telegram WebApp & preview iframes work properly)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://telegram.org",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https:",
      "connect-src 'self' https://telegram.org",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'"
    ].join('; ')
  );
  next();
});

// Higher JSON limit strictly for payment screenshot upload route
app.post('/api/orders/:code/proof', express.json({ limit: '3mb' }), orderRateLimit, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const row = getOrderByCode(code);
    if (!row) {
      return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
    }
    if (!checkOrderOwnership(req, row)) {
      return res.status(403).json({ ok: false, error: 'No autorizado para adjuntar comprobante.' });
    }

    const rawDataUrl = String(req.body?.imageData || '').trim();
    const match = rawDataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
      return res.status(400).json({ ok: false, error: 'Formato inválido. Sube una imagen JPG, PNG o WebP.' });
    }

    const b64Clean = match[2].replace(/\s+/g, '');
    const buf = Buffer.from(b64Clean, 'base64');
    if (!buf.length || buf.length > MAX_PROOF_BYTES) {
      return res.status(400).json({ ok: false, error: 'La imagen supera el límite de 2 MB.' });
    }

    // Magic-bytes verification (never trust client MIME label)
    const detected = detectImageMime(buf);
    if (!detected) {
      return res.status(400).json({ ok: false, error: 'El archivo no es una imagen válida (JPG, PNG o WebP).' });
    }

    const filename = `${crypto.randomBytes(16).toString('hex')}${detected.ext}`;
    const destPath = path.resolve(proofsDir, filename);
    if (!destPath.startsWith(path.resolve(proofsDir) + path.sep)) {
      return res.status(400).json({ ok: false, error: 'Ruta inválida.' });
    }

    // Remove previous proof file for this order if replaced
    if (row.proof_filename) {
      const oldPath = path.resolve(proofsDir, path.basename(row.proof_filename));
      if (oldPath.startsWith(path.resolve(proofsDir) + path.sep) && fs.existsSync(oldPath)) {
        try { fs.unlinkSync(oldPath); } catch {}
      }
    }

    fs.writeFileSync(destPath, buf);
    const updated = updateOrderProof(code, filename, detected.mime);
    const publicOrder = serializePublicOrder(updated);

    const notifyRes = await sendProofTelegramNotification(publicOrder, buf, detected.mime);
    if (notifyRes.sent) markOrderBotNotified(code);

    res.json({ ok: true, order: publicOrder, botNotified: notifyRes.sent });
  } catch (err) {
    console.error('Proof upload error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'No se pudo guardar el comprobante.' });
  }
});

app.use('/api', express.json({ limit: '32kb' }));

// Public API routes (minimal info only — no internal stack or secret-state leaks)
app.get('/api/health', (_req, res) => {
  const cat = loadCatalog();
  const fx = getRateSnapshot(cat);
  res.json({
    ok: true,
    effectiveRate: fx.effectiveRate,
    updatedAt: fx.updatedAt,
    rate: {
      effectiveRate: fx.effectiveRate,
      source: fx.source,
      bcvRate: fx.bcvRate,
      updatedAt: fx.updatedAt
    }
  });
});

app.get('/api/rate', (_req, res) => {
  const cat = loadCatalog();
  const fx = getRateSnapshot(cat);
  res.json({
    ok: true,
    effectiveRate: fx.effectiveRate,
    source: fx.source,
    bcvRate: fx.bcvRate,
    updatedAt: fx.updatedAt
  });
});

app.get('/api/catalog', (_req, res) => {
  const cat = loadCatalog();
  res.setHeader('Cache-Control', 'no-store');
  res.json(buildEffectiveCatalog(cat));
});

app.post('/api/orders', orderRateLimit, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const botToken = (process.env.BOT_TOKEN || '').trim();
    const rawInitData = req.get('X-Telegram-Init-Data') || (typeof body.initData === 'string' ? body.initData : '');

    let tgUser = null;
    if (rawInitData && botToken) {
      const check = verifyTelegramInitData(rawInitData, botToken);
      if (!check.valid) {
        return res.status(401).json({ ok: false, error: 'Sesión de Telegram inválida o expirada.' });
      }
      tgUser = check.user;
    }

    if (body.termsAccepted !== true) {
      return res.status(400).json({ ok: false, error: 'Debes aceptar los Términos y Condiciones.' });
    }

    const paymentMethod = String(body.payment_method || '').trim().toUpperCase();
    if (!ALLOWED_METHODS.has(paymentMethod)) {
      return res.status(400).json({ ok: false, error: 'Método de pago inválido.' });
    }

    let cryptoNetwork = null;
    if (paymentMethod === 'USDT') {
      const net = String(body.crypto_network || '').trim();
      if (!ALLOWED_CRYPTO_NETS.has(net)) {
        return res.status(400).json({ ok: false, error: 'Red cripto inválida.' });
      }
      cryptoNetwork = net;
    }

    const cat = loadCatalog();
    const product = (cat.categories || []).find(p => p.product === body.product);
    if (!product) {
      return res.status(400).json({ ok: false, error: 'Producto no encontrado en el catálogo.' });
    }
    const pausedMap = getPausedProductsMap();
    if (pausedMap[product.product]) {
      return res.status(400).json({ ok: false, error: 'Este servicio está temporalmente agotado o pausado.' });
    }
    const variant = (product.variants || []).find(v => v.label === body.variant);
    if (!variant) {
      return res.status(400).json({ ok: false, error: 'Opción no válida para este producto.' });
    }

    const fieldCheck = validateOrderFields(product.fields_required, body.fields);
    if (!fieldCheck.ok) {
      return res.status(400).json({ ok: false, error: fieldCheck.error });
    }

    const reference = String(body.reference || '').trim();
    if (reference) {
      if (paymentMethod === 'USDT') {
        if (reference.length < 4 || reference.length > 120) {
          return res.status(400).json({ ok: false, error: 'Referencia o hash inválido.' });
        }
      } else if (!/^[A-Za-z0-9-]{4,24}$/.test(reference)) {
        return res.status(400).json({ ok: false, error: 'Número de referencia inválido.' });
      }
    }

    // Authoritative server-side price calculation (live FX + live admin category & product margins)
    const effRate = getEffectiveRate(cat);
    const categoryMargins = getCategoryMargins();
    const productMargins = getProductMarginsMap();
    const priced = computeVariantPricing(cat, product, variant, effRate, categoryMargins, productMargins);
    const baseUsd = priced.baseUsd;
    const ivaUsd = priced.ivaUsd;
    const igtfUsd = paymentMethod === 'USDT' ? priced.igtfUsd : 0;
    const totalUsd = Number((baseUsd + ivaUsd + igtfUsd).toFixed(2));
    const totalBs = priced.totalBs;

    const totalDisplay = paymentMethod === 'USDT'
      ? `$${totalUsd.toFixed(2)} USDT`
      : `Bs. ${formatBs(totalBs)}`;
    const copyAmount = paymentMethod === 'USDT'
      ? totalUsd.toFixed(2)
      : totalBs.toFixed(2);

    const code = generateUniqueOrderCode();
    const receiptToken = crypto.randomBytes(16).toString('hex');
    const nowIso = new Date().toISOString();
    const status = reference ? 'VERIFYING' : 'PENDING';

    const row = createOrderRecord({
      code,
      receipt_token: receiptToken,
      tg_user_id: tgUser ? tgUser.id : null,
      tg_username: tgUser ? tgUser.username : null,
      product: product.product,
      category: product.category,
      variant: variant.label,
      payment_method: paymentMethod,
      crypto_network: cryptoNetwork,
      reference: reference || null,
      total_bs: totalBs,
      total_usd: totalUsd,
      total_display: totalDisplay,
      copy_amount: copyAmount,
      rate_bs_per_usd: effRate,
      fields: fieldCheck.fields,
      status,
      terms_accepted_at: nowIso,
      bot_notified: false,
      created_at: nowIso,
      updated_at: nowIso
    });

    const publicOrder = serializePublicOrder(row);
    const notifyRes = await sendOrderTelegramNotification({
      ...publicOrder,
      tg_user_id: row.tg_user_id,
      tg_username: row.tg_username
    });
    if (notifyRes.sent) {
      markOrderBotNotified(code);
      publicOrder.botNotified = true;
    }

    res.status(201).json({
      ok: true,
      order: publicOrder,
      receiptToken,
      botNotified: notifyRes.sent,
      telegramVerified: Boolean(tgUser)
    });
  } catch (err) {
    console.error('Order creation error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'No se pudo registrar la orden en el servidor.' });
  }
});

app.get('/api/orders', (req, res) => {
  const botToken = (process.env.BOT_TOKEN || '').trim();
  const rawInitData = req.get('X-Telegram-Init-Data') || '';
  if (!botToken || !rawInitData) {
    return res.json({ ok: true, orders: [], authenticated: false });
  }
  const check = verifyTelegramInitData(rawInitData, botToken);
  if (!check.valid || !check.user) {
    return res.status(401).json({ ok: false, error: 'Sesión de Telegram inválida.' });
  }
  const rows = listOrdersByTelegramUser(check.user.id);
  res.json({
    ok: true,
    authenticated: true,
    orders: rows.map(serializePublicOrder)
  });
});

app.post('/api/orders/status-check', (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 20) : [];
  const updates = [];
  for (const item of items) {
    const code = String(item?.code || '').trim();
    const token = String(item?.receiptToken || '').trim();
    if (!code || !token) continue;
    const row = getOrderByCode(code);
    if (!row || !safeEqualString(token, row.receipt_token)) continue;
    updates.push(serializePublicOrder(row));
  }
  res.json({ ok: true, orders: updates });
});

app.patch('/api/orders/:code/reference', orderRateLimit, async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const row = getOrderByCode(code);
  if (!row) {
    return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
  }

  if (!checkOrderOwnership(req, row)) {
    return res.status(403).json({ ok: false, error: 'No autorizado para actualizar esta orden.' });
  }

  const ref = String(req.body?.reference || '').trim();
  if (row.payment_method === 'USDT') {
    if (ref.length < 4 || ref.length > 120) {
      return res.status(400).json({ ok: false, error: 'Referencia o hash inválido.' });
    }
  } else if (!/^[A-Za-z0-9-]{4,24}$/.test(ref)) {
    return res.status(400).json({ ok: false, error: 'Número de referencia inválido.' });
  }

  const updated = updateOrderReference(code, ref);
  const publicOrder = serializePublicOrder(updated);
  const notifyRes = await sendOrderTelegramNotification(
    { ...publicOrder, tg_user_id: updated.tg_user_id, tg_username: updated.tg_username },
    { isReferenceUpdate: true }
  );
  if (notifyRes.sent) markOrderBotNotified(code);

  res.json({ ok: true, order: publicOrder, botNotified: notifyRes.sent });
});

// Optional Telegram webhook for one-tap admin dispatch callbacks
app.post('/api/telegram/webhook', async (req, res) => {
  const expectedSecret = (process.env.BOT_WEBHOOK_SECRET || '').trim();
  const adminChatId = (process.env.ADMIN_CHAT_ID || '').trim();
  if (!expectedSecret || !adminChatId) {
    return res.status(503).json({ ok: false });
  }
  const providedSecret = req.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!safeEqualString(providedSecret, expectedSecret)) {
    return res.status(401).json({ ok: false });
  }

  const cb = req.body?.callback_query;
  if (!cb || !cb.id || typeof cb.data !== 'string') {
    return res.json({ ok: true });
  }

  const senderId = String(cb.from?.id || '');
  if (!safeEqualString(senderId, adminChatId)) {
    await answerTelegramCallbackQuery(cb.id, 'No autorizado.');
    return res.json({ ok: true });
  }

  const parts = cb.data.split(':');
  if (parts.length !== 3 || parts[0] !== 'dsp') {
    await answerTelegramCallbackQuery(cb.id, 'Acción no reconocida.');
    return res.json({ ok: true });
  }

  const action = parts[1].toUpperCase();
  const code = parts[2].toUpperCase();
  const existing = getOrderByCode(code);
  if (!existing) {
    await answerTelegramCallbackQuery(cb.id, 'Orden no encontrada.');
    return res.json({ ok: true });
  }

  if (action === 'PROCESSING') {
    if (existing.dispatch_status === 'DONE') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya fue despachada.`);
      return res.json({ ok: true });
    }
    const updated = updateOrderDispatch(code, 'PROCESSING', existing.dispatch_note);
    await sendCustomerStatusNotification({ ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id }, updated.admin_note || '');
    await answerTelegramCallbackQuery(cb.id, `${code} marcada en proceso.`);
  } else if (action === 'DONE') {
    if (existing.dispatch_status === 'DONE') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya estaba completada.`);
      return res.json({ ok: true });
    }
    const updated = updateOrderDispatch(code, 'DONE', existing.dispatch_note || existing.admin_note);
    const notice = await sendCustomerStatusNotification({ ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id }, updated.dispatch_note || updated.admin_note || '');
    await answerTelegramCallbackQuery(cb.id, notice.sent ? `${code} completada y cliente avisado.` : `${code} marcada como completada.`);
  } else if (action === 'REJECT') {
    const updated = updateOrderStatus(code, 'REJECTED', existing.admin_note);
    const notice = await sendCustomerStatusNotification({ ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id }, updated.admin_note || '');
    await answerTelegramCallbackQuery(cb.id, notice.sent ? `${code} rechazada y cliente avisado.` : `${code} rechazada.`);
  } else {
    await answerTelegramCallbackQuery(cb.id, 'Acción inválida.');
  }

  res.json({ ok: true });
});

// Admin API (all routes require ADMIN_API_KEY env var)
app.get('/api/admin/summary', requireAdmin, (_req, res) => {
  const all = listAdminOrders('');
  const todayIso = new Date().toISOString().slice(0, 10);
  const counts = { total: all.length, PENDING: 0, VERIFYING: 0, COMPLETED: 0, REJECTED: 0 };
  let processingCount = 0;
  let todayOrders = 0;
  let todayUsd = 0;
  let todayBs = 0;
  let completedUsd = 0;

  for (const r of all) {
    if (counts[r.status] !== undefined) counts[r.status] += 1;
    if (r.dispatch_status === 'PROCESSING' && r.status !== 'COMPLETED' && r.status !== 'REJECTED') {
      processingCount += 1;
    }
    if (r.status === 'COMPLETED') completedUsd += Number(r.total_usd || 0);
    if (String(r.created_at || '').startsWith(todayIso)) {
      todayOrders += 1;
      if (r.status === 'COMPLETED') {
        todayUsd += Number(r.total_usd || 0);
        todayBs += Number(r.total_bs || 0);
      }
    }
  }

  const cat = loadCatalog();
  res.json({
    ok: true,
    counts,
    processingCount,
    today: {
      orders: todayOrders,
      completedUsd: Number(todayUsd.toFixed(2)),
      completedBs: Number(todayBs.toFixed(2))
    },
    completedUsdTotal: Number(completedUsd.toFixed(2)),
    botConfigured: isBotNotificationConfigured(),
    webhookConfigured: Boolean((process.env.BOT_WEBHOOK_SECRET || '').trim()),
    rate: getRateSnapshot(cat),
    rateHistory: getRateHistory(12)
  });
});

app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const statusParam = String(req.query.status || '').trim().toUpperCase();
  const filter = ALLOWED_STATUSES.has(statusParam) ? statusParam : '';
  const rows = listAdminOrders(filter).map(row => ({
    ...serializePublicOrder(row),
    tg_user_id: row.tg_user_id,
    tg_username: row.tg_username
  }));
  res.json({ ok: true, orders: rows });
});

app.get('/api/admin/orders/:code/proof', requireAdmin, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const row = getOrderByCode(code);
  if (!row || !row.proof_filename) {
    return res.status(404).json({ ok: false, error: 'Comprobante no encontrado.' });
  }
  const safeName = path.basename(row.proof_filename);
  const fullPath = path.resolve(proofsDir, safeName);
  if (!fullPath.startsWith(path.resolve(proofsDir) + path.sep) || !fs.existsSync(fullPath)) {
    return res.status(404).json({ ok: false, error: 'Archivo no disponible.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', row.proof_mime || 'image/jpeg');
  res.setHeader('Content-Disposition', `inline; filename="${code}.jpg"`);
  res.sendFile(fullPath);
});

app.patch('/api/admin/orders/:code/status', requireAdmin, async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const status = String(req.body?.status || '').trim().toUpperCase();
  const adminNote = req.body?.admin_note !== undefined ? String(req.body.admin_note || '').trim().slice(0, 300) : null;
  if (!ALLOWED_STATUSES.has(status)) {
    return res.status(400).json({ ok: false, error: 'Estado inválido.' });
  }
  const existing = getOrderByCode(code);
  if (!existing) {
    return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
  }
  const updated = updateOrderStatus(code, status, adminNote ?? existing.admin_note);
  const publicOrder = serializePublicOrder(updated);

  let customerNotified = false;
  if (status !== existing.status && ['VERIFYING', 'COMPLETED', 'REJECTED'].includes(status)) {
    const notice = await sendCustomerStatusNotification(
      { ...publicOrder, tg_user_id: updated.tg_user_id },
      updated.admin_note || ''
    );
    customerNotified = notice.sent;
  }

  res.json({
    ok: true,
    order: { ...publicOrder, tg_user_id: updated.tg_user_id, tg_username: updated.tg_username },
    customerNotified
  });
});

app.post('/api/admin/orders/:code/dispatch', requireAdmin, async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const dispatchStatus = String(req.body?.dispatch_status || '').trim().toUpperCase();
  const dispatchNote = req.body?.dispatch_note !== undefined ? String(req.body.dispatch_note || '').trim().slice(0, 300) : null;
  const force = req.body?.force === true;

  const allowedDispatch = new Set(['READY', 'PROCESSING', 'DONE', 'FAILED']);
  if (!allowedDispatch.has(dispatchStatus)) {
    return res.status(400).json({ ok: false, error: 'Estado de despacho inválido.' });
  }
  const existing = getOrderByCode(code);
  if (!existing) {
    return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
  }
  if (dispatchStatus === 'DONE' && existing.dispatch_status === 'DONE' && !force) {
    return res.status(409).json({ ok: false, error: 'Esta orden ya fue marcada como despachada.' });
  }

  const updated = updateOrderDispatch(code, dispatchStatus, dispatchNote ?? existing.dispatch_note);
  const publicOrder = serializePublicOrder(updated);

  let customerNotified = false;
  if (dispatchStatus === 'DONE' || (dispatchStatus === 'PROCESSING' && existing.status === 'PENDING')) {
    const notice = await sendCustomerStatusNotification(
      { ...publicOrder, tg_user_id: updated.tg_user_id },
      updated.dispatch_note || updated.admin_note || ''
    );
    customerNotified = notice.sent;
  }

  res.json({
    ok: true,
    order: { ...publicOrder, tg_user_id: updated.tg_user_id, tg_username: updated.tg_username },
    customerNotified
  });
});

app.post('/api/admin/telegram/webhook', requireAdmin, async (req, res) => {
  const secret = (process.env.BOT_WEBHOOK_SECRET || '').trim();
  if (!secret || secret.length < 16) {
    return res.status(400).json({ ok: false, error: 'Configura BOT_WEBHOOK_SECRET (mínimo 16 caracteres) en .env.' });
  }
  const baseUrl = String(req.body?.baseUrl || process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+/i.test(baseUrl)) {
    return res.status(400).json({ ok: false, error: 'Se requiere una URL HTTPS válida para el webhook de Telegram.' });
  }
  const result = await registerTelegramWebhook(`${baseUrl}/api/telegram/webhook`, secret);
  res.status(result.ok ? 200 : 502).json(result);
});

app.get('/api/admin/rate', requireAdmin, (_req, res) => {
  const cat = loadCatalog();
  res.json({
    ok: true,
    rate: getRateSnapshot(cat),
    history: getRateHistory(15)
  });
});

app.post('/api/admin/rate', requireAdmin, (req, res) => {
  const cat = loadCatalog();
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // Backwards-compatible payload ({ effective_rate_bs_per_usd }) or full FX config
  const hasFullConfig = body.mode !== undefined || body.source !== undefined || body.bufferPct !== undefined;
  const result = updateFxSettings(
    {
      mode: hasFullConfig ? body.mode : 'manual',
      source: body.source,
      bufferPct: body.bufferPct,
      manualRate: body.manualRate ?? body.effective_rate_bs_per_usd
    },
    cat
  );
  if (!result.ok) {
    return res.status(400).json({ ok: false, error: result.error });
  }
  res.json({
    ok: true,
    effectiveRate: result.snapshot.effectiveRate,
    updatedAt: result.snapshot.updatedAt,
    rate: result.snapshot,
    history: getRateHistory(15)
  });
});

app.post('/api/admin/rate/refresh', requireAdmin, async (_req, res) => {
  const cat = loadCatalog();
  const result = await refreshAutoRate(cat, { forceRecord: true });
  res.status(result.ok ? 200 : 502).json({
    ok: result.ok,
    error: result.error || undefined,
    rate: result.snapshot,
    history: getRateHistory(15)
  });
});

function buildAdminCatalogPayload(cat) {
  const pausedMap = getPausedProductsMap();
  const customMargins = getCategoryMargins();
  const productMargins = getProductMarginsMap();
  const baseMarkups = { ...(cat?.markup_pct_by_category || {}) };
  const effRate = getEffectiveRate(cat);

  const categoriesMeta = Object.keys(baseMarkups).map(name => ({
    category: name,
    baseMarginPct: Number(baseMarkups[name]),
    currentMarginPct: Object.prototype.hasOwnProperty.call(customMargins, name)
      ? customMargins[name]
      : Number(baseMarkups[name]),
    isOverridden: Object.prototype.hasOwnProperty.call(customMargins, name)
  }));

  const products = (cat?.categories || []).map(p => {
    const firstVar = p.variants?.[0] || null;
    const priced = firstVar ? computeVariantPricing(cat, p, firstVar, effRate, customMargins, productMargins) : null;
    const catMargin = Object.prototype.hasOwnProperty.call(customMargins, p.category)
      ? customMargins[p.category]
      : getBaseMarkupForProduct(cat, p);
    const hasProdMargin = Object.prototype.hasOwnProperty.call(productMargins, p.product);
    return {
      product: p.product,
      category: p.category,
      deliveryType: p.delivery_type || 'inmediata',
      paused: Boolean(pausedMap[p.product]),
      variantsCount: (p.variants || []).length,
      categoryMarginPct: catMargin,
      marginPct: hasProdMargin ? productMargins[p.product] : catMargin,
      isMarginOverridden: hasProdMargin,
      minBs: priced ? priced.totalBs : 0,
      minUsd: priced ? Number((priced.baseUsd + priced.ivaUsd).toFixed(2)) : 0
    };
  });

  return {
    categories: categoriesMeta,
    products
  };
}

app.get('/api/admin/catalog', requireAdmin, (_req, res) => {
  const cat = loadCatalog();
  res.json({ ok: true, ...buildAdminCatalogPayload(cat) });
});

app.patch('/api/admin/catalog/product', requireAdmin, (req, res) => {
  const cat = loadCatalog();
  const productName = String(req.body?.product || '').trim();
  const exists = (cat?.categories || []).some(p => p.product === productName);
  if (!exists) {
    return res.status(404).json({ ok: false, error: 'Servicio no encontrado en el catálogo.' });
  }
  const updates = {};
  if (req.body?.paused !== undefined) {
    updates.paused = setProductPaused(productName, Boolean(req.body.paused));
  }
  if (req.body?.marginPct !== undefined) {
    const raw = req.body.marginPct;
    if (raw === null || raw === '') {
      updates.margin = setProductMargin(productName, null);
    } else {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 60) {
        return res.status(400).json({ ok: false, error: 'Porcentaje de ganancia inválido (usa 0% a 60%).' });
      }
      updates.margin = setProductMargin(productName, n);
    }
  }
  res.json({ ok: true, updated: updates, ...buildAdminCatalogPayload(cat) });
});

app.post('/api/admin/catalog/margins', requireAdmin, (req, res) => {
  const cat = loadCatalog();
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (body.reset === true) {
    setCategoryMargins({});
    clearAllProductMargins();
    return res.json({ ok: true, ...buildAdminCatalogPayload(cat) });
  }
  const incoming = body.margins && typeof body.margins === 'object' ? body.margins : {};
  const validCats = new Set(Object.keys(cat?.markup_pct_by_category || {}));
  const nextMargins = {};
  for (const [catName, rawVal] of Object.entries(incoming)) {
    if (!validCats.has(catName)) continue;
    const n = Number(rawVal);
    if (!Number.isFinite(n) || n < 0 || n > 60) {
      return res.status(400).json({ ok: false, error: `Porcentaje de ganancia inválido para ${catName} (usa 0% a 60%).` });
    }
    const baseVal = Number(cat.markup_pct_by_category[catName]);
    if (Math.abs(n - baseVal) >= 0.01) {
      nextMargins[catName] = Number(n.toFixed(2));
    }
  }
  setCategoryMargins(nextMargins);
  res.json({ ok: true, ...buildAdminCatalogPayload(cat) });
});

// Static assets
app.use('/assets/images', express.static(path.join(__dirname, 'src/assets/images'), {
  maxAge: '7d',
  dotfiles: 'ignore',
  index: false
}));

app.use('/assets/logos', express.static(path.join(__dirname, 'src/assets/logos'), {
  maxAge: '7d',
  dotfiles: 'ignore',
  index: false
}));

app.get('/catalogo_recarven-v4.json', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(catalogPath);
});

app.get(['/admin', '/admin.html'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get(['/', '/index.html'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use((req, res) => {
  const isDotPath = /(^|\/)\./.test(req.path);
  if (
    req.method === 'GET' &&
    !isDotPath &&
    !path.extname(req.path) &&
    !req.path.startsWith('/api/') &&
    !req.path.startsWith('/data/') &&
    !req.path.startsWith('/src/')
  ) {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(__dirname, 'index.html'));
  }
  res.status(404).type('text/plain').send('Not found');
});

app.listen(PORT, HOST, () => {
  const mins = startFxScheduler(() => loadCatalog());
  console.log(`TeraVen server listening at http://${HOST}:${PORT} (FX auto-refresh every ${mins} min)`);
});
