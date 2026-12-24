import './env-loader.js';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createOrderRecord,
  getOrderByCode,
  getOrderByProviderOrderCode,
  findOrderByActiveReference,
  findRecentDuplicatePendingOrder,
  listOrdersByTelegramUser,
  updateOrderReference,
  updateOrderProof,
  markOrderBotNotified,
  setOrderAdminMsgId,
  updateOrderStatus,
  updateOrderDispatch,
  updateOrderProvider,
  getAdminSummaryMetrics,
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
  editOrderTelegramNotification,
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
import {
  JD_PROVIDER_NAME,
  getJuegoDigitalConfig,
  getPublicProviderInfo,
  jdGetProfile,
  jdGetStreamingCatalog,
  jdGetStreamingAccounts,
  jdGetStreamingAccountCode,
  jdCreateOrder,
  jdGetOrder,
  verifyJuegoDigitalSignature,
  extractDeliveredText
} from './juegodigital.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.disable('x-powered-by');
const trustProxyRaw = process.env.TRUST_PROXY;
if (trustProxyRaw === undefined || trustProxyRaw === '') {
  app.set('trust proxy', 1);
} else if (trustProxyRaw === '0' || trustProxyRaw === 'false') {
  app.set('trust proxy', false);
} else {
  const hops = Number(trustProxyRaw);
  app.set('trust proxy', Number.isInteger(hops) && hops >= 0 ? hops : 1);
}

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
const VE_PHONE_REGEX = /^(0412|0422|0414|0424|0416|0426)\d{7}$/;
const OPERATOR_PREFIX_RULES = {
  'Recarga Digitel': { prefixes: ['0412', '0422'], label: 'Digitel (0412 o 0422)' },
  'Recarga Movistar': { prefixes: ['0414', '0424'], label: 'Movistar (0414 o 0424)' },
  'Recarga Movilnet': { prefixes: ['0416', '0426'], label: 'Movilnet (0416 o 0426)' }
};
const MIN_PROOF_BYTES = 128;
const MAX_PROOF_BYTES = 2 * 1024 * 1024; // 2 MB decoded image limit
const MIN_PROOF_DIM = 60;
const MAX_PROOF_DIM = 6000;
const FORBIDDEN_PAYLOAD_RE = /<script\b|<svg\b|<\?php\b|<!doctype\s+html|<html\b|javascript:|onerror\s*=|onload\s*=/i;

// In-memory catalog cache with automatic mtime reload
const catalogPath = path.join(__dirname, 'catalogo_teraven-v4.json');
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
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

function bufferContainsSuspiciousText(buf) {
  const sample = buf.toString('latin1');
  return FORBIDDEN_PAYLOAD_RE.test(sample);
}

function sanitizeJpegBuffer(buf) {
  if (buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return { ok: false, error: 'Estructura JPEG inválida.' };
  }
  const kept = [buf.subarray(0, 2)];
  let pos = 2;
  let width = 0;
  let height = 0;
  let hitSos = false;
  let hitEoi = false;
  let strippedMetadata = false;

  while (pos < buf.length) {
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break;
    const marker = buf[pos];
    pos++;

    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      kept.push(Buffer.from([0xff, marker]));
      continue;
    }
    if (marker === 0xd9) {
      kept.push(Buffer.from([0xff, 0xd9]));
      hitEoi = true;
      if (pos < buf.length) strippedMetadata = true; // Drop trailing appended bytes
      break;
    }
    if (pos + 2 > buf.length) {
      return { ok: false, error: 'Imagen JPEG incompleta o corrupta.' };
    }
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) {
      return { ok: false, error: 'Segmento JPEG inválido.' };
    }
    const segBody = buf.subarray(pos + 2, pos + segLen);

    const isSof = (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segBody.length < 5) return { ok: false, error: 'Cabecera de dimensiones JPEG inválida.' };
      height = segBody.readUInt16BE(1);
      width = segBody.readUInt16BE(3);
    }

    // Filter out EXIF/XMP/IPTC/ICC/comments (APP1..APP15, COM) so no hidden info leaks or exploits pass
    const isStrippableMeta = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (isStrippableMeta) {
      if (bufferContainsSuspiciousText(segBody)) {
        return { ok: false, error: 'La imagen contiene código o metadatos no permitidos.' };
      }
      strippedMetadata = true;
      pos += segLen;
      continue;
    }

    if (marker === 0xda) {
      kept.push(Buffer.from([0xff, marker]), buf.subarray(pos, pos + segLen));
      pos += segLen;
      const scanStart = pos;
      hitSos = true;
      while (pos < buf.length - 1) {
        if (buf[pos] === 0xff) {
          const next = buf[pos + 1];
          if (next === 0xd9) {
            kept.push(buf.subarray(scanStart, pos + 2));
            pos += 2;
            hitEoi = true;
            if (pos < buf.length) strippedMetadata = true;
            break;
          }
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
            pos += 2;
            continue;
          }
        }
        pos++;
      }
      break;
    }

    kept.push(Buffer.from([0xff, marker]), buf.subarray(pos, pos + segLen));
    pos += segLen;
  }

  if (!hitSos || !hitEoi || !width || !height) {
    return { ok: false, error: 'La imagen JPEG está incompleta o no es válida.' };
  }
  if (width < MIN_PROOF_DIM || height < MIN_PROOF_DIM || width > MAX_PROOF_DIM || height > MAX_PROOF_DIM) {
    return { ok: false, error: `Dimensiones fuera de rango (${width}×${height} px). Sube una captura legible.` };
  }
  return { ok: true, buffer: Buffer.concat(kept), width, height, strippedMetadata };
}

