import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const defaultDbPath = path.join(__dirname, 'data', 'recarven.sqlite');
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

  CREATE TABLE IF NOT EXISTS legal_consents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_code TEXT,
    user_identifier TEXT NOT NULL,
    tg_user_id TEXT,
    tg_username TEXT,
    document_type TEXT NOT NULL,
    document_version TEXT NOT NULL,
    accepted INTEGER NOT NULL,
    source TEXT NOT NULL,
    ip_address TEXT NOT NULL,
    user_agent TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_legal_consents_order ON legal_consents(order_code);
  CREATE INDEX IF NOT EXISTS idx_legal_consents_user ON legal_consents(user_identifier);
  CREATE INDEX IF NOT EXISTS idx_legal_consents_doc ON legal_consents(document_type);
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
ensureOrderColumn('privacy_accepted_at', 'TEXT');
ensureOrderColumn('legal_doc_version', 'TEXT');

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
    privacy_accepted_at, legal_doc_version,
    bot_notified, created_at, updated_at
  ) VALUES (
    ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?,
    ?, ?, ?
  )
`);

const stmtInsertLegalConsent = db.prepare(`
  INSERT INTO legal_consents (
    order_code, user_identifier, tg_user_id, tg_username,
    document_type, document_version, accepted, source,
    ip_address, user_agent, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const stmtListLegalConsents = db.prepare(`
  SELECT id, order_code, user_identifier, tg_user_id, tg_username,
         document_type, document_version, accepted, source,
         ip_address, user_agent, created_at
  FROM legal_consents
  ORDER BY id DESC
  LIMIT ?
`);

const stmtCountLegalConsents = db.prepare(`
  SELECT COUNT(*) AS total FROM legal_consents
`);

const stmtGetOrderByCode = db.prepare(`SELECT * FROM orders WHERE code = ? LIMIT 1`);
const stmtGetOrdersByUser = db.prepare(`
  SELECT code, product, category, variant, payment_method, crypto_network,
         reference, proof_filename, proof_mime, admin_note,
         dispatch_status, dispatched_at, dispatch_note,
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
  WHERE code = ?
`);
const stmtUpdateProof = db.prepare(`
  UPDATE orders
  SET proof_filename = ?, proof_mime = ?, status = CASE WHEN status = 'PENDING' THEN 'VERIFYING' ELSE status END, updated_at = ?
  WHERE code = ?
`);
const stmtMarkNotified = db.prepare(`
  UPDATE orders SET bot_notified = 1, updated_at = ? WHERE code = ?
`);
const stmtSetAdminMsgId = db.prepare(`
  UPDATE orders SET admin_msg_id = ?, updated_at = ? WHERE code = ?
`);
const stmtUpdateStatus = db.prepare(`
  UPDATE orders SET status = ?, admin_note = ?, updated_at = ? WHERE code = ?
`);
const stmtUpdateDispatch = db.prepare(`
  UPDATE orders
  SET dispatch_status = ?,
      dispatch_note = ?,
      dispatched_at = CASE WHEN ? = 'DONE' THEN ? ELSE dispatched_at END,
      status = CASE
        WHEN ? = 'DONE' THEN 'COMPLETED'
        WHEN ? = 'PROCESSING' AND status = 'PENDING' THEN 'VERIFYING'
        ELSE status
      END,
      admin_note = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE admin_note END,
      updated_at = ?
  WHERE code = ?
`);
const stmtAdminOrdersAll = db.prepare(`
  SELECT code, tg_user_id, tg_username, product, category, variant,
         payment_method, crypto_network, reference, proof_filename, proof_mime, admin_note,
         dispatch_status, dispatched_at, dispatch_note,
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
         total_bs, total_usd, total_display, copy_amount, rate_bs_per_usd, fields_json,
         status, bot_notified, created_at, updated_at
  FROM orders
  WHERE status = ?
  ORDER BY id DESC
  LIMIT 150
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
    order.privacy_accepted_at || order.terms_accepted_at,
    order.legal_doc_version || 'v2026-12-24',
    order.bot_notified ? 1 : 0,
    order.created_at,
    order.updated_at
  );
  return getOrderByCode(order.code);
}

export function recordLegalConsent(entry) {
  const now = entry.created_at || new Date().toISOString();
  const res = stmtInsertLegalConsent.run(
    entry.order_code || null,
    String(entry.user_identifier || 'anon:unknown').slice(0, 80),
    entry.tg_user_id ? String(entry.tg_user_id).slice(0, 32) : null,
    entry.tg_username ? String(entry.tg_username).slice(0, 64) : null,
    String(entry.document_type).slice(0, 40),
    String(entry.document_version || 'v2026-12-24').slice(0, 32),
    entry.accepted ? 1 : 0,
    String(entry.source || 'CHECKOUT').slice(0, 32),
    String(entry.ip_address || 'unknown').slice(0, 64),
    entry.user_agent ? String(entry.user_agent).replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 220) : '',
    now
  );
  return { id: Number(res.lastInsertRowid), created_at: now };
}

export function listLegalConsents(limit = 200) {
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const rows = stmtListLegalConsents.all(safeLimit);
  const total = Number(stmtCountLegalConsents.get()?.total || 0);
  return { rows, total };
}

export function getOrderByCode(code) {
  return stmtGetOrderByCode.get(code) || null;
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
  const cleanedNote = adminNote === undefined ? null : (adminNote ? String(adminNote).trim().slice(0, 300) : null);
  stmtUpdateStatus.run(status, cleanedNote, new Date().toISOString(), code);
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
