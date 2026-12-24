import { getSetting, setSetting, recordRateHistory, getRateHistory } from './db.js';

const DOLAR_API_URL = 'https://ve.dolarapi.com/v1/dolares';
const MIN_RATE = 1;
const MAX_RATE = 1_000_000;
const STALE_AFTER_MS = 18 * 60 * 60 * 1000; // 18h without successful update marks stale

const VALID_MODES = new Set(['auto', 'manual']);
const VALID_SOURCES = new Set(['paralelo', 'oficial']);

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function round4(n) {
  return Number(Number(n).toFixed(4));
}

function parsePositiveNum(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= MIN_RATE && n <= MAX_RATE ? n : null;
}

function parseBufferPct(value, fallback = 2) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 25 ? round2(n) : fallback;
}

export function getFxConfig(catalog) {
  const defaultBuffer = parseBufferPct(catalog?.fx_buffer_pct, 2);
  const modeRaw = (getSetting('rate_mode')?.value || 'auto').toLowerCase();
  const sourceRaw = (getSetting('rate_source')?.value || 'paralelo').toLowerCase();
  const mode = VALID_MODES.has(modeRaw) ? modeRaw : 'auto';
  const source = VALID_SOURCES.has(sourceRaw) ? sourceRaw : 'paralelo';
  const bufferSetting = getSetting('fx_buffer_pct');
  const bufferPct = bufferSetting ? parseBufferPct(bufferSetting.value, defaultBuffer) : defaultBuffer;
  return { mode, source, bufferPct };
}

export function getRateSnapshot(catalog) {
  const { mode, source, bufferPct } = getFxConfig(catalog);
  const catBase = parsePositiveNum(catalog?.exchange_rate_bs_per_usd) || 0;
  const catEff = parsePositiveNum(catalog?.effective_rate_bs_per_usd) || round2(catBase * (1 + bufferPct / 100));

  const bcvRate = parsePositiveNum(getSetting('auto_rate_bcv')?.value);
  const paraleloRate = parsePositiveNum(getSetting('auto_rate_paralelo')?.value);
  const sourceUpdatedAt = getSetting('auto_rate_source_updated_at')?.value || null;
  const fetchedAt = getSetting('auto_rate_fetched_at')?.value || null;
  const lastError = getSetting('auto_rate_last_error')?.value || null;

  const manualSetting = getSetting('effective_rate_bs_per_usd');
  const manualEffective = manualSetting ? parsePositiveNum(manualSetting.value) : null;

  let effectiveRate = catEff;
  let rawRate = catBase;
  let activeSource = 'catalogo';
  let updatedAt = catalog?.updated_at || new Date().toISOString();

  if (mode === 'manual' && manualEffective) {
    effectiveRate = round2(manualEffective);
    rawRate = bufferPct > 0 ? round2(manualEffective / (1 + bufferPct / 100)) : round2(manualEffective);
    activeSource = 'manual';
    updatedAt = manualSetting.updated_at;
  } else {
    const liveRaw = source === 'oficial' ? bcvRate : paraleloRate;
    if (liveRaw) {
      rawRate = round4(liveRaw);
      effectiveRate = round2(liveRaw * (1 + bufferPct / 100));
      activeSource = source;
      updatedAt = fetchedAt || sourceUpdatedAt || updatedAt;
    } else if (manualEffective) {
      effectiveRate = round2(manualEffective);
      rawRate = round2(effectiveRate / (1 + bufferPct / 100));
      activeSource = 'manual';
      updatedAt = manualSetting.updated_at;
    }
  }

  let stale = false;
  if (mode === 'auto') {
    const ts = fetchedAt ? Date.parse(fetchedAt) : NaN;
    stale = !Number.isFinite(ts) || (Date.now() - ts > STALE_AFTER_MS);
  }

  return {
    effectiveRate,
    rawRate,
    mode,
    source: activeSource,
    preferredSource: source,
    bufferPct,
    bcvRate,
    paraleloRate,
    sourceUpdatedAt,
    fetchedAt,
    updatedAt,
    stale,
    lastError
  };
}

let inFlightRefresh = null;