function sanitizePngBuffer(buf) {
  if (buf.length < 33) {
    return { ok: false, error: 'Imagen PNG demasiado pequeña o corrupta.' };
  }
  const kept = [buf.subarray(0, 8)];
  let pos = 8;
  let width = 0;
  let height = 0;
  let hasIdat = false;
  let hasIend = false;
  let strippedMetadata = false;
  const STRIP_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME', 'iCCP']);

  while (pos + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(pos);
    const chunkType = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const totalChunkSize = 12 + chunkLen;
    if (chunkLen > 16 * 1024 * 1024 || pos + totalChunkSize > buf.length) {
      return { ok: false, error: 'Bloque PNG corrupto o truncado.' };
    }
    const chunkData = buf.subarray(pos + 8, pos + 8 + chunkLen);

    if (pos === 8) {
      if (chunkType !== 'IHDR' || chunkLen < 13) {
        return { ok: false, error: 'Cabecera PNG inválida.' };
      }
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
    }

    if (STRIP_CHUNKS.has(chunkType)) {
      if (bufferContainsSuspiciousText(chunkData)) {
        return { ok: false, error: 'El archivo PNG contiene metadatos o texto no permitido.' };
      }
      strippedMetadata = true;
      pos += totalChunkSize;
      continue;
    }

    if (chunkType === 'IDAT') hasIdat = true;
    kept.push(buf.subarray(pos, pos + totalChunkSize));
    pos += totalChunkSize;

    if (chunkType === 'IEND') {
      hasIend = true;
      if (pos < buf.length) strippedMetadata = true; // Drop appended trailing payload
      break;
    }
  }

  if (!hasIdat || !hasIend || !width || !height) {
    return { ok: false, error: 'La imagen PNG está incompleta o dañada.' };
  }
  if (width < MIN_PROOF_DIM || height < MIN_PROOF_DIM || width > MAX_PROOF_DIM || height > MAX_PROOF_DIM) {
    return { ok: false, error: `Dimensiones fuera de rango (${width}×${height} px). Sube una captura legible.` };
  }
  return { ok: true, buffer: Buffer.concat(kept), width, height, strippedMetadata };
}

function sanitizeWebpBuffer(buf) {
  if (buf.length < 20) {
    return { ok: false, error: 'Imagen WebP inválida.' };
  }
  const declaredEnd = Math.min(buf.length, 8 + buf.readUInt32LE(4));
  if (declaredEnd < 20) {
    return { ok: false, error: 'Cabecera WebP corrupta.' };
  }
  const chunks = [];
  let pos = 12;
  let width = 0;
  let height = 0;
  let strippedMetadata = declaredEnd < buf.length;
  const STRIP_WEBP = new Set(['EXIF', 'XMP ', 'ICCP']);

  while (pos + 8 <= declaredEnd) {
    const fourcc = buf.subarray(pos, pos + 4).toString('ascii');
    const size = buf.readUInt32LE(pos + 4);
    const padded = size + (size % 2);
    if (pos + 8 + padded > declaredEnd) {
      return { ok: false, error: 'Bloque WebP incompleto.' };
    }
    const data = buf.subarray(pos + 8, pos + 8 + size);

    if (fourcc === 'VP8X' && size >= 10) {
      width = 1 + (data[4] | (data[5] << 8) | (data[6] << 16));
      height = 1 + (data[7] | (data[8] << 8) | (data[9] << 16));
      const cleanVp8x = Buffer.from(buf.subarray(pos, pos + 8 + padded));
      cleanVp8x[8] = cleanVp8x[8] & ~0x2c; // Clear ICCP (0x20), EXIF (0x08), XMP (0x04) bits
      chunks.push(cleanVp8x);
      pos += 8 + padded;
      continue;
    } else if (fourcc === 'VP8 ' && size >= 10 && !width) {
      if (data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a) {
        width = data.readUInt16LE(6) & 0x3fff;
        height = data.readUInt16LE(8) & 0x3fff;
      }
    } else if (fourcc === 'VP8L' && size >= 5 && data[0] === 0x2f && !width) {
      const b0 = data[1], b1 = data[2], b2 = data[3], b3 = data[4];
      width = 1 + (((b1 & 0x3f) << 8) | b0);
      height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    }

    if (STRIP_WEBP.has(fourcc)) {
      if (bufferContainsSuspiciousText(data)) {
        return { ok: false, error: 'El archivo WebP contiene código o metadatos no permitidos.' };
      }
      strippedMetadata = true;
      pos += 8 + padded;
      continue;
    }

    chunks.push(buf.subarray(pos, pos + 8 + padded));
    pos += 8 + padded;
  }

  if (!width || !height || !chunks.length) {
    return { ok: false, error: 'No se pudo validar la imagen WebP.' };
  }
  if (width < MIN_PROOF_DIM || height < MIN_PROOF_DIM || width > MAX_PROOF_DIM || height > MAX_PROOF_DIM) {
    return { ok: false, error: `Dimensiones fuera de rango (${width}×${height} px). Sube una captura legible.` };
  }

  const body = Buffer.concat(chunks);
  const hdr = Buffer.alloc(12);
  hdr.write('RIFF', 0, 'ascii');
  hdr.writeUInt32LE(4 + body.length, 4);
  hdr.write('WEBP', 8, 'ascii');
  return { ok: true, buffer: Buffer.concat([hdr, body]), width, height, strippedMetadata };
}

function inspectAndSanitizeProofImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_PROOF_BYTES || buffer.length > MAX_PROOF_BYTES) {
    return { ok: false, error: 'La imagen debe pesar entre 512 bytes y 2 MB.' };
  }
  const detected = detectImageMime(buffer);
  if (!detected) {
    return { ok: false, error: 'El archivo no es una imagen válida (solo JPG, PNG o WebP).' };
  }
  if (bufferContainsSuspiciousText(buffer.subarray(0, Math.min(buffer.length, 8192)))) {
    return { ok: false, error: 'Archivo bloqueado por contener código o etiquetas no permitidas.' };
  }

  let result;
  if (detected.mime === 'image/jpeg') result = sanitizeJpegBuffer(buffer);
  else if (detected.mime === 'image/png') result = sanitizePngBuffer(buffer);
  else result = sanitizeWebpBuffer(buffer);

  if (!result.ok) return result;
  return {
    ok: true,
    mime: detected.mime,
    ext: detected.ext,
    buffer: result.buffer,
    width: result.width,
    height: result.height,
    strippedMetadata: result.strippedMetadata
  };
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

function verifyOrderAccess(req, row) {
  const providedToken = req.get('X-Receipt-Token') || String(req.body?.receiptToken || '').trim();
  const rawInitData = req.get('X-Telegram-Init-Data') || '';
  const botToken = (process.env.BOT_TOKEN || '').trim();

  if (rawInitData && botToken) {
    const check = verifyTelegramInitData(rawInitData, botToken);
    if (!check.valid) {
      return { ok: false, status: 401, error: 'Sesión de Telegram inválida o expirada. Reabre la tienda desde Telegram.' };
    }
    if (row.tg_user_id && check.user && check.user.id === row.tg_user_id) {
      return { ok: true };
    }
  }

  if (providedToken && safeEqualString(providedToken, row.receipt_token)) {
    return { ok: true };
  }

  return { ok: false, status: 403, error: 'No autorizado para modificar esta orden.' };
}

function hasUnsafeMarkupOrControl(val) {
  return /[\u0000-\u001F\u007F<>]/.test(val);
}

function validateReferenceByMethod(paymentMethod, ref) {
  if (!ref) return { ok: true, value: '' };
  if (hasUnsafeMarkupOrControl(ref)) {
    return { ok: false, error: 'La referencia contiene caracteres no permitidos.' };
  }
  if (paymentMethod === 'USDT') {
    if (!/^[A-Za-z0-9_-]{6,120}$/.test(ref)) {
      return { ok: false, error: 'ID o hash cripto inválido (usa de 6 a 120 caracteres alfanuméricos sin espacios).' };
    }
  } else {
    if (!/^\d{4,20}$/.test(ref) || /^0+$/.test(ref)) {
      return { ok: false, error: 'Referencia bancaria inválida (usa de 4 a 20 dígitos reales).' };
    }
  }
  return { ok: true, value: ref };
}

