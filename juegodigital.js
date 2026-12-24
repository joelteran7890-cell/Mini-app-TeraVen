import crypto from 'node:crypto';

const DEFAULT_BASE_URL = 'https://juegodigital.store/jd-api/v1';
const PUBLIC_TEST_KEY = 'jd_test_publica_2026';
const DEFAULT_TIMEOUT_MS = 12000;

export const JD_PROVIDER_NAME = 'juegodigital';
export const JD_WHOLESALE_URL = 'https://juegodigital.store/mayoristas/venezuela';
export const JD_API_DOCS_URL = 'https://juegodigital.store/api-mayoristas';

export function getJuegoDigitalConfig() {
  const rawMode = String(process.env.JD_API_MODE || 'test').trim().toLowerCase();
  const mode = rawMode === 'production' || rawMode === 'prod' ? 'production' : 'test';
  const rootUrl = String(process.env.JD_API_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const baseUrl = mode === 'test' && !rootUrl.endsWith('/test') ? `${rootUrl}/test` : rootUrl;
  const rawKey = String(process.env.JD_API_KEY || '').trim();
  const apiKey = rawKey || (mode === 'test' ? PUBLIC_TEST_KEY : '');
  const webhookSecret = String(process.env.JD_WEBHOOK_SECRET || '').trim();
  const autoSendOnVerify = String(process.env.JD_AUTO_SEND_ON_VERIFY || 'false').trim().toLowerCase() === 'true';

  return {
    provider: JD_PROVIDER_NAME,
    mode,
    baseUrl,
    apiKey,
    hasCustomKey: Boolean(rawKey),
    configured: Boolean(apiKey),
    webhookConfigured: webhookSecret.length >= 16,
    webhookSecret,
    autoSendOnVerify,
    wholesaleUrl: JD_WHOLESALE_URL,
    docsUrl: JD_API_DOCS_URL
  };
}

export function getPublicProviderInfo() {
  const cfg = getJuegoDigitalConfig();
  return {
    provider: cfg.provider,
    mode: cfg.mode,
    configured: cfg.configured,
    hasCustomKey: cfg.hasCustomKey,
    webhookConfigured: cfg.webhookConfigured,
    autoSendOnVerify: cfg.autoSendOnVerify,
    wholesaleUrl: cfg.wholesaleUrl,
    docsUrl: cfg.docsUrl,
    baseUrl: cfg.baseUrl
  };
}

async function jdRequest(endpoint, { method = 'GET', body = null, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const cfg = getJuegoDigitalConfig();
  if (!cfg.configured) {
    return {
      ok: false,
      status: 503,
      error: 'JD_API_KEY no configurada para modo producción.'
    };
  }

  const url = `${cfg.baseUrl}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
  const reqHeaders = {
    'Accept': 'application/json',
    'X-JD-Key': cfg.apiKey,
    'User-Agent': 'TeraVenMiniApp/1.0',
    ...headers
  };

  let payload;
  if (body !== null && body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  try {
    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const msg = (data && typeof data.error === 'string' && data.error)
        ? data.error
        : `JuegoDigital API respondió HTTP ${res.status}`;
      return { ok: false, status: res.status, error: msg, data };
    }

    return { ok: true, status: res.status, data, mode: cfg.mode };
  } catch (err) {
    const msg = err?.name === 'TimeoutError'
      ? 'Tiempo de espera agotado con JuegoDigital API.'
      : (err?.message || 'Error de conexión con JuegoDigital API.');
    return { ok: false, status: 502, error: msg };
  }
}

export async function jdGetProfile() {
  return jdRequest('/perfil');
}

export async function jdGetStreamingCatalog() {
  return jdRequest('/streaming/catalogo');
}

export async function jdGetStreamingAccounts() {
  return jdRequest('/streaming/cuentas');
}

export async function jdGetStreamingAccountCode(cuentaId) {
  const id = Number(cuentaId);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, status: 400, error: 'cuenta_id inválido.' };
  }
  return jdRequest(`/streaming/cuentas/${encodeURIComponent(String(id))}/codigo`);
}

export async function jdRenewStreamingAccount(cuentaId, meses) {
  const id = Number(cuentaId);
  const months = Number(meses);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(months) || months <= 0) {
    return { ok: false, status: 400, error: 'Parámetros de renovación inválidos.' };
  }
  return jdRequest('/streaming/renovar', {
    method: 'POST',
    body: { cuenta_id: id, meses: months }
  });
}

export async function jdSearchCatalog({ tipo = '', q = '', pagina = 1, por_pagina = 50 } = {}) {
  const params = new URLSearchParams();
  if (tipo) params.set('tipo', String(tipo));
  if (q) params.set('q', String(q));
  params.set('pagina', String(Math.max(1, Number(pagina) || 1)));
  params.set('por_pagina', String(Math.min(100, Math.max(10, Number(por_pagina) || 50))));
  return jdRequest(`/catalogo?${params.toString()}`);
}

export async function jdSearchProducts({ q = '', page = 1 } = {}) {
  const params = new URLSearchParams();
  if (q) params.set('q', String(q));
  params.set('page', String(Math.max(1, Number(page) || 1)));
  return jdRequest(`/productos?${params.toString()}`);
}

export async function jdCreateOrder({
  productoId,
  cantidad = 1,
  datos = null,
  clienteWhatsapp = '',
  idempotencyKey = ''
} = {}) {
  const pid = Number(productoId);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, status: 400, error: 'producto_id de JuegoDigital inválido.' };
  }
  const qty = Math.min(20, Math.max(1, Number(cantidad) || 1));
  const body = { producto_id: pid, cantidad: qty };
  if (datos && typeof datos === 'object' && Object.keys(datos).length > 0) {
    body.datos = datos;
  }
  const waDigits = String(clienteWhatsapp || '').replace(/\D+/g, '');
  if (waDigits.length >= 7) {
    body.cliente_whatsapp = waDigits;
  }
  const headers = {};
  const cleanKey = String(idempotencyKey || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '');
  if (cleanKey.length >= 8 && cleanKey.length <= 80) {
    headers['Idempotency-Key'] = cleanKey;
  }
  return jdRequest('/pedidos', { method: 'POST', body, headers });
}

export async function jdCreateCatalogOfferOrder({
  ofertaId,
  cantidad = 1,
  datos = null,
  clienteWhatsapp = '',
  idempotencyKey = ''
} = {}) {
  const oid = Number(ofertaId);
  if (!Number.isInteger(oid) || oid <= 0) {
    return { ok: false, status: 400, error: 'oferta_id de JuegoDigital inválido.' };
  }
  const qty = Math.min(20, Math.max(1, Number(cantidad) || 1));
  const body = { cantidad: qty };
  if (datos && typeof datos === 'object' && Object.keys(datos).length > 0) {
    body.datos = datos;
  }
  const waDigits = String(clienteWhatsapp || '').replace(/\D+/g, '');
  if (waDigits.length >= 7) {
    body.cliente_whatsapp = waDigits;
  }
  const headers = {};
  const cleanKey = String(idempotencyKey || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '');
  if (cleanKey.length >= 8 && cleanKey.length <= 80) {
    headers['Idempotency-Key'] = cleanKey;
  }
  return jdRequest(`/catalogo/${encodeURIComponent(String(oid))}/pedido`, {
    method: 'POST',
    body,
    headers
  });
}

export async function jdGetOrder(providerOrderCode) {
  const cleanCode = String(providerOrderCode || '').trim().replace(/^#/, '');
  if (!cleanCode) {
    return { ok: false, status: 400, error: 'Código de pedido de proveedor vacío.' };
  }
  return jdRequest(`/pedidos/${encodeURIComponent(cleanCode)}`);
}

export function verifyJuegoDigitalSignature(rawBody, signatureHeader) {
  const cfg = getJuegoDigitalConfig();
  if (!cfg.webhookSecret || cfg.webhookSecret.length < 16) return false;
  const sig = String(signatureHeader || '').trim();
  if (!sig) return false;
  const expected = crypto
    .createHmac('sha256', cfg.webhookSecret)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractDeliveredText(orderPayload) {
  if (!orderPayload || typeof orderPayload !== 'object') return '';
  const items = Array.isArray(orderPayload.items) ? orderPayload.items : [];
  const parts = [];
  for (const item of items) {
    if (!item || !item.entregado) continue;
    const label = item.producto ? `${item.producto}: ` : '';
    parts.push(`${label}${String(item.entregado).trim()}`);
  }
  return parts.join('\n').slice(0, 1200);
}