export async function refreshAutoRate(catalog, { forceRecord = false } = {}) {
  if (inFlightRefresh) return inFlightRefresh;

  inFlightRefresh = (async () => {
    try {
      const res = await fetch(DOLAR_API_URL, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'RecarvenMiniApp/1.0'
        },
        signal: AbortSignal.timeout(7000)
      });
      if (!res.ok) {
        throw new Error(`HTTP_${res.status}`);
      }
      const rows = await res.json();
      if (!Array.isArray(rows)) {
        throw new Error('INVALID_PAYLOAD');
      }

      const oficialRow = rows.find(r => r && r.fuente === 'oficial');
      const paraleloRow = rows.find(r => r && r.fuente === 'paralelo');

      const bcvRate = parsePositiveNum(oficialRow?.promedio ?? oficialRow?.venta);
      const paraleloRate = parsePositiveNum(paraleloRow?.promedio ?? paraleloRow?.venta);

      if (!bcvRate && !paraleloRate) {
        throw new Error('NO_VALID_RATES');
      }

      const prevSnap = getRateSnapshot(catalog);
      const nowIso = new Date().toISOString();

      if (bcvRate) setSetting('auto_rate_bcv', round4(bcvRate));
      if (paraleloRate) setSetting('auto_rate_paralelo', round4(paraleloRate));
      const { mode, source, bufferPct } = getFxConfig(catalog);
      const selectedRow = source === 'oficial' ? oficialRow : paraleloRow;
      const selectedRate = source === 'oficial' ? bcvRate : paraleloRate;
      if (selectedRow?.fechaActualizacion) {
        setSetting('auto_rate_source_updated_at', String(selectedRow.fechaActualizacion));
      }
      if (selectedRate) {
        setSetting('auto_rate_fetched_at', nowIso);
        setSetting('auto_rate_last_error', '');
      } else {
        setSetting('auto_rate_last_error', `MISSING_${source.toUpperCase()}_RATE`);
      }

      const nextSnap = getRateSnapshot(catalog);
      if (forceRecord || Math.abs(nextSnap.effectiveRate - prevSnap.effectiveRate) >= 0.01 || !prevSnap.fetchedAt) {
        recordRateHistory({
          mode,
          source: nextSnap.source,
          rawRate: nextSnap.rawRate,
          bufferPct,
          effectiveRate: nextSnap.effectiveRate,
          bcvRate: nextSnap.bcvRate,
          paraleloRate: nextSnap.paraleloRate,
          sourceUpdatedAt: nextSnap.sourceUpdatedAt
        });
      }

      return { ok: true, snapshot: nextSnap };
    } catch (err) {
      const code = String(err?.message || 'NETWORK_ERROR').slice(0, 60);
      setSetting('auto_rate_last_error', code);
      return { ok: false, error: code, snapshot: getRateSnapshot(catalog) };
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
}

export function updateFxSettings({ mode, source, bufferPct, manualRate }, catalog) {
  const current = getFxConfig(catalog);
  const nextMode = mode !== undefined
    ? (VALID_MODES.has(String(mode).toLowerCase()) ? String(mode).toLowerCase() : null)
    : current.mode;
  const nextSource = source !== undefined
    ? (VALID_SOURCES.has(String(source).toLowerCase()) ? String(source).toLowerCase() : null)
    : current.source;

  if (!nextMode) return { ok: false, error: 'Modo de tasa inválido (usa auto o manual).' };
  if (!nextSource) return { ok: false, error: 'Fuente de tasa inválida (usa paralelo u oficial).' };

  let nextBuffer = current.bufferPct;
  if (bufferPct !== undefined && bufferPct !== null && bufferPct !== '') {
    const parsedBuf = Number(bufferPct);
    if (!Number.isFinite(parsedBuf) || parsedBuf < 0 || parsedBuf > 25) {
      return { ok: false, error: 'Buffer FX inválido (debe estar entre 0 y 25%).' };
    }
    nextBuffer = round2(parsedBuf);
  }

  let nextManualRate = null;
  if (manualRate !== undefined && manualRate !== null && manualRate !== '') {
    const parsed = parsePositiveNum(manualRate);
    if (!parsed) {
      return { ok: false, error: 'Tasa manual inválida.' };
    }
    nextManualRate = round4(parsed);
  } else if (nextMode === 'manual' && !getSetting('effective_rate_bs_per_usd')) {
    return { ok: false, error: 'Ingresa una tasa manual válida.' };
  }

  setSetting('rate_mode', nextMode);
  setSetting('rate_source', nextSource);
  setSetting('fx_buffer_pct', nextBuffer);
  if (nextManualRate !== null) {
    setSetting('effective_rate_bs_per_usd', nextManualRate);
  }

  const snap = getRateSnapshot(catalog);
  recordRateHistory({
    mode: snap.mode,
    source: snap.source,
    rawRate: snap.rawRate,
    bufferPct: snap.bufferPct,
    effectiveRate: snap.effectiveRate,
    bcvRate: snap.bcvRate,
    paraleloRate: snap.paraleloRate,
    sourceUpdatedAt: snap.sourceUpdatedAt
  });
  return { ok: true, snapshot: snap };
}

export function startFxScheduler(getCatalogFn) {
  const envMins = Number(process.env.FX_REFRESH_MINUTES || 30);
  const intervalMin = Number.isFinite(envMins) && envMins >= 5 ? envMins : 30;
  const intervalMs = intervalMin * 60 * 1000;

  const tick = () => {
    try {
      const cat = getCatalogFn();
      refreshAutoRate(cat).catch(err => {
        console.warn('[fx] Error actualizando tasa:', err?.message || err);
      });
    } catch (err) {
      console.warn('[fx] Error leyendo catálogo para FX:', err?.message || err);
    }
  };

  setTimeout(tick, 500).unref();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return intervalMin;
}

export { getRateHistory };