function validateOrderFields(productName, requiredFields, rawFields) {
  const clean = {};
  if (rawFields !== undefined && rawFields !== null && (typeof rawFields !== 'object' || Array.isArray(rawFields))) {
    return { ok: false, field: null, error: 'Formato de datos inválido.' };
  }
  const src = rawFields && typeof rawFields === 'object' ? rawFields : {};
  const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

  for (const fieldName of requiredFields || []) {
    if (forbiddenKeys.has(fieldName)) continue;
    if (fieldName === 'es_renovacion') {
      clean[fieldName] = src[fieldName] === true;
      continue;
    }
    const rawVal = src[fieldName];
    if (rawVal === undefined || rawVal === null || typeof rawVal === 'object') {
      return { ok: false, field: fieldName, error: `Completa el campo obligatorio: ${fieldName}.` };
    }
    const val = String(rawVal).trim();
    if (!val) {
      return { ok: false, field: fieldName, error: 'Este campo es obligatorio.' };
    }
    if (val.length > 160 || hasUnsafeMarkupOrControl(val)) {
      return { ok: false, field: fieldName, error: 'Contiene caracteres no permitidos o supera el largo máximo.' };
    }

    if (fieldName === 'numero_telefono') {
      if (!VE_PHONE_REGEX.test(val)) {
        return { ok: false, field: fieldName, error: 'Número VE inválido (11 dígitos: 0412, 0422, 0414, 0424, 0416 o 0426).' };
      }
      const opRule = OPERATOR_PREFIX_RULES[productName];
      if (opRule && !opRule.prefixes.includes(val.slice(0, 4))) {
        return { ok: false, field: fieldName, error: `Ese prefijo no corresponde a ${opRule.label}.` };
      }
    } else if (fieldName === 'numero_contrato') {
      if (!/^\d{5,14}$/.test(val) || /^(\d)\1+$/.test(val)) {
        return { ok: false, field: fieldName, error: 'Número de contrato Inter inválido (5 a 14 dígitos reales).' };
      }
    } else if (fieldName === 'email_o_binance_id') {
      if (val.includes('@')) {
        const isEmail = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{2,63}\.[A-Za-z]{2,15}$/.test(val) && !val.includes('..');
        if (!isEmail) {
          return { ok: false, field: fieldName, error: 'Correo electrónico inválido (ejemplo: usuario@correo.com).' };
        }
      } else {
        const isNumericUid = /^\d{6,14}$/.test(val) && !/^(\d)\1+$/.test(val);
        const isAliasId = /^[A-Za-z0-9][A-Za-z0-9._-]{4,38}[A-Za-z0-9]$/.test(val) && !val.includes('..') && (val.match(/[A-Za-z0-9]/g) || []).length >= 4;
        if (!isNumericUid && !isAliasId) {
          return { ok: false, field: fieldName, error: 'Binance ID o correo inválido (usa un correo válido o tu ID numérico/alfanumérico).' };
        }
      }
    } else if (fieldName === 'id_usuario') {
      const validUid = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,30}[A-Za-z0-9]$/.test(val) && (val.match(/[A-Za-z0-9]/g) || []).length >= 4;
      if (!validUid) {
        return { ok: false, field: fieldName, error: 'ID / UID inválido (4 a 32 caracteres alfanuméricos sin espacios ni símbolos).' };
      }
    } else if (fieldName === 'correo_entrega') {
      const isEmail = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{2,63}\.[A-Za-z]{2,15}$/.test(val) && !val.includes('..');
      if (!isEmail) {
        return { ok: false, field: fieldName, error: 'Correo electrónico de entrega inválido (ejemplo: usuario@correo.com).' };
      }
    } else if (fieldName === 'modelo_dispositivo') {
      const validModel = /^[A-Za-z0-9À-ÖØ-öø-ÿÑñ\s|+./()-]{3,60}$/.test(val) && (val.match(/[A-Za-z0-9]/g) || []).length >= 3;
      if (!validModel) {
        return { ok: false, field: fieldName, error: 'Modelo de dispositivo inválido (indica marca y modelo, ej. iPhone 14 Pro).' };
      }
    } else if (fieldName === 'nombre_cliente') {
      const validName = /^[A-Za-zÀ-ÖØ-öø-ÿÑñ\s'.-]{2,60}$/.test(val) && (val.match(/[A-Za-zÀ-ÖØ-öø-ÿÑñ]/g) || []).length >= 2;
      if (!validName) {
        return { ok: false, field: fieldName, error: 'Nombre inválido (usa solo letras, mínimo 2 caracteres).' };
      }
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
const ADMIN_RATE_MAX = 30;
const MAX_BUCKETS = 5000;
const ipBuckets = new Map();
const orderBuckets = new Map();
const adminBuckets = new Map();

setInterval(() => {
  const now = Date.now();
  for (const map of [ipBuckets, orderBuckets, adminBuckets]) {
    for (const [ip, entry] of map.entries()) {
      if (now > entry.resetAt) map.delete(ip);
    }
  }
}, RATE_WINDOW_MS).unref();

function bumpBucket(map, key, maxReq) {
  const now = Date.now();
  let bucket = map.get(key);
  if (!bucket || now > bucket.resetAt) {
    if (map.size >= MAX_BUCKETS) {
      const firstKey = map.keys().next().value;
      if (firstKey !== undefined) map.delete(firstKey);
    }
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    map.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count <= maxReq;
}

app.use((req, res, next) => {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  if (!bumpBucket(ipBuckets, key, RATE_MAX_REQ)) {
    return res.status(429).json({ ok: false, error: 'Demasiadas solicitudes. Intenta en un minuto.' });
  }
  next();
});

function orderRateLimit(req, res, next) {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  if (!bumpBucket(orderBuckets, key, ORDER_RATE_MAX)) {
    return res.status(429).json({ ok: false, error: 'Límite temporal de órdenes alcanzado.' });
  }
  next();
}

function adminRateLimit(req, res, next) {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  if (!bumpBucket(adminBuckets, key, ADMIN_RATE_MAX)) {
    return res.status(429).json({ ok: false, error: 'Límite temporal de administración alcanzado.' });
  }
  next();
}

// Security headers (no global X-Frame-Options so Telegram WebApp iframes work properly)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  const cspParts = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://telegram.org",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://telegram.org",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'"
  ];
  if (req.path === '/admin' || req.path === '/admin.html' || req.path.startsWith('/api/admin/')) {
    res.setHeader('X-Frame-Options', 'DENY');
    cspParts.push("frame-ancestors 'none'");
  }
  res.setHeader('Content-Security-Policy', cspParts.join('; '));
  next();
});

// Optional CORS for static frontend hosted on GitHub Pages (set CORS_ORIGINS in .env)
const ALLOWED_CORS_ORIGINS = new Set(
  String(process.env.CORS_ORIGINS || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)
);
app.use((req, res, next) => {
  const origin = String(req.get('Origin') || '').replace(/\/+$/, '');
  if (origin && ALLOWED_CORS_ORIGINS.has(origin) && req.path.startsWith('/api/')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Telegram-Init-Data,X-Admin-Key');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
  }
  next();
});

// JuegoDigital webhook (requires raw body for HMAC-SHA256 X-JD-Signature verification)
app.post('/api/juegodigital/webhook', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
  const cfg = getJuegoDigitalConfig();
  if (!cfg.webhookConfigured) {
    return res.status(503).json({ ok: false, error: 'JD_WEBHOOK_SECRET no configurado.' });
  }
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const signature = req.get('X-JD-Signature') || '';
  if (!verifyJuegoDigitalSignature(rawBody, signature)) {
    return res.status(401).json({ ok: false, error: 'Firma inválida.' });
  }
  let payload = null;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ ok: false, error: 'JSON inválido.' });
  }
  const evento = String(payload?.evento || '').trim();
  const datos = payload?.datos && typeof payload.datos === 'object' ? payload.datos : {};
  if (evento === 'pedido.entregado' && datos.pedido) {
    const order = getOrderByProviderOrderCode(datos.pedido);
    if (order && order.status !== 'REJECTED') {
      const deliveredText = extractDeliveredText(datos);
      updateOrderProvider(order.code, {
        providerName: JD_PROVIDER_NAME,
        providerOrderCode: String(datos.pedido),
        providerStatus: String(datos.estado || 'completed'),
        providerDelivered: deliveredText || null,
        providerError: null
      });
      if (deliveredText && order.dispatch_status !== 'DONE') {
        const updated = updateOrderDispatch(order.code, 'DONE', deliveredText);
        await sendCustomerStatusNotification(
          { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
          deliveredText
        );
      }
    }
  } else if (evento === 'saldo.bajo') {
    console.warn('[juegodigital] Aviso de saldo bajo recibido por webhook.');
  } else if (evento === 'entrega.whatsapp.fallo') {
    console.warn('[juegodigital] Fallo en entrega WhatsApp:', datos.pedido || '');
  }
  res.json({ ok: true });
});

