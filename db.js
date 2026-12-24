import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const defaultDbPath = path.join(__dirname, 'data', 'teraven.sqlite');
const dbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : defaultDbPath;

export const proofsDir = path.join(path.dirname(dbPath), 'proofs');

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
fs.mkdirSync(proofsDir, { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    receipt_token TEXT NOT NULL,
    tg_user_id TEXT,
    tg_username TEXT,
    product TEXT NOT NULL,
    category TEXT NOT NULL,
    variant TEXT NOT NULL,
    payment_method TEXT NOT NULL,
    crypto_network TEXT,
    reference TEXT,
    proof_filename TEXT,
    proof_mime TEXT,
    admin_note TEXT,
    total_bs REAL NOT NULL,
    total_usd REAL NOT NULL,
    total_display TEXT NOT NULL,
    copy_amount TEXT NOT NULL,
    rate_bs_per_usd REAL NOT NULL,
    fields_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    terms_accepted_at TEXT NOT NULL,
    bot_notified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_orders_tg_user_id ON orders(tg_user_id);
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rate_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mode TEXT NOT NULL,
    source TEXT NOT NULL,
    raw_rate REAL NOT NULL,
    buffer_pct REAL NOT NULL,
    effective_rate REAL NOT NULL,
    bcv_rate REAL,
    paralelo_rate REAL,
    source_updated_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS seen_bank_alerts (
    hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS catalog_overrides (
    product TEXT PRIMARY KEY,
    paused INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
`);

// Safe forward migration for existing SQLite databases created before proof/note columns
function ensureOrderColumn(columnName, sqlType) {
  const cols = db.prepare('PRAGMA table_info(orders)').all();
  if (!cols.some(c => c.name === columnName)) {
    db.exec(`ALTER TABLE orders ADD COLUMN ${columnName} ${sqlType}`);
  }
}
ensureOrderColumn('proof_filename', 'TEXT');
ensureOrderColumn('proof_mime', 'TEXT');
ensureOrderColumn('admin_note', 'TEXT');
ensureOrderColumn('dispatch_status', "TEXT DEFAULT 'READY'");
ensureOrderColumn('dispatched_at', 'TEXT');
ensureOrderColumn('dispatch_note', 'TEXT');
ensureOrderColumn('admin_msg_id', 'INTEGER');
ensureOrderColumn('provider_name', 'TEXT');
ensureOrderColumn('provider_order_code', 'TEXT');
ensureOrderColumn('provider_status', 'TEXT');
ensureOrderColumn('provider_product_id', 'INTEGER');
ensureOrderColumn('provider_delivered', 'TEXT');
ensureOrderColumn('provider_error', 'TEXT');

db.exec('CREATE INDEX IF NOT EXISTS idx_orders_reference ON orders(reference);');
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_provider_code ON orders(provider_order_code);');

function ensureCatalogColumn(columnName, sqlType) {
  const cols = db.prepare('PRAGMA table_info(catalog_overrides)').all();
  if (!cols.some(c => c.name === columnName)) {
    db.exec(`ALTER TABLE catalog_overrides ADD COLUMN ${columnName} ${sqlType}`);
  }
}
ensureCatalogColumn('margin_pct', 'REAL');

const stmtInsertOrder = db.prepare(`
  INSERT INTO orders (
    code, receipt_token, tg_user_id, tg_username,
    product, category, variant, payment_method, crypto_network,
    reference, total_bs, total_usd, total_display, copy_amount,
    rate_bs_per_usd, fields_json, status, terms_accepted_at,
    bot_notified, created_at, updated_at
  ) VALUES (
    ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?
  )
`);

const stmtGetOrderByCode = db.prepare(`SELECT * FROM orders WHERE code = ? LIMIT 1`);
const stmtGetOrderByProviderCode = db.prepare(`
  SELECT * FROM orders
  WHERE provider_order_code = ? OR provider_order_code = ?
  LIMIT 1
`);
const stmtFindActiveByReference = db.prepare(`
  SELECT code, status FROM orders
  WHERE UPPER(TRIM(COALESCE(reference, ''))) = UPPER(TRIM(?))
    AND status != 'REJECTED'
    AND code != COALESCE(?, '')
  LIMIT 1
`);
const stmtGetOrdersByUser = db.prepare(`
  SELECT code, product, category, variant, payment_method, crypto_network,
         reference, proof_filename, proof_mime, admin_note,
         dispatch_status, dispatched_at, dispatch_note,
         provider_name, provider_order_code, provider_status, provider_delivered,
         total_bs, total_usd, total_display, copy_amount,
         rate_bs_per_usd, fields_json, status, bot_notified, created_at, updated_at
  FROM orders
  WHERE tg_user_id = ?
  ORDER BY id DESC
  LIMIT 30
`);
const stmtUpdateReference = db.prepare(`
  UPDATE orders
  SET reference = ?, status = CASE WHEN status = 'PENDING' THEN 'VERIFYING' ELSE status END, updated_at = ?
  WHERE code = ? AND status NOT IN ('COMPLETED', 'REJECTED')
`);
const stmtUpdateProof = db.prepare(`
  UPDATE orders
  SET proof_filename = ?, proof_mime = ?, status = CASE WHEN status = 'PENDING' THEN 'VERIFYING' ELSE status END, updated_at = ?
  WHERE code = ? AND status NOT IN ('COMPLETED', 'REJECTED')
`);
const stmtMarkNotified = db.prepare(`
  UPDATE orders SET bot_notified = 1, updated_at = ? WHERE code = ?
`);
const stmtSetAdminMsgId = db.prepare(`
  UPDATE orders SET admin_msg_id = ?, updated_at = ? WHERE code = ?
`);
const stmtUpdateStatus = db.prepare(`
  UPDATE orders
  SET status = ?,
      admin_note = ?,
      dispatch_status = CASE WHEN ? = 'COMPLETED' THEN 'DONE' ELSE dispatch_status END,
      dispatched_at = CASE WHEN ? = 'COMPLETED' AND dispatched_at IS NULL THEN ? ELSE dispatched_at END,
      updated_at = ?
  WHERE code = ?
`);
const stmtUpdateDispatch = db.prepare(`
  UPDATE orders
  SET dispatch_status = ?,
      dispatch_note = COALESCE(?, dispatch_note),
      dispatched_at = CASE WHEN ? = 'DONE' THEN ? ELSE dispatched_at END,
      status = CASE
        WHEN ? = 'DONE' AND status != 'REJECTED' THEN 'COMPLETED'
        WHEN ? = 'PROCESSING' AND status = 'PENDING' THEN 'VERIFYING'
        ELSE status
      END,
      admin_note = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE admin_note END,
      updated_at = ?
  WHERE code = ? AND status != 'REJECTED'
`);
const stmtUpdateProvider = db.prepare(`
  UPDATE orders
  SET provider_name = COALESCE(?, provider_name),
      provider_order_code = COALESCE(?, provider_order_code),
      provider_status = COALESCE(?, provider_status),
      provider_product_id = COALESCE(?, provider_product_id),
      provider_delivered = COALESCE(?, provider_delivered),
      provider_error = ?,
      updated_at = ?
  WHERE code = ?
`);
const stmtAdminOrdersAll = db.prepare(`
  SELECT code, tg_user_id, tg_username, product, category, variant,
         payment_method, crypto_network, reference, proof_filename, proof_mime, admin_note,
         dispatch_status, dispatched_at, dispatch_note,
         provider_name, provider_order_code, provider_status, provider_product_id, provider_delivered, provider_error,
         total_bs, total_usd, total_display, copy_amount, rate_bs_per_usd, fields_json,
         status, bot_notified, created_at, updated_at
  FROM orders
  ORDER BY id DESC
  LIMIT 150
`);
const stmtAdminOrdersByStatus = db.prepare(`
  SELECT code, tg_user_id, tg_username, product, category, variant,
         payment_method, crypto_network, reference, proof_filename, proof_mime, admin_note,
         dispatch_status, dispatched_at, dispatch_note,
         provider_name, provider_order_code, provider_status, provider_product_id, provider_delivered, provider_error,
         total_bs, total_usd, total_display, copy_amount, rate_bs_per_usd, fields_json,
         status, bot_notified, created_at, updated_at
  FROM orders
  WHERE status = ?
  ORDER BY id DESC
  LIMIT 150
`);
const stmtSummaryCounts = db.prepare(`
  SELECT
    COUNT(*) AS total,
    SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
    SUM(CASE WHEN status = 'VERIFYING' THEN 1 ELSE 0 END) AS verifying,
    SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
    SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected,
    SUM(CASE WHEN status = 'COMPLETED' THEN total_usd ELSE 0 END) AS completed_usd_total
  FROM orders
`);
const stmtSummaryToday = db.prepare(`
  SELECT
    COUNT(*) AS today_orders,
    SUM(CASE WHEN status = 'COMPLETED' THEN total_usd ELSE 0 END) AS today_completed_usd,
    SUM(CASE WHEN status = 'COMPLETED' THEN total_bs ELSE 0 END) AS today_completed_bs
  FROM orders
  WHERE created_at >= ?
`);
const stmtGetSetting = db.prepare(`SELECT value, updated_at FROM settings WHERE key = ? LIMIT 1`);
const stmtSetSetting = db.prepare(`
  INSERT INTO settings (key, value, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);
const stmtInsertRateHistory = db.prepare(`
  INSERT INTO rate_history (
    mode, source, raw_rate, buffer_pct, effective_rate,
    bcv_rate, paralelo_rate, source_updated_at, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtGetRateHistory = db.prepare(`
  SELECT id, mode, source, raw_rate, buffer_pct, effective_rate,
         bcv_rate, paralelo_rate, source_updated_at, created_at
  FROM rate_history
  ORDER BY id DESC
  LIMIT ?
`);
const stmtPruneRateHistory = db.prepare(`
  DELETE FROM rate_history
  WHERE id NOT IN (SELECT id FROM rate_history ORDER BY id DESC LIMIT 60)
`);

export function createOrderRecord(order) {
  stmtInsertOrder.run(
    order.code,
    order.receipt_token,
    order.tg_user_id || null,
    order.tg_username || null,
    order.product,
    order.category,
    order.variant,
    order.payment_method,
    order.crypto_network || null,
    order.reference || null,
    order.total_bs,
    order.total_usd,
    order.total_display,
    order.copy_amount,
    order.rate_bs_per_usd,
    JSON.stringify(order.fields || {}),
    order.status || 'PENDING',
    order.terms_accepted_at,
    order.bot_notified ? 1 : 0,
    order.created_at,
    order.updated_at
  );
  return getOrderByCode(order.code);
}

export function getOrderByCode(code) {
  return stmtGetOrderByCode.get(code) || null;
}

export function getOrderByProviderOrderCode(providerOrderCode) {
  const clean = String(providerOrderCode || '').trim();
  if (!clean) return null;
  const noHash = clean.replace(/^#/, '');
  const withHash = `#${noHash}`;
  return stmtGetOrderByProviderCode.get(noHash, withHash) || null;
}

const stmtFindRecentPendingDup = db.prepare(`
  SELECT * FROM orders
  WHERE status = 'PENDING'
    AND (reference IS NULL OR reference = '')
    AND tg_user_id = ?
    AND product = ?
    AND variant = ?
    AND fields_json = ?
    AND created_at >= ?
  ORDER BY id DESC
  LIMIT 1
`);

export function findOrderByActiveReference(reference, excludeCode = '') {
  const clean = String(reference || '').trim();
  if (!clean) return null;
  return stmtFindActiveByReference.get(clean, String(excludeCode || '')) || null;
}

export function findRecentDuplicatePendingOrder({ tgUserId, product, variant, fields, maxAgeMinutes = 10 }) {
  const uid = String(tgUserId || '').trim();
  if (!uid) return null;
  const sinceIso = new Date(Date.now() - Math.max(1, maxAgeMinutes) * 60_000).toISOString();
  return stmtFindRecentPendingDup.get(
    uid,
    String(product || ''),
    String(variant || ''),
    JSON.stringify(fields || {}),
    sinceIso
  ) || null;
}

export function listOrdersByTelegramUser(tgUserId) {
  return stmtGetOrdersByUser.all(String(tgUserId));
}

export function updateOrderReference(code, reference) {
  const now = new Date().toISOString();
  stmtUpdateReference.run(reference, now, code);
  return getOrderByCode(code);
}

export function updateOrderProof(code, filename, mime) {
  const now = new Date().toISOString();
  stmtUpdateProof.run(filename, mime, now, code);
  return getOrderByCode(code);
}

export function markOrderBotNotified(code) {
  stmtMarkNotified.run(new Date().toISOString(), code);
}

export function setOrderAdminMsgId(code, msgId) {
  const n = Number(msgId);
  if (!Number.isInteger(n) || n <= 0) return;
  stmtSetAdminMsgId.run(n, new Date().toISOString(), code);
}

export function updateOrderStatus(code, status, adminNote = null) {
  const now = new Date().toISOString();
  const cleanedNote = adminNote === undefined ? null : (adminNote ? String(adminNote).trim().slice(0, 300) : null);
  stmtUpdateStatus.run(status, cleanedNote, status, status, now, now, code);
  return getOrderByCode(code);
}

export function updateOrderDispatch(code, dispatchStatus, dispatchNote = null) {
  const now = new Date().toISOString();
  const note = dispatchNote ? String(dispatchNote).trim().slice(0, 300) : null;
  stmtUpdateDispatch.run(
    dispatchStatus,
    note,
    dispatchStatus,
    now,
    dispatchStatus,
    dispatchStatus,
    note,
    note || '',
    note,
    now,
    code
  );
  return getOrderByCode(code);
}

export function updateOrderProvider(code, {
  providerName = null,
  providerOrderCode = null,
  providerStatus = null,
  providerProductId = null,
  providerDelivered = null,
  providerError = null
} = {}) {
  const now = new Date().toISOString();
  const cleanError = providerError ? String(providerError).trim().slice(0, 300) : null;
  const cleanDelivered = providerDelivered ? String(providerDelivered).trim().slice(0, 1200) : null;
  const pid = Number.isInteger(Number(providerProductId)) && Number(providerProductId) > 0
    ? Number(providerProductId)
    : null;
  stmtUpdateProvider.run(
    providerName ? String(providerName).trim().slice(0, 40) : null,
    providerOrderCode ? String(providerOrderCode).trim().slice(0, 80) : null,
    providerStatus ? String(providerStatus).trim().slice(0, 40) : null,
    pid,
    cleanDelivered,
    cleanError,
    now,
    code
  );
  return getOrderByCode(code);
}

export function getAdminSummaryMetrics(todayStartIso) {
  const all = stmtSummaryCounts.get() || {};
  const today = stmtSummaryToday.get(todayStartIso) || {};
  return {
    counts: {
      total: Number(all.total || 0),
      pending: Number(all.pending || 0),
      verifying: Number(all.verifying || 0),
      completed: Number(all.completed || 0),
      rejected: Number(all.rejected || 0)
    },
    completedUsdTotal: Number(Number(all.completed_usd_total || 0).toFixed(2)),
    today: {
      orders: Number(today.today_orders || 0),
      completedUsd: Number(Number(today.today_completed_usd || 0).toFixed(2)),
      completedBs: Number(Number(today.today_completed_bs || 0).toFixed(2))
    }
  };
}

export function listAdminOrders(status) {
  if (status) return stmtAdminOrdersByStatus.all(status);
  return stmtAdminOrdersAll.all();
}

export function getSetting(key) {
  return stmtGetSetting.get(key) || null;
}

export function setSetting(key, value) {
  const now = new Date().toISOString();
  stmtSetSetting.run(key, String(value), now);
  return { key, value: String(value), updated_at: now };
}

export function recordRateHistory(entry) {
  const now = new Date().toISOString();
  stmtInsertRateHistory.run(
    entry.mode,
    entry.source,
    entry.rawRate,
    entry.bufferPct,
    entry.effectiveRate,
    entry.bcvRate ?? null,
    entry.paraleloRate ?? null,
    entry.sourceUpdatedAt || null,
    now
  );
  stmtPruneRateHistory.run();
}

export function getRateHistory(limit = 15) {
  const n = Math.min(Math.max(Number(limit) || 15, 1), 60);
  return stmtGetRateHistory.all(n);
}

export function serializePublicOrder(row) {
  if (!row) return null;
  let fields = {};
  try {
    fields = typeof row.fields_json === 'string' ? JSON.parse(row.fields_json) : (row.fields || {});
  } catch {}
  return {
    code: row.code,
    product: row.product,
    category: row.category,
    variant: row.variant,
    payment_method: row.payment_method,
    crypto_network: row.crypto_network || '',
    reference: row.reference || '',
    hasProof: Boolean(row.proof_filename),
    adminNote: row.admin_note || '',
    dispatchStatus: row.dispatch_status || 'READY',
    dispatchedAt: row.dispatched_at || '',
    dispatchNote: row.dispatch_note || '',
    providerName: row.provider_name || '',
    providerOrderCode: row.provider_order_code || '',
    providerStatus: row.provider_status || '',
    providerDelivered: row.status === 'COMPLETED' ? (row.provider_delivered || '') : '',
    total_bs: row.total_bs,
    total_usd: row.total_usd,
    totalDisplay: row.total_display,
    copyAmount: row.copy_amount,
    rate_bs_per_usd: row.rate_bs_per_usd,
    fields,
    status: row.status,
    botNotified: Boolean(row.bot_notified),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const stmtHasAlert = db.prepare(`SELECT 1 FROM seen_bank_alerts WHERE hash = ? LIMIT 1`);
const stmtInsertAlert = db.prepare(`INSERT OR IGNORE INTO seen_bank_alerts (hash, created_at) VALUES (?, ?)`);
const stmtPruneAlerts = db.prepare(`
  DELETE FROM seen_bank_alerts
  WHERE created_at < ?
`);
const stmtOpenOrders = db.prepare(`
  SELECT code, tg_user_id, tg_username, product, variant, payment_method,
         crypto_network, reference, total_bs, total_usd, total_display,
         copy_amount, fields_json, status, dispatch_status, dispatch_note,
         admin_note, admin_msg_id, created_at
  FROM orders
  WHERE status IN ('PENDING', 'VERIFYING')
    AND COALESCE(dispatch_status, 'READY') != 'DONE'
  ORDER BY id DESC
  LIMIT 50
`);

export function hasSeenBankAlert(hash) {
  return Boolean(stmtHasAlert.get(String(hash)));
}

export function markBankAlertSeen(hash) {
  stmtInsertAlert.run(String(hash), new Date().toISOString());
  const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  stmtPruneAlerts.run(cutoff);
}

export function listOpenOrdersForMatching() {
  return stmtOpenOrders.all();
}

const stmtListCatalogOverrides = db.prepare(`
  SELECT product, paused, margin_pct, updated_at FROM catalog_overrides
`);
const stmtUpsertCatalogPaused = db.prepare(`
  INSERT INTO catalog_overrides (product, paused, updated_at)
  VALUES (?, ?, ?)
  ON CONFLICT(product) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at
`);
const stmtUpsertCatalogMargin = db.prepare(`
  INSERT INTO catalog_overrides (product, paused, margin_pct, updated_at)
  VALUES (?, 0, ?, ?)
  ON CONFLICT(product) DO UPDATE SET margin_pct = excluded.margin_pct, updated_at = excluded.updated_at
`);
const stmtClearAllProductMargins = db.prepare(`
  UPDATE catalog_overrides SET margin_pct = NULL, updated_at = ? WHERE margin_pct IS NOT NULL
`);

export function getPausedProductsMap() {
  const map = {};
  for (const row of stmtListCatalogOverrides.all()) {
    if (row.paused) map[row.product] = true;
  }
  return map;
}

export function getProductMarginsMap() {
  const map = {};
  for (const row of stmtListCatalogOverrides.all()) {
    if (row.margin_pct !== null && row.margin_pct !== undefined) {
      const n = Number(row.margin_pct);
      if (Number.isFinite(n) && n >= 0 && n <= 60) {
        map[row.product] = Number(n.toFixed(2));
      }
    }
  }
  return map;
}

export function setProductPaused(productName, paused) {
  const now = new Date().toISOString();
  stmtUpsertCatalogPaused.run(String(productName), paused ? 1 : 0, now);
  return { product: String(productName), paused: Boolean(paused), updatedAt: now };
}

export function setProductMargin(productName, marginPct) {
  const now = new Date().toISOString();
  const clean = marginPct === null || marginPct === undefined || marginPct === ''
    ? null
    : Number(Number(marginPct).toFixed(2));
  stmtUpsertCatalogMargin.run(String(productName), clean, now);
  return { product: String(productName), marginPct: clean, updatedAt: now };
}

export function clearAllProductMargins() {
  stmtClearAllProductMargins.run(new Date().toISOString());
}

export function getCategoryMargins() {
  const row = getSetting('category_margins');
  if (!row || !row.value) return {};
  try {
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 60) {
        out[k] = Number(n.toFixed(2));
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function setCategoryMargins(marginsObj) {
  const clean = {};
  if (marginsObj && typeof marginsObj === 'object' && !Array.isArray(marginsObj)) {
    for (const [k, v] of Object.entries(marginsObj)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 60) {
        clean[String(k)] = Number(n.toFixed(2));
      }
    }
  }
  setSetting('category_margins', JSON.stringify(clean));
  return clean;
}

export function getDbPath() {
  return dbPath;
}