// Higher JSON limit strictly for payment screenshot upload route
app.post('/api/orders/:code/proof', express.json({ limit: '3mb' }), orderRateLimit, async (req, res) => {
  let destPath = null;
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const row = getOrderByCode(code);
    if (!row) {
      return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
    }
    const access = verifyOrderAccess(req, row);
    if (!access.ok) {
      return res.status(access.status).json({ ok: false, error: access.error });
    }
    if (row.status === 'COMPLETED' || row.status === 'REJECTED') {
      return res.status(409).json({ ok: false, error: 'No se puede modificar el comprobante de una orden finalizada.' });
    }

    const rawDataUrl = typeof req.body?.imageData === 'string' ? req.body.imageData.trim() : '';
    const match = rawDataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
      return res.status(400).json({ ok: false, error: 'Formato inválido. Sube una imagen JPG, PNG o WebP válida.' });
    }

    const b64Clean = match[2].replace(/\s+/g, '');
    if (b64Clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64Clean)) {
      return res.status(400).json({ ok: false, error: 'Codificación de imagen inválida.' });
    }
    const buf = Buffer.from(b64Clean, 'base64');

    const sanitized = inspectAndSanitizeProofImage(buf);
    if (!sanitized.ok) {
      return res.status(400).json({ ok: false, error: sanitized.error });
    }

    const filename = `${crypto.randomBytes(16).toString('hex')}${sanitized.ext}`;
    destPath = path.resolve(proofsDir, filename);
    if (!destPath.startsWith(path.resolve(proofsDir) + path.sep)) {
      return res.status(400).json({ ok: false, error: 'Ruta inválida.' });
    }

    // Write new proof FIRST, update DB, and only then unlink the old proof
    await fs.promises.writeFile(destPath, sanitized.buffer);
    const updated = updateOrderProof(code, filename, sanitized.mime);
    const oldProofName = row.proof_filename;
    destPath = null; // committed

    if (oldProofName && oldProofName !== filename) {
      const oldPath = path.resolve(proofsDir, path.basename(oldProofName));
      if (oldPath.startsWith(path.resolve(proofsDir) + path.sep)) {
        fs.promises.unlink(oldPath).catch(() => {});
      }
    }

    const publicOrder = serializePublicOrder(updated);
    const notifyRes = await sendProofTelegramNotification(publicOrder, sanitized.buffer, sanitized.mime);
    if (notifyRes.sent) markOrderBotNotified(code);

    res.json({
      ok: true,
      order: publicOrder,
      botNotified: notifyRes.sent,
      sanitizedInfo: {
        width: sanitized.width,
        height: sanitized.height,
        metadataFiltered: sanitized.strippedMetadata
      }
    });
  } catch (err) {
    if (destPath) {
      fs.promises.unlink(destPath).catch(() => {});
    }
    console.error('Proof upload error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'No se pudo guardar el comprobante.' });
  }
});

app.use('/api/admin', adminRateLimit);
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
    const productName = typeof body.product === 'string' ? body.product.trim() : '';
    const variantLabel = typeof body.variant === 'string' ? body.variant.trim() : '';
    const product = (cat.categories || []).find(p => p.product === productName);
    if (!product) {
      return res.status(400).json({ ok: false, error: 'Producto no encontrado en el catálogo.' });
    }
    const pausedMap = getPausedProductsMap();
    if (pausedMap[product.product]) {
      return res.status(400).json({ ok: false, error: 'Este servicio está temporalmente agotado o pausado.' });
    }
    const variant = (product.variants || []).find(v => v.label === variantLabel);
    if (!variant) {
      return res.status(400).json({ ok: false, error: 'Opción no válida para este producto.' });
    }

    const fieldCheck = validateOrderFields(product.product, product.fields_required, body.fields);
    if (!fieldCheck.ok) {
      return res.status(400).json({ ok: false, field: fieldCheck.field, error: fieldCheck.error });
    }

    const rawReference = typeof body.reference === 'string' ? body.reference.trim() : '';
    if (body.reference !== undefined && body.reference !== null && typeof body.reference !== 'string') {
      return res.status(400).json({ ok: false, field: 'referencia', error: 'Formato de referencia inválido.' });
    }
    const refCheck = validateReferenceByMethod(paymentMethod, rawReference);
    if (!refCheck.ok) {
      return res.status(400).json({ ok: false, field: 'referencia', error: refCheck.error });
    }
    const reference = refCheck.value;
    if (reference) {
      const dup = findOrderByActiveReference(reference);
      if (dup) {
        return res.status(409).json({
          ok: false,
          field: 'referencia',
          error: `Esa referencia de pago ya fue registrada en otra orden (${dup.code}). Verifica el número e intenta de nuevo.`
        });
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

    // Prevent duplicate Telegram cards if the same user submits an identical PENDING order without reference
    if (tgUser && tgUser.id) {
      const existingPending = findRecentDuplicatePendingOrder({
        tgUserId: tgUser.id,
        product: product.product,
        variant: variant.label,
        fields: fieldCheck.fields,
        maxAgeMinutes: 10
      });
      if (existingPending) {
        if (reference) {
          const updated = updateOrderReference(existingPending.code, reference);
          const publicOrder = serializePublicOrder(updated);
          const payload = { ...publicOrder, tg_user_id: updated.tg_user_id, tg_username: updated.tg_username };
          let sent = Boolean(updated.bot_notified);
          const editRes = updated.admin_msg_id
            ? await editOrderTelegramNotification(payload, updated.admin_msg_id, { isReferenceUpdate: true })
            : { edited: false };
          if (!editRes.edited) {
            const sendRes = await sendOrderTelegramNotification(payload, {
              isReferenceUpdate: true,
              replyToMsgId: updated.admin_msg_id || null
            });
            sent = sendRes.sent || sent;
            if (sendRes.sent) {
              markOrderBotNotified(updated.code);
              if (sendRes.messageId && !updated.admin_msg_id) setOrderAdminMsgId(updated.code, sendRes.messageId);
            }
          }
          return res.status(200).json({
            ok: true,
            order: publicOrder,
            receiptToken: updated.receipt_token,
            botNotified: sent,
            telegramVerified: true,
            deduplicated: true
          });
        }
        return res.status(200).json({
          ok: true,
          order: serializePublicOrder(existingPending),
          receiptToken: existingPending.receipt_token,
          botNotified: Boolean(existingPending.bot_notified),
          telegramVerified: true,
          deduplicated: true
        });
      }
    }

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
      if (notifyRes.messageId) setOrderAdminMsgId(code, notifyRes.messageId);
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
    const code = String(item?.code || '').trim().toUpperCase();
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

  const access = verifyOrderAccess(req, row);
  if (!access.ok) {
    return res.status(access.status).json({ ok: false, error: access.error });
  }
  if (row.status === 'COMPLETED' || row.status === 'REJECTED') {
    return res.status(409).json({ ok: false, error: 'No se puede modificar la referencia de una orden finalizada.' });
  }

  if (req.body?.reference !== undefined && req.body?.reference !== null && typeof req.body.reference !== 'string') {
    return res.status(400).json({ ok: false, error: 'Formato de referencia inválido.' });
  }
  const ref = typeof req.body?.reference === 'string' ? req.body.reference.trim() : '';
  if (!ref) {
    return res.status(400).json({ ok: false, error: 'Ingresa el número de referencia o hash antes de guardar.' });
  }
  const refCheck = validateReferenceByMethod(row.payment_method, ref);
  if (!refCheck.ok) {
    return res.status(400).json({ ok: false, error: refCheck.error });
  }
  const dup = findOrderByActiveReference(refCheck.value, code);
  if (dup) {
    return res.status(409).json({
      ok: false,
      error: `Esa referencia ya está registrada en otra orden (${dup.code}).`
    });
  }

  const sameReferenceAlreadyNotified =
    Boolean(row.bot_notified) &&
    String(row.reference || '').trim().toUpperCase() === refCheck.value.toUpperCase();

  const updated = updateOrderReference(code, refCheck.value);
  const publicOrder = serializePublicOrder(updated);
  let notifyRes = { sent: Boolean(row.bot_notified), messageId: row.admin_msg_id || null };
  if (!sameReferenceAlreadyNotified) {
    const payload = { ...publicOrder, tg_user_id: updated.tg_user_id, tg_username: updated.tg_username };
    const editRes = row.admin_msg_id
      ? await editOrderTelegramNotification(payload, row.admin_msg_id, { isReferenceUpdate: true })
      : { edited: false };
    if (editRes.edited) {
      notifyRes = { sent: true, messageId: editRes.messageId };
      markOrderBotNotified(code);
    } else {
      notifyRes = await sendOrderTelegramNotification(payload, {
        isReferenceUpdate: true,
        replyToMsgId: row.admin_msg_id || null
      });
      if (notifyRes.sent) {
        markOrderBotNotified(code);
        if (notifyRes.messageId && !row.admin_msg_id) setOrderAdminMsgId(code, notifyRes.messageId);
      }
    }
  }

  res.json({ ok: true, order: publicOrder, botNotified: notifyRes.sent });
});

// Optional Telegram webhook for one-tap admin dispatch callbacks
app.post('/api/telegram/webhook', async (req, res) => {
  const expectedSecret = (process.env.BOT_WEBHOOK_SECRET || '').trim();
  const adminChatId = (process.env.ADMIN_CHAT_ID || '').trim();
  if (!expectedSecret || expectedSecret.length < 16 || !adminChatId) {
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
    if (existing.dispatch_status === 'DONE' || existing.status === 'COMPLETED') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya fue despachada.`);
      return res.json({ ok: true });
    }
    if (existing.status === 'REJECTED') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya fue rechazada.`);
      return res.json({ ok: true });
    }
    const updated = updateOrderDispatch(code, 'PROCESSING', existing.dispatch_note);
    await sendCustomerStatusNotification({ ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id }, updated.admin_note || '');
    await answerTelegramCallbackQuery(cb.id, `${code} marcada en proceso.`);
  } else if (action === 'DONE') {
    if (existing.dispatch_status === 'DONE' || existing.status === 'COMPLETED') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya estaba completada.`);
      return res.json({ ok: true });
    }
    if (existing.status === 'REJECTED') {
      await answerTelegramCallbackQuery(cb.id, `${code} está rechazada y no puede completarse.`);
      return res.json({ ok: true });
    }
    const updated = updateOrderDispatch(code, 'DONE', existing.dispatch_note || existing.admin_note);
    const notice = await sendCustomerStatusNotification({ ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id }, updated.dispatch_note || updated.admin_note || '');
    await answerTelegramCallbackQuery(cb.id, notice.sent ? `${code} completada y cliente avisado.` : `${code} marcada como completada.`);
  } else if (action === 'REJECT') {
    if (existing.dispatch_status === 'DONE' || existing.status === 'COMPLETED') {
      await answerTelegramCallbackQuery(cb.id, `${code} ya fue completada y no puede rechazarse.`);
      return res.json({ ok: true });
    }
    const updated = updateOrderStatus(code, 'REJECTED', existing.admin_note);
    const notice = await sendCustomerStatusNotification({ ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id }, updated.admin_note || '');
    await answerTelegramCallbackQuery(cb.id, notice.sent ? `${code} rechazada y cliente avisado.` : `${code} rechazada.`);
  } else {
    await answerTelegramCallbackQuery(cb.id, 'Acción inválida.');
  }

  res.json({ ok: true });
});

function getVetTodayStartIso() {
  // Venezuela Standard Time is fixed UTC-4 (no DST)
  const nowUtc = Date.now();
  const vetMs = nowUtc - 4 * 60 * 60 * 1000;
  const vetDate = new Date(vetMs).toISOString().slice(0, 10);
  return new Date(`${vetDate}T04:00:00.000Z`).toISOString();
}

// Admin API (all routes require ADMIN_API_KEY env var)
app.get('/api/admin/summary', requireAdmin, (_req, res) => {
  const metrics = getAdminSummaryMetrics(getVetTodayStartIso());
  const openVerifying = listAdminOrders('VERIFYING');
  const processingCount = openVerifying.filter(r => r.dispatch_status === 'PROCESSING').length;
  const cat = loadCatalog();
  res.json({
    ok: true,
    counts: {
      total: metrics.counts.total,
      PENDING: metrics.counts.pending,
      VERIFYING: metrics.counts.verifying,
      COMPLETED: metrics.counts.completed,
      REJECTED: metrics.counts.rejected
    },
    processingCount,
    today: metrics.today,
    completedUsdTotal: metrics.completedUsdTotal,
    botConfigured: isBotNotificationConfigured(),
    webhookConfigured: Boolean((process.env.BOT_WEBHOOK_SECRET || '').trim().length >= 16),
    provider: getPublicProviderInfo(),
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
  const mime = row.proof_mime || 'image/jpeg';
  const ext = mime === 'image/png' ? '.png' : (mime === 'image/webp' ? '.webp' : '.jpg');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename="${code}${ext}"`);
  res.sendFile(fullPath);
});

app.patch('/api/admin/orders/:code/status', requireAdmin, async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const status = String(req.body?.status || '').trim().toUpperCase();
  const force = req.body?.force === true;
  const adminNote = req.body?.admin_note !== undefined ? String(req.body.admin_note || '').trim().slice(0, 300) : null;
  if (!ALLOWED_STATUSES.has(status)) {
    return res.status(400).json({ ok: false, error: 'Estado inválido.' });
  }
  const existing = getOrderByCode(code);
  if (!existing) {
    return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
  }
  if ((existing.status === 'COMPLETED' || existing.status === 'REJECTED') && status !== existing.status && !force) {
    return res.status(409).json({
      ok: false,
      error: `La orden ya está en estado ${existing.status}. Usa force: true si realmente deseas cambiarla.`
    });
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
  if (existing.status === 'REJECTED') {
    return res.status(409).json({ ok: false, error: 'No se puede despachar una orden rechazada.' });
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

// JuegoDigital Wholesale Provider Admin API
app.get('/api/admin/provider/status', requireAdmin, async (_req, res) => {
  const info = getPublicProviderInfo();
  if (!info.configured) {
    return res.json({ ok: true, provider: info, profile: null, error: 'JD_API_KEY no configurada.' });
  }
  const profileRes = await jdGetProfile();
  res.json({
    ok: true,
    provider: info,
    profile: profileRes.ok ? profileRes.data : null,
    error: profileRes.ok ? null : profileRes.error
  });
});

app.get('/api/admin/provider/streaming-catalog', requireAdmin, async (_req, res) => {
  const result = await jdGetStreamingCatalog();
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, mode: result.mode, catalog: result.data });
});

app.get('/api/admin/provider/accounts', requireAdmin, async (_req, res) => {
  const result = await jdGetStreamingAccounts();
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, mode: result.mode, accounts: result.data?.cuentas || [] });
});

app.get('/api/admin/provider/accounts/:id/code', requireAdmin, async (req, res) => {
  const result = await jdGetStreamingAccountCode(req.params.id);
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, mode: result.mode, codeInfo: result.data });
});

app.post('/api/admin/orders/:code/provider-send', requireAdmin, async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const existing = getOrderByCode(code);
  if (!existing) {
    return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
  }
  if (existing.status === 'REJECTED') {
    return res.status(409).json({ ok: false, error: 'No se puede enviar al proveedor una orden rechazada.' });
  }
  if (existing.provider_order_code && req.body?.force !== true) {
    return res.status(409).json({
      ok: false,
      error: `Esta orden ya fue enviada a JuegoDigital (${existing.provider_order_code}).`
    });
  }

  const productoId = Number(req.body?.producto_id);
  if (!Number.isInteger(productoId) || productoId <= 0) {
    return res.status(400).json({ ok: false, error: 'Indica un producto_id válido de JuegoDigital.' });
  }
  const cantidad = Math.min(20, Math.max(1, Number(req.body?.cantidad) || 1));
  const datos = req.body?.datos && typeof req.body.datos === 'object' ? req.body.datos : null;
  const clienteWhatsapp = String(req.body?.cliente_whatsapp || '').trim();

  const sendRes = await jdCreateOrder({
    productoId,
    cantidad,
    datos,
    clienteWhatsapp,
    idempotencyKey: `TERAVEN-${code}`
  });

  if (!sendRes.ok) {
    updateOrderProvider(code, {
      providerName: JD_PROVIDER_NAME,
      providerProductId: productoId,
      providerStatus: 'error',
      providerError: sendRes.error
    });
    return res.status(sendRes.status || 502).json({ ok: false, error: sendRes.error });
  }

  const providerOrderCode = String(sendRes.data?.pedido || '');
  const providerStatus = String(sendRes.data?.estado || 'en_proceso');
  const updated = updateOrderProvider(code, {
    providerName: JD_PROVIDER_NAME,
    providerOrderCode,
    providerStatus,
    providerProductId: productoId,
    providerError: null
  });
  const dispatched = updateOrderDispatch(code, 'PROCESSING', existing.dispatch_note);
  res.json({
    ok: true,
    mode: sendRes.mode,
    providerOrder: sendRes.data,
    order: { ...serializePublicOrder(dispatched || updated), tg_user_id: existing.tg_user_id, tg_username: existing.tg_username }
  });
});

app.post('/api/admin/orders/:code/provider-sync', requireAdmin, async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const existing = getOrderByCode(code);
  if (!existing) {
    return res.status(404).json({ ok: false, error: 'Orden no encontrada.' });
  }
  if (!existing.provider_order_code) {
    return res.status(400).json({ ok: false, error: 'Esta orden no tiene pedido asociado en JuegoDigital.' });
  }
  const syncRes = await jdGetOrder(existing.provider_order_code);
  if (!syncRes.ok) {
    updateOrderProvider(code, { providerError: syncRes.error });
    return res.status(syncRes.status || 502).json({ ok: false, error: syncRes.error });
  }
  const deliveredText = extractDeliveredText(syncRes.data);
  const providerStatus = String(syncRes.data?.estado || existing.provider_status || 'en_proceso');
  let updated = updateOrderProvider(code, {
    providerName: JD_PROVIDER_NAME,
    providerStatus,
    providerDelivered: deliveredText || null,
    providerError: null
  });
  let customerNotified = false;
  if (deliveredText && updated.status !== 'REJECTED' && updated.dispatch_status !== 'DONE') {
    updated = updateOrderDispatch(code, 'DONE', deliveredText);
    const notice = await sendCustomerStatusNotification(
      { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id },
      deliveredText
    );
    customerNotified = notice.sent;
  }
  res.json({
    ok: true,
    mode: syncRes.mode,
    providerOrder: syncRes.data,
    deliveredText,
    customerNotified,
    order: { ...serializePublicOrder(updated), tg_user_id: updated.tg_user_id, tg_username: updated.tg_username }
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
    if (typeof req.body.paused !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'El campo paused debe ser booleano.' });
    }
    updates.paused = setProductPaused(productName, req.body.paused);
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

// Runtime frontend API config (empty = same origin when served by Node.js)
app.get('/teraven-config.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/javascript').send('window.TERAVEN_API_BASE = "";\n');
});

// Raw wholesale catalog JSON is NOT exposed publicly (use sanitized GET /api/catalog)
app.get('/catalogo_teraven-v4.json', (_req, res) => {
  res.status(404).json({ ok: false, error: 'Usa /api/catalog para consultar el catálogo público.' });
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

// Express 5 global error handler (never leaks HTML stack traces)
app.use((err, req, res, _next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ ok: false, error: 'JSON inválido en la solicitud.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'El archivo o solicitud excede el tamaño máximo permitido.' });
  }
  console.error('[server] Error no controlado:', err?.message || err);
  if (req.path.startsWith('/api/')) {
    return res.status(500).json({ ok: false, error: 'Error interno del servidor.' });
  }
  res.status(500).type('text/plain').send('Error interno del servidor.');
});

app.listen(PORT, HOST, () => {
  const mins = startFxScheduler(() => loadCatalog());
  const jd = getPublicProviderInfo();
  console.log(`TeraVen server listening at http://${HOST}:${PORT} (FX every ${mins} min, JuegoDigital: ${jd.mode}${jd.hasCustomKey ? '/custom' : '/sandbox'})`);
});
